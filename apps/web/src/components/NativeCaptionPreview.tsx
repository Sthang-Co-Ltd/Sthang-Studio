import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useReducer, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { normalizeCaptionAppearance, planCaptionRenderStates, resolveVideoDimensions, type CaptionAppearance, type CaptionProject, type CaptionSegment, type VideoResolutionPreset } from '@kcs/shared';
import { captionPreviewPaintKey, captionPreviewReplayStates, captionPreviewStateIndex, containedVideoFrame } from '../caption-preview-plan';
import { normalizeMediaTimeMs } from '../caption-navigation';
import { admitPreviewBatch, decodePreviewBatch, MAX_CACHED_PREVIEW_BYTES, MAX_DECODE_BYTES, PREFETCH_PRESSURE_BYTES, previewFrameLimit, reservePreviewCache, type ImageFrame } from '../native-preview-cache';
import { captionPreviewIdentities, captionPreviewSelection, captionPreviewTransform } from '../caption-preview-interaction';
import { planNativePreviewBatch, planNativePreviewCatchup, nativePreviewCatchupTimeoutMs, retainNativePreviewPrefetch, retainNativePreviewStream, nativePreviewWindow } from '../native-preview-scheduler';
import { isNativePreviewStream, parseStreamCapabilityHeader, receiveNativePreviewBatch } from '../native-preview-stream';
import { ApiRequestError } from '../api';
import { useI18n } from '../i18n';
import { captionPreviewError, type CaptionPreviewResponseError, previewRequestError, readCaptionPreviewResponse } from '../native-preview-response';
import './native-caption-preview.css';

interface Props {
  project: CaptionProject;
  media: RefObject<HTMLMediaElement | null>;
  recoveryFocusTarget: RefObject<HTMLElement | null>;
  mediaElement: HTMLMediaElement | null;
  captions: CaptionSegment[];
  appearance: CaptionAppearance;
  interacting: boolean;
  resolution: VideoResolutionPreset;
  timeMs: number;
  reviewFocus: boolean;
  focusLabel: boolean;
  focusKey: string;
  focusIndices: number[];
  fontRevision?: number;
  onChooseFont?: (trigger: HTMLButtonElement) => void;
}

type PreviewError = Pick<CaptionPreviewResponseError, 'message' | 'code' | 'messageMetadata' | 'serverText'>;
interface PreviewSession {
  lookSignature: string;
  cache: Map<string, ImageFrame>;
  pending: Set<string>;
  error: PreviewError | null;
  blockedCueKey: string | null;
  retries: number;
  retryKey: string | null;
  retryAfter: number;
  pendingFocusKey: string | null;
  prefetchBlockedKey: string | null;
  confirmCurrentKey?: string;
  oversizedCanvas?: boolean;
}

interface ActivePreviewRequest {
  lookSignature: string;
  continuityKey: string;
  originKey: string;
  targets: { atMs: number; key: string }[];
  paused: boolean;
  startedPlaying: boolean;
  kind: 'current' | 'prefetch' | 'catchup';
  playbackEpoch: number;
  playbackRate: number;
  started: boolean;
  interactive: boolean;
  streaming: boolean;
  lastTimeMs: number;
  cancel(): void;
}

interface PresentedFrame {
  continuityKey: string;
  image: ImageFrame;
}

const MAX_BUSY_PREVIEW_RETRIES = 3;
const MAX_RECONNECT_PREVIEW_RETRIES = 6;
const PAUSED_SETTLE_MS = 120;
const MISS_GRACE_MS = 300;
// All preview URLs are same-origin. Remember the negotiation across project
// mounts for this page, without persisting it across reloads or server upgrades.
let originStreamLimit = 0;
const streamBlockKey = (anchor: string, target: string) => JSON.stringify([anchor, target]);

function previewSession(lookSignature: string): PreviewSession {
  return { lookSignature, cache: new Map(), pending: new Set(), error: null, blockedCueKey: null, retries: 0,
    retryKey: null, retryAfter: 0, prefetchBlockedKey: null, pendingFocusKey: null };
}

function usePreparingBanner(phase: 'missing' | 'short-gap' | 'reset') {
  const clock = useRef({ elapsed: 0, gapStart: -Infinity });
  const [visible, setVisible] = useState(false);
  useLayoutEffect(() => {
    const now = performance.now();
    const miss = clock.current;
    if (phase === 'reset') {
      miss.elapsed = 0;
      miss.gapStart = -Infinity;
      setVisible(false);
    } else if (phase === 'short-gap') {
      miss.gapStart = now;
      setVisible(false);
    } else {
      if (now - miss.gapStart > MISS_GRACE_MS) miss.elapsed = 0;
      const remaining = MISS_GRACE_MS - miss.elapsed;
      setVisible(remaining <= 0);
      const timer = remaining > 0 ? window.setTimeout(() => setVisible(true), Math.ceil(remaining)) : 0;
      return () => {
        window.clearTimeout(timer);
        miss.elapsed += performance.now() - now;
      };
    }
  }, [phase]);
  return phase === 'missing' && visible;
}

export interface NativeCaptionPreviewHandle {
  /** Resolve only after the bounded replay opening has decoded native pixels. */
  prepareReplay(startMs: number, endMs: number, signal: AbortSignal): Promise<boolean>;
}

export const NativeCaptionPreview = forwardRef<NativeCaptionPreviewHandle, Props>(function NativeCaptionPreview({ project, media, recoveryFocusTarget, mediaElement, captions, appearance, interacting, resolution, timeMs, reviewFocus, focusLabel, focusKey, focusIndices, fontRevision = 0, onChooseFont }, ref) {
  const { t } = useI18n();
  const normalizedAppearance = useMemo(() => normalizeCaptionAppearance(appearance), [appearance]);
  const highlightWords = normalizedAppearance.highlightMode === 'word';
  const motionPreset = normalizedAppearance.motionPreset;
  const motionDurationMs = normalizedAppearance.motionDurationMs;
  const motionActive = Boolean(motionPreset && motionPreset !== 'none');
  const temporalPaint = highlightWords || motionActive;
  const states = useMemo(() => planCaptionRenderStates(captions, highlightWords, { motionPreset, motionDurationMs }), [captions, highlightWords, motionPreset, motionDurationMs]);
  // The parent's ordinary HTMLMediaElement timeupdate callback can be spaced
  // roughly a quarter-second apart. Spoken words can be much shorter. Sample
  // the actual video clock when this component renders and request a local
  // redraw only as a displayed native paint boundary is crossed. This avoids
  // re-rendering the whole editor on every decoded video frame.
  const video = mediaElement instanceof HTMLVideoElement ? mediaElement : null;
  const clock = video && video.readyState >= HTMLMediaElement.HAVE_METADATA ? normalizeMediaTimeMs(video.currentTime) : NaN;
  const liveTimeMs = Number.isFinite(clock) ? clock : timeMs;
  const paused = video?.paused !== false;
  const index = captionPreviewStateIndex(states, liveTimeMs);
  const state = states[index];
  const focusMask = useMemo(() => {
    // Review brackets identify the decision target even at the transparent start
    // of a fade. Native focus masks ignore opacity without changing caption pixels.
    if (!focusIndices.length) return undefined;
    if (motionActive) return focusIndices;
    const selected = new Set(focusIndices);
    return states.some((item) => {
      const active = item.key ? item.key.split(',').map(Number) : [];
      return active.some((id) => selected.has(id)) && active.some((id) => !selected.has(id));
    }) ? focusIndices : undefined;
  }, [states, focusIndices, motionActive]);
  const payload = useMemo(() => ({ resolution, appearance: normalizedAppearance }), [normalizedAppearance, resolution]);
  const lookSignature = useMemo(() => JSON.stringify([project.id, project.media.filename, project.media.size, resolution, normalizedAppearance, fontRevision]),
    [project.id, project.media.filename, project.media.size, resolution, normalizedAppearance, fontRevision]);
  const identities = useMemo(() => captionPreviewIdentities(captions, focusMask, normalizedAppearance), [captions, focusMask, normalizedAppearance]);
  const { keyOf } = identities;
  const contentKey = state?.key ? keyOf(state) : '';
  const anchorKey = contentKey || String(state?.atMs ?? -1);
  const targetsMatch = (targets: { atMs: number; key: string }[]) => targets.every(({ atMs, key }) => {
    const target = states[captionPreviewStateIndex(states, atMs)];
    return target?.key && keyOf(target) === key;
  });
  const session = useRef<PreviewSession | null>(null);
  const streamLimitRef = useRef(originStreamLimit);
  const observeCapability = (response: Response) => {
    // Busy/error replies may omit the header after a successful negotiation.
    if (response.headers.has('X-Studio-Preview-Stream')) originStreamLimit = parseStreamCapabilityHeader(response);
    streamLimitRef.current = originStreamLimit;
  };
  const activeRequest = useRef<ActivePreviewRequest | null>(null);
  const replayPreparation = useRef<{ controller: AbortController; lookSignature: string; targets: { atMs: number; key: string }[] } | null>(null);
  const lastPresented = useRef<PresentedFrame | null>(null);
  const lastPausedChange = useRef({ anchorKey: '', time: -Infinity, rapid: false });
  const lastStart = useRef(0);
  const playbackEpoch = useRef(0);
  const catchupDemand = useRef<{ lookSignature: string; epoch: number; durationMs: number; rate: number } | null>(null);
  const changedAt = useRef({ lookSignature, time: performance.now() });
  if (changedAt.current.lookSignature !== lookSignature) changedAt.current = { lookSignature, time: performance.now() };
  const [revision, redraw] = useReducer((value: number) => value + 1, 0);
  const [frame, setFrame] = useState<ReturnType<typeof containedVideoFrame>>(null);
  const renderKey = state?.key ? captionPreviewPaintKey(state) : '';
  const continuityKey = contentKey && JSON.stringify([project.id, project.media.filename, project.media.size, contentKey]);
  const cachedSize = session.current?.lookSignature === lookSignature ? session.current.cache.values().next().value : undefined;
  const size = cachedSize ?? (video?.videoWidth && video.videoHeight ? resolveVideoDimensions(video.videoWidth, video.videoHeight, resolution) : null);
  const highResolution = size ? size.width * size.height > 1920 * 1080 : resolution === '1440p' || resolution === '2160p';
  // Unusually large source canvases retain the legacy single-image decode.
  const oversizedCanvas = Boolean(size && size.width * size.height * 4 > MAX_DECODE_BYTES)
    || (session.current?.lookSignature === lookSignature && session.current.oversizedCanvas === true);
  const negotiatedLimit = interacting || oversizedCanvas ? 0 : streamLimitRef.current;
  const pinnedKeys = () => {
    const pinned = new Set(nativePreviewWindow(states, index, negotiatedLimit, highResolution, keyOf)
      .filter((item) => item.key).map(keyOf));
    const presented = lastPresented.current;
    if (presented) for (const [key, image] of session.current?.cache ?? []) {
      if (image === presented.image) pinned.add(key);
    }
    return pinned;
  };

  const presentation = useRef({ continuityKey, contentKey, anchorKey, pinnedKeys });
  presentation.current = { continuityKey, contentKey, anchorKey, pinnedKeys };

  // These events can occur without changing the paint index. A speculative
  // request is useful only for uninterrupted playback at the same rate.
  useEffect(() => {
    if (!mediaElement) return;
    const reset = () => {
      playbackEpoch.current += 1;
      catchupDemand.current = null;
      if (activeRequest.current && (activeRequest.current.streaming || activeRequest.current.kind !== 'current')) {
        activeRequest.current.cancel();
        activeRequest.current = null;
      }
      redraw();
    };
    mediaElement.addEventListener('play', redraw);
    for (const event of ['seeking', 'pause', 'ratechange', 'emptied']) mediaElement.addEventListener(event, reset);
    return () => {
      mediaElement.removeEventListener('play', redraw);
      for (const event of ['seeking', 'pause', 'ratechange', 'emptied']) mediaElement.removeEventListener(event, reset);
      reset();
    };
  }, [mediaElement]);

  useEffect(() => {
    if (!video) return;
    let disposed = false;
    let callbackId = 0;
    let animationId = 0;
    let settingUp = true;
    // Begin with the index actually rendered, then reconcile immediately in
    // case the media clock advanced between render and effect setup.
    let latestIndex = index;
    const repaintOnTransition = () => {
      const atMs = normalizeMediaTimeMs(video.currentTime);
      if (disposed || !Number.isFinite(atMs)) return;
      const nextIndex = captionPreviewStateIndex(states, atMs);
      if (nextIndex === latestIndex) return;
      latestIndex = nextIndex;
      // A recognized interval must commit before this media/frame callback
      // returns; deferring React work can leave another paint on the old image.
      // Effect setup itself must retain React's ordinary scheduling path.
      if (settingUp) redraw();
      else flushSync(redraw);
    };
    const cancelAnimation = () => {
      if (animationId) window.cancelAnimationFrame(animationId);
      animationId = 0;
    };
    const onAnimationFrame = () => {
      animationId = 0;
      if (disposed || video.paused || video.ended || video.seeking) return;
      repaintOnTransition();
      animationId = window.requestAnimationFrame(onAnimationFrame);
    };
    const resumeAnimation = () => {
      repaintOnTransition();
      if (!disposed && !video.paused && !video.ended && !video.seeking && !animationId) {
        animationId = window.requestAnimationFrame(onAnimationFrame);
      }
    };
    const stopAnimation = () => { cancelAnimation(); repaintOnTransition(); };
    const onRateChange = () => { cancelAnimation(); resumeAnimation(); };
    const onVideoFrame: VideoFrameRequestCallback = () => {
      if (disposed) return;
      // Render selection uses currentTime too. Mixing metadata.mediaTime here
      // with that clock can leave old pixels for a source-frame interval plus
      // React's commit delay. The playing-only rAF observer also catches word
      // boundaries between decoded frames without refreshing the whole editor.
      repaintOnTransition();
      callbackId = video.requestVideoFrameCallback(onVideoFrame);
    };
    for (const event of ['play', 'playing', 'seeked', 'loadedmetadata', 'timeupdate']) video.addEventListener(event, resumeAnimation);
    for (const event of ['pause', 'ended', 'seeking', 'emptied']) video.addEventListener(event, stopAnimation);
    video.addEventListener('ratechange', onRateChange);
    if (typeof video.requestVideoFrameCallback === 'function') callbackId = video.requestVideoFrameCallback(onVideoFrame);
    resumeAnimation();
    settingUp = false;
    return () => {
      disposed = true;
      cancelAnimation();
      if (typeof video.cancelVideoFrameCallback === 'function') video.cancelVideoFrameCallback(callbackId);
      for (const event of ['play', 'playing', 'seeked', 'loadedmetadata', 'timeupdate']) video.removeEventListener(event, resumeAnimation);
      for (const event of ['pause', 'ended', 'seeking', 'emptied']) video.removeEventListener(event, stopAnimation);
      video.removeEventListener('ratechange', onRateChange);
    };
  }, [video, states]);

  useEffect(() => {
    const video = mediaElement;
    if (!(video instanceof HTMLVideoElement)) return;
    const update = () => setFrame(containedVideoFrame(video.clientWidth, video.clientHeight, video.videoWidth, video.videoHeight));
    const observer = new ResizeObserver(update);
    observer.observe(video);
    video.addEventListener('loadedmetadata', update);
    update();
    return () => { observer.disconnect(); video.removeEventListener('loadedmetadata', update); };
  }, [mediaElement, project.id, project.media.filename]);

  useEffect(() => () => {
    replayPreparation.current?.controller.abort(); replayPreparation.current = null;
    activeRequest.current?.cancel(); activeRequest.current = null; session.current = null;
  }, []);
  useEffect(() => {
    if (interacting) return;
    const timer = window.setTimeout(redraw, 160);
    return () => window.clearTimeout(timer);
  }, [lookSignature, interacting]);

  useImperativeHandle(ref, () => ({
    async prepareReplay(startMs, endMs, signal) {
      if (signal.aborted || interacting) return false;
      replayPreparation.current?.controller.abort();
      catchupDemand.current = null;
      activeRequest.current?.cancel();
      activeRequest.current = null;
      if (session.current?.lookSignature !== lookSignature) {
        session.current = previewSession(lookSignature);
      }
      const current = session.current;
      const selected = captionPreviewReplayStates(states, startMs, endMs);
      if (!selected.length) return false;
      const controller = new AbortController();
      const preparing = { lookSignature, controller, targets: selected.map((s) => ({ atMs: s.atMs, key: keyOf(s) })) };
      replayPreparation.current = preparing;
      const cancel = () => controller.abort();
      signal.addEventListener('abort', cancel, { once: true });
      let timedOut = false;
      const timeout = window.setTimeout(() => { timedOut = true; controller.abort(); }, 20_000);
      current.error = null;
      current.blockedCueKey = null;
      current.pendingFocusKey = null;
      redraw();
      try {
        const pinned = pinnedKeys();
        for (const item of selected) pinned.add(keyOf(item));
        const missing = selected.filter((item) => !current.cache.has(keyOf(item)));
        for (let offset = 0; offset < missing.length; offset += 8) {
          if (controller.signal.aborted) return false;
          const batch = missing.slice(offset, offset + 8);
          const response = await fetch(`/api/video-export/${encodeURIComponent(project.id)}/preview`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, signal: controller.signal,
            body: JSON.stringify({ ...payload, ...captionPreviewSelection(captions, batch, focusMask, payload.appearance), timesMs: batch.map((item) => item.atMs) }),
          });
          observeCapability(response);
          const result = await readCaptionPreviewResponse(response, 'media.caption.replayFailedStatus');
          const decoded = await decodePreviewBatch(result, batch, identities, payload, controller.signal);
          if (controller.signal.aborted || session.current !== current) return false;
          if ('failure' in decoded) {
            if (decoded.failure === 'focus' || decoded.failure === 'aborted') return false;
            throw captionPreviewError(decoded.failure === 'limit' ? 'media.caption.replayFrameLimit' : 'media.caption.replayIncompleteFrames');
          }
          const staged = admitPreviewBatch(current.cache, decoded.frames, pinned, previewFrameLimit(temporalPaint, result.width, result.height));
          if (!staged) {
            throw captionPreviewError('media.caption.replayTooLarge');
          }
          current.cache = staged;
          redraw();
        }
        if (controller.signal.aborted || session.current !== current) return false;
        if (!selected.every((item) => current.cache.has(keyOf(item)))) {
          throw captionPreviewError('media.caption.replayTooLarge');
        }
        current.retries = 0;
        return true;
      } catch (reason) {
        if (controller.signal.aborted && !timedOut) return false;
        const normalized = previewRequestError(reason, 'notices.playback.effectPreparationFailed');
        const error = timedOut
          ? captionPreviewError('media.caption.replayTimeout')
          : normalized.retryable
            ? captionPreviewError('media.caption.replayInterrupted')
            : normalized;
        if (session.current === current) {
          current.error = {
            message: error.message, code: timedOut ? '' : normalized.code,
            messageMetadata: error.messageMetadata, serverText: error.serverText,
          };
          current.blockedCueKey = normalized.code === 'CAPTION_OVERFLOW' || normalized.retryable ? contentKey : null;
          if (normalized.retryable) current.retryAfter = performance.now() + 500;
        }
        if (error.serverText) throw new ApiRequestError(error.message, error.status, error.code);
        const metadata = error.messageMetadata;
        throw new Error(metadata ? t(metadata.key, metadata.params) : error.message);
      } finally {
        window.clearTimeout(timeout);
        signal.removeEventListener('abort', cancel);
        if (replayPreparation.current === preparing) replayPreparation.current = null;
        redraw();
      }
    },
  }), [lookSignature, states, identities, index, contentKey, interacting, t]);

  useEffect(() => {
    const preparing = replayPreparation.current;
    if (preparing) {
      if (preparing.lookSignature === lookSignature && !interacting && targetsMatch(preparing.targets)) return;
      preparing.controller.abort();
      replayPreparation.current = null;
    }
    if (session.current?.lookSignature !== lookSignature) {
      session.current = previewSession(lookSignature);
    }
    const current = session.current;
    const playback = media.current;
    if (interacting || playback?.paused !== false || playback.seeking
      || catchupDemand.current?.lookSignature !== lookSignature) catchupDemand.current = null;
    const now = performance.now();
    const currentState = states[index];
    const key = contentKey;
    if (paused && lastPausedChange.current.anchorKey !== anchorKey) {
      lastPausedChange.current = { anchorKey, time: now, rapid: now - lastPausedChange.current.time < PAUSED_SETTLE_MS };
    }
    if (current.blockedCueKey !== null && current.blockedCueKey !== key) {
      current.error = null;
      current.blockedCueKey = null;
      current.retries = 0;
    }
    if (current.pendingFocusKey !== key) current.pendingFocusKey = null;
    const cachedKeys = new Set(current.cache.keys());
    if (current.confirmCurrentKey !== key || cachedKeys.has(key)) current.confirmCurrentKey = undefined;
    const streamMaxFrames = current.confirmCurrentKey ? 0 : negotiatedLimit;
    const active = activeRequest.current;
    let cancelledPausedCurrent = false;
    if (active) {
      const sameTargets = targetsMatch(active.streaming ? active.targets.filter((target) => current.pending.has(target.key)) : active.targets);
      const sameLook = active.lookSignature === lookSignature;
      const samePlayback = !interacting && !paused && !playback?.seeking
        && active.playbackEpoch === playbackEpoch.current && active.playbackRate === playback?.playbackRate;
      const pendingCurrent = sameLook && sameTargets && !!key && current.pending.has(key);
      if (active.streaming) {
        if (sameLook && sameTargets && !interacting && !playback?.seeking && active.playbackEpoch === playbackEpoch.current
          && active.playbackRate === (playback?.playbackRate ?? 1)) {
          const retained = retainNativePreviewStream(states, index, cachedKeys, current.pending, liveTimeMs, active.lastTimeMs,
            streamMaxFrames, highResolution, keyOf);
          if (retained) {
            active.kind = retained;
            active.lastTimeMs = liveTimeMs;
            return;
          }
        }
      } else if (sameLook && sameTargets) {
        if (active.kind === 'catchup' && samePlayback) return;
        if (pendingCurrent && active.kind === 'current') {
          active.startedPlaying ||= samePlayback && active.started;
          return;
        }
        if (pendingCurrent && active.kind === 'prefetch' && current.pending.size === 1 && active.started) {
          active.kind = 'current';
          active.startedPlaying ||= samePlayback;
          return;
        }
        if (active.kind === 'current' && samePlayback && active.startedPlaying && active.started
          && liveTimeMs >= active.targets[0].atMs
          && (!temporalPaint || currentState?.key === states[captionPreviewStateIndex(states, active.targets[0].atMs)]?.key)) return;
        if (active.kind === 'prefetch' && !interacting && !pendingCurrent && !playback?.seeking
          && active.playbackEpoch === playbackEpoch.current && active.playbackRate === playback?.playbackRate
          && ((active.originKey === anchorKey && (active.paused === paused || active.started))
            || (active.started && samePlayback && retainNativePreviewPrefetch(states, index, cachedKeys, current.pending, liveTimeMs, keyOf)))) return;
      }
      // A drag may keep one native render alive as an explicitly non-exact
      // approximation. Never retain a request for changed cue or focus content.
      if (!sameLook && sameTargets && active.started && active.kind === 'current'
        && active.interactive && interacting && active.continuityKey === continuityKey) return;
      cancelledPausedCurrent = active.kind === 'current' && active.paused && active.started;
      active.cancel();
      activeRequest.current = null;
    }
    if (index < 0 && liveTimeMs >= (states.at(-1)?.endMs ?? 0)) return;
    if (current.error || (key && current.pendingFocusKey === key)) return;
    const demand = catchupDemand.current;
    catchupDemand.current = null;
    const catchupTimeMs = playback ? normalizeMediaTimeMs(playback.currentTime) : liveTimeMs;
    const catchup = !current.confirmCurrentKey && streamMaxFrames < 2 && demand && demand.epoch === playbackEpoch.current && demand.rate === playback?.playbackRate
      ? planNativePreviewCatchup(states, captionPreviewStateIndex(states, catchupTimeMs), cachedKeys,
        catchupTimeMs, demand.durationMs, demand.rate, keyOf) : null;
    const ordinary = planNativePreviewBatch(states, index, cachedKeys, temporalPaint, paused, keyOf, streamMaxFrames, highResolution);
    let batch = catchup || ordinary;
    if (!batch) return;
    if (batch.kind === 'prefetch' && (interacting || (streamMaxFrames < 2 && now - changedAt.current.time < 150))) return;
    const prefetchScope = JSON.stringify([anchorKey, ...batch.states.map(keyOf)]);
    if (streamMaxFrames > 1) {
      if (batch.kind === 'prefetch' && current.prefetchBlockedKey === streamBlockKey(anchorKey, keyOf(batch.states[0]))) return;
    } else if (batch.kind !== 'current') {
      const previous: ImageFrame | undefined = current.cache.values().next().value;
      const maxFrames = previous ? previewFrameLimit(temporalPaint, previous.width, previous.height) : 24;
      const bytes = [...current.cache.values()].reduce((sum, image) => sum + image.png.length, 0);
      const estimatedBytes = Math.max(1024 * 1024, Math.ceil(bytes / Math.max(1, current.cache.size)) * batch.states.length);
      if (current.prefetchBlockedKey === prefetchScope || !reservePreviewCache(new Map(current.cache), pinnedKeys(),
        maxFrames - batch.states.length, Math.min(PREFETCH_PRESSURE_BYTES - 1, MAX_CACHED_PREVIEW_BYTES - estimatedBytes))) {
        current.prefetchBlockedKey = prefetchScope;
        if (ordinary?.kind !== 'current') return;
        batch = ordinary;
      }
    }
    const { states: missing, kind } = batch;
    const pendingKeys = new Set(missing.map(keyOf));
    const requestKey = keyOf(missing[0]);
    if (current.retryKey !== requestKey) {
      current.retryKey = requestKey;
      current.retries = 0;
    }
    const controller = new AbortController();
    current.pending = pendingKeys;
    const clearOwnedPending = () => {
      // An aborted fetch can settle after its replacement has installed a new
      // batch. Only the request that owns that set may clear it.
      if (current.pending === pendingKeys) pendingKeys.clear();
    };
    const coalescePaused = (kind !== 'current' && streamMaxFrames < 2) || cancelledPausedCurrent
      || (lastPausedChange.current.rapid && now - lastPausedChange.current.time < PAUSED_SETTLE_MS);
    const delay = Math.max(current.retryAfter - now, interacting ? 40 - (now - lastStart.current)
      : paused && coalescePaused ? PAUSED_SETTLE_MS : 0, 0);
    let catchupDeadline = 0;
    const timer = window.setTimeout(() => {
      request.started = true;
      lastStart.current = performance.now();
      const startedAt = performance.now();
      request.startedPlaying = media.current?.paused === false && !media.current.seeking;
      if (kind === 'catchup') {
        // Native preflight can outlive a word (or several cues). Speculation
        // must not monopolize playback until a long server timeout completes.
        const timeoutMs = nativePreviewCatchupTimeoutMs(missing[0].endMs, normalizeMediaTimeMs(media.current?.currentTime ?? 0), request.playbackRate);
        catchupDeadline = window.setTimeout(() => {
          if (activeRequest.current !== request) return;
          request.cancel();
          activeRequest.current = null;
          redraw();
        }, timeoutMs);
      }
      void (async () => {
        try {
          const response = await fetch(`/api/video-export/${encodeURIComponent(project.id)}/preview`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Accept: request.streaming ? 'application/x-ndjson, application/json' : 'application/json' }, signal: controller.signal,
            body: JSON.stringify({ ...payload, ...captionPreviewSelection(captions, missing, focusMask, payload.appearance), timesMs: missing.map((item) => item.atMs) }),
          });
          observeCapability(response);
          if (request.streaming || isNativePreviewStream(response)) {
            request.streaming = true;
            await receiveNativePreviewBatch(response, missing, identities, payload, controller.signal, (targetKey, image) => {
              const live = presentation.current;
              const exact = targetKey === live.contentKey;
              const staged = admitPreviewBatch(current.cache, new Map([[targetKey, image]]), live.pinnedKeys(),
                previewFrameLimit(temporalPaint, image.width, image.height), !exact);
              if (!staged) return false;
              current.cache = staged;
              pendingKeys.delete(targetKey);
              if (exact) lastPresented.current = { continuityKey: live.continuityKey, image };
              current.prefetchBlockedKey = null;
              current.retries = 0;
              redraw();
              return true;
            }, (targetKey, reason) => {
              const live = presentation.current;
              if (reason === 'dimensions') current.oversizedCanvas = true;
              else if (targetKey !== live.contentKey) current.prefetchBlockedKey = streamBlockKey(live.anchorKey, targetKey);
              else if (reason === 'focus') current.pendingFocusKey = targetKey;
              else throw captionPreviewError('media.caption.frameLimit');
            });
            return;
          }
          const result = await readCaptionPreviewResponse(response, 'media.caption.renderFailedStatus');
          if (controller.signal.aborted) return;
          const decoded = await decodePreviewBatch(result, missing, identities, payload, controller.signal);
          if (controller.signal.aborted) return;
          if ('failure' in decoded) {
            if (decoded.failure === 'aborted') return;
            if (decoded.failure === 'focus') {
              if (request.kind === 'current') current.pendingFocusKey = requestKey;
              else current.prefetchBlockedKey = prefetchScope;
              return;
            }
            if (decoded.failure === 'limit' && request.kind !== 'current') {
              current.prefetchBlockedKey = prefetchScope;
              return;
            }
            throw captionPreviewError(decoded.failure === 'limit' ? 'media.caption.frameLimit' : 'media.caption.incompleteFrames');
          }
          const staged = admitPreviewBatch(current.cache, decoded.frames, presentation.current.pinnedKeys(),
            previewFrameLimit(temporalPaint, result.width, result.height), request.kind !== 'current');
          if (!staged) {
            if (request.kind !== 'current') {
              current.prefetchBlockedKey = prefetchScope;
              return;
            }
            throw captionPreviewError('media.caption.frameLimit');
          }
          current.cache = staged;
          if (continuityKey && continuityKey === presentation.current.continuityKey && decoded.frames.has(key)) {
            lastPresented.current = { continuityKey, image: decoded.frames.get(key)! };
          }
          current.prefetchBlockedKey = null;
          current.retries = 0;
          const latest = media.current;
          if ((streamLimitRef.current < 2 || oversizedCanvas) && request.kind === 'current' && request.startedPlaying && session.current === current
            && request.playbackEpoch === playbackEpoch.current && latest?.paused === false
            && !latest.seeking && latest.playbackRate === request.playbackRate
            && normalizeMediaTimeMs(latest.currentTime) >= missing[0].endMs) {
            catchupDemand.current = { lookSignature, epoch: playbackEpoch.current,
              durationMs: performance.now() - startedAt, rate: latest.playbackRate };
          }
        } catch (reason) {
          if (!controller.signal.aborted && session.current === current) {
            const error = previewRequestError(reason, 'media.caption.unavailable');
            const failedKey = request.streaming ? (pendingKeys.values().next().value ?? requestKey) : requestKey;
            if (request.streaming) {
              if (failedKey !== presentation.current.contentKey) {
                current.prefetchBlockedKey = streamBlockKey(presentation.current.anchorKey, failedKey);
                return;
              }
              // A JSON preflight rejection applies to the entire batch. Check
              // the visible caption alone before attributing a future cue's
              // overflow or batch-size rejection to the playhead. If native
              // painting is interrupted after headers, confirm the missing
              // visible paint with the independent single-frame JSON path.
              if (error.code === 'CAPTION_PREVIEW_STREAM_INTERRUPTED'
                || (error.status === 400 && missing.length > 1 && pendingKeys.size === missing.length)) {
                current.confirmCurrentKey = failedKey;
                return;
              }
            } else if (request.kind === 'catchup' || error.code === 'CAPTION_OVERFLOW' && request.kind === 'prefetch') {
              current.prefetchBlockedKey = prefetchScope;
              return;
            }
            const retryLimit = error.status === 429 ? MAX_BUSY_PREVIEW_RETRIES : MAX_RECONNECT_PREVIEW_RETRIES;
            if (error.retryable && current.retries < retryLimit) {
              current.retries += 1;
              current.retryAfter = performance.now() + Math.min(1000, current.retries * 250);
              return;
            }
            current.error = error;
            current.blockedCueKey = current.confirmCurrentKey === failedKey || error.retryable || error.code === 'CAPTION_OVERFLOW'
              || error.messageMetadata?.key === 'media.caption.frameLimit' ? failedKey : null;
            if (error.retryable) {
              current.retryAfter = performance.now() + 500;
              if (!request.streaming && request.kind !== 'current') {
                current.error = null;
                current.blockedCueKey = null;
                current.prefetchBlockedKey = prefetchScope;
              }
            }
          }
        } finally {
          window.clearTimeout(catchupDeadline);
          if (activeRequest.current === request) activeRequest.current = null;
          clearOwnedPending();
          if (!controller.signal.aborted) redraw();
        }
      })();
    }, delay);
    const request: ActivePreviewRequest = {
      lookSignature,
      playbackEpoch: playbackEpoch.current,
      playbackRate: playback?.playbackRate ?? 1,
      continuityKey,
      originKey: anchorKey,
      targets: missing.map((s) => ({ atMs: s.atMs, key: keyOf(s) })),
      paused, startedPlaying: false,
      kind,
      started: false,
      interactive: interacting,
      streaming: streamMaxFrames > 1,
      lastTimeMs: liveTimeMs,
      cancel: () => { window.clearTimeout(timer); window.clearTimeout(catchupDeadline); controller.abort(); clearOwnedPending(); },
    };
    activeRequest.current = request;
  }, [lookSignature, states, identities, index, paused, revision, continuityKey, interacting, temporalPaint, highResolution, negotiatedLimit]);

  const current = session.current?.lookSignature === lookSignature ? session.current : null;
  const exactImage = contentKey ? current?.cache.get(contentKey) : undefined;
  useEffect(() => {
    if (current && exactImage && current.cache.get(contentKey) === exactImage) {
      current.cache.delete(contentKey);
      current.cache.set(contentKey, exactImage);
      lastPresented.current = { continuityKey, image: exactImage };
    }
  }, [current, contentKey, continuityKey, exactImage]);
  const retainedImage = continuityKey && lastPresented.current?.continuityKey === continuityKey && lastPresented.current.image.resolution === resolution ? lastPresented.current.image : undefined;
  const error = current?.blockedCueKey != null && current.blockedCueKey !== contentKey ? null : current?.error;
  const errorMessage = error?.messageMetadata ? t(error.messageMetadata.key, error.messageMetadata.params) : error?.message;
  // A blocked layout must not leave a scaled, previously valid bitmap looking
  // like the newly requested caption. Ordinary connection errors retain pixels.
  const image = error?.code === 'CAPTION_OVERFLOW' || current?.pendingFocusKey === contentKey ? undefined : exactImage || retainedImage;
  const transform = !exactImage && image && frame ? captionPreviewTransform(image.appearance, payload.appearance, image.width, image.height, image.bounds, frame.width, frame.height) : undefined;
  const box = focusMask
    ? state?.key && identities.needsFocus(state) ? image?.focusBounds : undefined
    : image?.bounds;
  const preparing = usePreparingBanner(error || image ? 'reset' : state?.key ? 'missing'
    : state && state.endMs - state.atMs <= MISS_GRACE_MS ? 'short-gap' : 'reset');
  const retry = (trigger: HTMLButtonElement) => {
    if (!current) return;
    if (document.activeElement === trigger) {
      const target = recoveryFocusTarget.current;
      if (target?.isConnected) {
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      }
    }
    current.error = null; current.blockedCueKey = null; current.retries = 0; current.retryAfter = 0; current.pendingFocusKey = null; redraw();
  };

  return <>
    {frame && image && <div className="native-caption-surface" data-preview-mode={exactImage ? 'exact' : transform ? 'interpolated' : 'pending'} data-paint-key={renderKey} style={{ left: frame.x, top: frame.y, width: frame.width, height: frame.height }}>
      <div className="native-caption-canvas" style={{ transform, transformOrigin: '0 0' }}>
      <img className="native-caption-image" src={`data:image/png;base64,${image.png}`} alt={state?.text || ''} draggable={false}/>
      {reviewFocus && box && <div key={focusKey} className="native-caption-focus" style={{ left: `${box.x / image.width * 100}%`, top: `${box.y / image.height * 100}%`, width: `${box.width / image.width * 100}%`, height: `${box.height / image.height * 100}%` }} aria-hidden="true">
        <div className="review-focus-frame">
          {focusLabel && <span className="review-focus-label">{t('media.caption.reviewing')}</span>}
          <i className="review-focus-corner review-focus-tl"/><i className="review-focus-corner review-focus-tr"/><i className="review-focus-corner review-focus-bl"/><i className="review-focus-corner review-focus-br"/>
        </div>
      </div>}
      </div>
    </div>}
    {image && !exactImage && !error && <div className="native-preview-refining">{t(transform ? 'media.caption.refining' : 'media.caption.updating')}</div>}
    {state?.key && (preparing || error) && <div className={`native-preview-status ${error ? 'error' : ''}`} role={error || paused ? 'status' : undefined}>
      <span data-server-text={error?.serverText || undefined}>{errorMessage || t('media.caption.preparing')}</span>
      {error?.code === 'font-unavailable' && onChooseFont && <button type="button" onClick={(event) => onChooseFont(event.currentTarget)}>{t('media.caption.chooseFont')}</button>}
      {error && <button type="button" onClick={(event) => retry(event.currentTarget)}>{t('media.caption.retry')}</button>}
    </div>}
  </>;
});

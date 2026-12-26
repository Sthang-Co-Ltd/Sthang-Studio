import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useReducer, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { normalizeCaptionAppearance, prepareCaptionTimeline, resolveCaptionMotionGeometry, resolveVideoDimensions, type CaptionAppearance, type CaptionProject, type CaptionSegment, type CaptionRenderState, type VideoResolutionPreset } from '@kcs/shared';
import { captionPreviewPaintKey, captionPreviewReplayStates, captionPreviewStateIndex, containedVideoFrame } from '../caption-preview-plan';
import { captionMotionCompositeStyle, captionPreviewMode, captionPreviewRequestTime, pausedExactRampTail, planMotionPlaybackStates, singleCueMotion, type CaptionPreviewMode } from '../caption-preview-motion';
import { exactAnchorTransform, handoffWeights } from '../caption-motion-handoff';
import { normalizeMediaTimeMs } from '../caption-navigation';
import { admitPreviewSessionBatch, decodePreviewBatch, MAX_CACHED_PREVIEW_BYTES, MAX_DECODE_BYTES, PREFETCH_PRESSURE_BYTES, previewFrameLimit, reservePreviewCache, type ImageFrame } from '../native-preview-cache';
import { captionPreviewIdentities, captionPreviewTransform } from '../caption-preview-interaction';
import { estimateNativePreviewLatencyMs, expiredNativePreviewCurrent, leadingNativePreviewModeBatch, planNativePreviewBatch, planNativePreviewCatchup, nativePreviewCatchupTimeoutMs, retainNativePreviewPrefetch, retainNativePreviewStream, shouldRequestNativePreviewCatchup, nativePreviewWindow, streamBatchLimit } from '../native-preview-scheduler';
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
  mode: CaptionPreviewMode;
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

type MotionAnchor = { image: ImageFrame; key: string; state: CaptionRenderState; opacity: number };
type PresentedMotion = MotionAnchor & {
  scope: string;
  cue: CaptionSegment;
  restingKey: string;
  direction: 'entrance' | 'exit';
  anchor: MotionAnchor | undefined;
};

const MAX_BUSY_PREVIEW_RETRIES = 3;
const MAX_RECONNECT_PREVIEW_RETRIES = 6;
const REPLAY_RESTING_OPENING_LIMIT = 8;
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
  /** Resolve after the exact native opening and bounded resting warm-up. */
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
  const timeline = useMemo(() => prepareCaptionTimeline(captions, highlightWords), [captions, highlightWords]);
  const base = useMemo(() => timeline.plan(), [timeline]);
  const { states: exactStates, contextIndices } = useMemo(
    () => motionActive ? timeline.plan({ motionPreset, motionDurationMs }) : base,
    [base, timeline, motionActive, motionPreset, motionDurationMs],
  );
  const playbackStates = useMemo(() => motionActive ? planMotionPlaybackStates(exactStates, base.states) : exactStates,
    [motionActive, exactStates, base]);
  // The parent's ordinary HTMLMediaElement timeupdate callback can be spaced
  // roughly a quarter-second apart. Spoken words can be much shorter. Sample
  // the actual video clock when this component renders and request a local
  // redraw only as a displayed native paint boundary is crossed. This avoids
  // re-rendering the whole editor on every decoded video frame.
  const video = mediaElement instanceof HTMLVideoElement ? mediaElement : null;
  const clock = video && video.readyState >= HTMLMediaElement.HAVE_METADATA ? normalizeMediaTimeMs(video.currentTime) : NaN;
  const liveTimeMs = Number.isFinite(clock) ? clock : timeMs;
  const paused = video?.paused !== false;
  const playing = !paused && !video?.seeking && !video?.ended;
  const states = playing ? playbackStates : exactStates;
  const index = captionPreviewStateIndex(states, liveTimeMs);
  const state = states[index];
  const focusMask = useMemo(() => {
    // Review brackets identify the decision target even at the transparent start
    // of a fade. Native focus masks ignore opacity without changing caption pixels.
    if (!focusIndices.length) return undefined;
    if (motionActive) return focusIndices;
    const selected = new Set(focusIndices);
    return exactStates.some((item) => {
      const active = item.key ? item.key.split(',').map(Number) : [];
      return active.some((id) => selected.has(id)) && active.some((id) => !selected.has(id));
    }) ? focusIndices : undefined;
  }, [exactStates, focusIndices, motionActive]);
  const payload = useMemo(() => ({ resolution, appearance: normalizedAppearance }), [normalizedAppearance, resolution]);
  const lookSignature = useMemo(() => JSON.stringify([project.id, project.media.filename, project.media.size, resolution, normalizedAppearance, fontRevision]),
    [project.id, project.media.filename, project.media.size, resolution, normalizedAppearance, fontRevision]);
  const exactIdentities = useMemo(() => captionPreviewIdentities(captions, focusMask, normalizedAppearance, 'exact', contextIndices),
    [captions, focusMask, normalizedAppearance, contextIndices]);
  const restingIdentities = useMemo(() => captionPreviewIdentities(captions, focusMask, normalizedAppearance, 'resting', contextIndices),
    [captions, focusMask, normalizedAppearance, contextIndices]);
  const keyOf = (target: CaptionRenderState) => (captionPreviewMode(target) === 'resting' ? restingIdentities : exactIdentities).keyOf(target);
  const contentKey = state?.key ? keyOf(state) : '';
  const anchorKey = contentKey || String(state?.atMs ?? -1);
  const targetsMatch = (mode: CaptionPreviewMode, targets: { atMs: number; key: string }[]) => targets.every(({ atMs, key }) => {
    const timeline = mode === 'resting' ? playbackStates : exactStates;
    const target = timeline[captionPreviewStateIndex(timeline, atMs)];
    const identities = mode === 'resting' ? restingIdentities : exactIdentities;
    return target?.key && captionPreviewMode(target) === mode && identities.keyOf(target) === key;
  });
  const sessions = useMemo(() => ({ exact: previewSession(JSON.stringify([lookSignature, 'exact'])), resting: previewSession(JSON.stringify([lookSignature, 'resting'])) }), [lookSignature]);
  const sessionRef = useRef(sessions);
  sessionRef.current = sessions;
  const { exact: exactSession, resting: restingSession } = sessions;
  const streamLimitRef = useRef(originStreamLimit);
  const observeCapability = (response: Response) => {
    // Busy/error replies may omit the header after a successful negotiation.
    if (response.headers.has('X-Studio-Preview-Stream')) originStreamLimit = parseStreamCapabilityHeader(response);
    streamLimitRef.current = originStreamLimit;
  };
  const activeRequests = useRef(new Map<CaptionPreviewMode, ActivePreviewRequest>());
  const replayPreparation = useRef<{ controller: AbortController; lookSignature: string; targets: { atMs: number; key: string; mode: CaptionPreviewMode }[] } | null>(null);
  const lastPresented = useRef<PresentedFrame | null>(null);
  const presentedMotion = useRef<PresentedMotion | undefined>(undefined);
  const lastPausedChange = useRef({ anchorKey: '', time: -Infinity, rapid: false });
  const lastStart = useRef(0);
  const playbackEpoch = useRef(0);
  const catchupDemand = useRef<{ lookSignature: string; epoch: number; durationMs: number; rate: number } | null>(null);
  const catchupDurations = useRef<{ lookSignature: string; epoch: number; samples: number[] }>({ lookSignature: '', epoch: 0, samples: [] });
  const changedAt = useRef({ lookSignature, time: performance.now() });
  if (changedAt.current.lookSignature !== lookSignature) changedAt.current = { lookSignature, time: performance.now() };
  const [revision, redraw] = useReducer((value: number) => value + 1, 0);
  const [frame, setFrame] = useState<ReturnType<typeof containedVideoFrame>>(null);
  const continuityFor = (key: string) => key && JSON.stringify([project.id, project.media.filename, project.media.size, key]);
  const continuityKey = continuityFor(contentKey);
  const cachedSize = exactSession.cache.values().next().value ?? restingSession.cache.values().next().value;
  const size = cachedSize ?? (video?.videoWidth && video.videoHeight ? resolveVideoDimensions(video.videoWidth, video.videoHeight, resolution) : null);
  const highResolution = size ? size.width * size.height > 1920 * 1080 : resolution === '1440p' || resolution === '2160p';
  // Unusually large source canvases retain the legacy single-image decode.
  const oversizedCanvas = Boolean(size && size.width * size.height * 4 > MAX_DECODE_BYTES)
    || exactSession.oversizedCanvas === true || restingSession.oversizedCanvas === true;
  const negotiatedLimit = interacting || oversizedCanvas ? 0 : streamLimitRef.current;
  const pinnedKeys = (mode: CaptionPreviewMode) => {
    if (mode === 'resting' && !motionActive) return new Set<string>();
    const timeline = mode === 'exact' ? exactStates : playbackStates;
    const position = captionPreviewStateIndex(timeline, liveTimeMs);
    const pinned = new Set(nativePreviewWindow(timeline, position, negotiatedLimit, highResolution, keyOf)
      .filter((item) => item.key && captionPreviewMode(item) === mode).map(keyOf));
    const presented = lastPresented.current;
    if (presented?.image.mode === mode) for (const [key, image] of sessions[mode].cache) {
      if (image === presented.image) pinned.add(key);
    }
    const bridgeAnchor = presentedMotion.current?.anchor;
    if (mode === 'exact' && bridgeAnchor) pinned.add(bridgeAnchor.key);
    return pinned;
  };

  const presentation = useRef({ contentKey, anchorKey, pinnedKeys });
  presentation.current = { contentKey, anchorKey, pinnedKeys };

  const readPresentation = (atMs: number, playingNow: boolean) => {
    const exactIndex = captionPreviewStateIndex(exactStates, atMs);
    const motionState = exactStates[exactIndex];
    const restingState = motionActive ? playbackStates[captionPreviewStateIndex(playbackStates, atMs)] : undefined;
    const resting = restingState?.key && captionPreviewMode(restingState) === 'resting' ? restingIdentities.keyOf(restingState) : '';
    const exact = motionState?.key ? exactIdentities.keyOf(motionState) : '';
    const scheduledMode = playingNow && resting ? 'resting' : 'exact';
    const scheduledKey = scheduledMode === 'resting' ? resting : exact;
    const scheduled = sessions[scheduledMode];
    const error = scheduled.blockedCueKey !== null && scheduled.blockedCueKey !== scheduledKey ? null : scheduled.error;
    const ramp = singleCueMotion(motionState, captions);
    const scope = ramp && JSON.stringify([lookSignature, playbackEpoch.current, focusKey, focusLabel, exactIdentities.needsFocus(motionState)]);
    const hidden = error?.code === 'CAPTION_OVERFLOW' || scheduled.pendingFocusKey === scheduledKey;
    const previous = presentedMotion.current;
    const continuing = playingNow && !interacting && !error && !hidden && ramp && previous
      && previous.scope === scope && previous.cue === ramp.cue && previous.state.atMs <= motionState.atMs
      && (previous.direction === ramp.direction || (ramp.direction === 'exit' && (previous.opacity === 1 || ramp.opacity === 1))) ? previous : undefined;
    const midRamp = ramp && ramp.opacity > 0 && ramp.opacity < 1;
    const restingImage = restingSession.cache.get(resting);
    const exactImage = exactSession.cache.get(exact);
    // Exact playback can continue from a pause or the start of a prepared
    // Replay opening. Once a ramp is composited, ignore incidental cache hits.
    const bridge = continuing && continuing.restingKey === resting ? continuing.anchor : undefined;
    const preferResting = bridge || (midRamp && continuing?.image.mode === 'resting');
    const readyImage = preferResting ? restingImage : exactImage ?? restingImage;
    const anchor = midRamp && readyImage?.mode === 'resting' && continuing && continuing.restingKey === resting
      ? bridge ?? (continuing.image.mode === 'exact' ? continuing : undefined) : undefined;
    const retained = lastPresented.current;
    const retainedKey = retained?.image.mode === 'resting' ? resting : exact;
    const retainedImage = retainedKey && retained?.continuityKey === continuityFor(retainedKey) && retained.image.resolution === resolution
      ? retained.image : undefined;
    // Only the current cue/word and focus mask can bridge an in-flight exact
    // request. Overflow and missing focus evidence still hide the pixels.
    const image = hidden ? undefined : readyImage ?? retainedImage;
    const visualKey = image?.mode === 'resting' ? resting : exact;
    const motion: PresentedMotion | undefined = ramp && scope && resting && !error && !interacting && image && image === readyImage
      ? { scope, cue: ramp.cue, state: motionState, restingKey: resting, direction: ramp.direction, opacity: ramp.opacity, key: visualKey, image, anchor } : undefined;
    return { motionState, exactIndex, error, readyImage, image, visualKey, scheduledKey, motion, anchor };
  };
  const rendered = readPresentation(liveTimeMs, playing);
  const surface = useRef<HTMLDivElement>(null);
  const motionWrapper = useRef<HTMLDivElement>(null);
  const captionImage = useRef<HTMLImageElement>(null);
  const anchorImage = useRef<HTMLImageElement>(null);
  type MotionPaint = ReturnType<typeof readPresentation>;
  const motionStyle = ({ image, motionState, motion, anchor }: MotionPaint) => {
    const style = image?.mode === 'resting' && motionState && frame
      ? captionMotionCompositeStyle(motionState, resolveCaptionMotionGeometry(image.appearance, image.width, image.height, motionState),
        image.width, image.height, frame.width, frame.height) : { transform: 'none', transformOrigin: '0 0', opacity: 1 };
    if (!anchor || !motion || !frame) return { ...style, anchorStyle: undefined };
    const { image: exact, state, opacity } = anchor;
    const weights = handoffWeights(motion.direction, opacity, motion.opacity);
    const transform = exactAnchorTransform(resolveCaptionMotionGeometry(exact.appearance, exact.width, exact.height, state),
      frame.width / exact.width, frame.height / exact.height);
    return { ...style, opacity: weights.resting, anchorStyle: { opacity: weights.exact, transform } };
  };
  const applyMotion = (paint: MotionPaint) => {
    if (!motionWrapper.current || !captionImage.current) return;
    const composite = motionStyle(paint);
    motionWrapper.current.style.transform = composite.transform;
    motionWrapper.current.style.transformOrigin = composite.transformOrigin;
    captionImage.current.style.opacity = String(composite.opacity);
    if (anchorImage.current && composite.anchorStyle) {
      anchorImage.current.style.opacity = String(composite.anchorStyle.opacity);
      anchorImage.current.style.transform = composite.anchorStyle.transform;
    }
    presentedMotion.current = paint.motion;
    if (surface.current && paint.motionState?.key) surface.current.dataset.paintKey = captionPreviewPaintKey(paint.motionState);
  };
  const committed = useRef(rendered);
  useLayoutEffect(() => {
    committed.current = rendered;
    if (!frame || !rendered.image) presentedMotion.current = undefined;
    applyMotion(rendered);
  });
  const paintAt = useRef({ readPresentation, applyMotion, motionActive });
  paintAt.current = { readPresentation, applyMotion, motionActive };

  // These events can occur without changing the paint index. A speculative
  // request is useful only for uninterrupted playback at the same rate.
  useEffect(() => {
    if (!mediaElement) return;
    const reset = (event?: Event) => {
      playbackEpoch.current += 1;
      catchupDemand.current = null;
      catchupDurations.current = { lookSignature: '', epoch: playbackEpoch.current, samples: [] };
      for (const [mode, request] of activeRequests.current) {
        // A paused warm-up has no playback deadline. A rate chosen just before
        // play can keep its pixels in flight if they still cover the new window.
        if (event?.type === 'ratechange' && mode === 'resting' && request.paused) {
          request.playbackEpoch = playbackEpoch.current;
          request.playbackRate = mediaElement.playbackRate;
          continue;
        }
        if (!request.streaming && request.kind === 'current') continue;
        request.cancel();
        activeRequests.current.delete(mode);
      }
      redraw();
    };
    mediaElement.addEventListener('play', redraw);
    mediaElement.addEventListener('seeked', redraw);
    for (const event of ['seeking', 'pause', 'ratechange', 'emptied']) mediaElement.addEventListener(event, reset);
    return () => {
      mediaElement.removeEventListener('play', redraw);
      mediaElement.removeEventListener('seeked', redraw);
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
    const repaintOnTransition = () => {
      const atMs = normalizeMediaTimeMs(video.currentTime);
      if (disposed || !Number.isFinite(atMs)) return;
      const { readPresentation, applyMotion, motionActive } = paintAt.current;
      const next = readPresentation(atMs, !video.paused && !video.seeking && !video.ended);
      const previous = committed.current;
      if (next.scheduledKey === previous.scheduledKey && next.visualKey === previous.visualKey && next.image === previous.image && next.anchor === previous.anchor
        && (motionActive || next.exactIndex === previous.exactIndex)) {
        if (next.image?.mode === 'resting') applyMotion(next);
        return;
      }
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
  }, [video, exactStates]);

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
    for (const request of activeRequests.current.values()) request.cancel();
    activeRequests.current.clear();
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
      for (const request of activeRequests.current.values()) request.cancel();
      activeRequests.current.clear();
      const current = exactSession;
      const selected = captionPreviewReplayStates(exactStates, startMs, endMs);
      if (!selected.length) return false;
      const controller = new AbortController();
      // Bound resting warm-up to one native batch. Normal playback loads the
      // tail rather than pinning every word paint in a long selected cue.
      const restingOpening = motionActive ? captionPreviewReplayStates(
        playbackStates, startMs, endMs, REPLAY_RESTING_OPENING_LIMIT,
        state => captionPreviewMode(state) === 'resting' ? restingIdentities.keyOf(state) : undefined,
      ) : [];
      const replayPaints = [
        { mode: 'exact' as const, states: selected, identities: exactIdentities },
        { mode: 'resting' as const, states: restingOpening, identities: restingIdentities },
      ];
      const targets = replayPaints.flatMap(({ mode, states, identities }) =>
        states.map((state) => ({ mode, atMs: state.atMs, key: identities.keyOf(state) })));
      const preparing = { lookSignature: current.lookSignature, controller, targets };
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
        const replayPins = {
          exact: pinnedKeys('exact'),
          resting: pinnedKeys('resting'),
        };
        for (const target of targets) replayPins[target.mode].add(target.key);
        // Resting warm-up is optional under cache pressure. It cannot block the
        // exact opening. The warm-up in turn must preserve that opening.
        const evictableResting = new Set<string>();
        for (const { mode, states, identities } of replayPaints) {
          const session = sessions[mode];
          const otherMode = mode === 'exact' ? 'resting' : 'exact';
          const other = sessions[otherMode];
          const unique = new Map(states.map((state) => [identities.keyOf(state), state]));
          const missing = [...unique].filter(([key]) => !session.cache.has(key)).map(([, state]) => state);
          for (let offset = 0; offset < missing.length; offset += 8) {
            if (controller.signal.aborted) return false;
            const batch = missing.slice(offset, offset + 8);
            const samples = batch.map((state) => ({ ...state, atMs: captionPreviewRequestTime(state) }));
            const response = await fetch(`/api/video-export/${encodeURIComponent(project.id)}/preview`, {
              method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, signal: controller.signal,
              body: JSON.stringify({ ...payload, ...identities.selection(batch),
                timesMs: samples.map((state) => state.atMs), ...(mode === 'resting' ? { paint: mode } : {}) }),
            });
            observeCapability(response);
            const result = await readCaptionPreviewResponse(response, 'media.caption.replayFailedStatus');
            const decoded = await decodePreviewBatch(result, samples, identities, { ...payload, mode }, controller.signal);
            if (controller.signal.aborted || sessionRef.current[mode] !== session) return false;
            if ('failure' in decoded) {
              if (decoded.failure === 'focus' || decoded.failure === 'aborted') return false;
              if (mode === 'resting' && decoded.failure === 'limit') break;
              throw captionPreviewError(decoded.failure === 'limit' ? 'media.caption.replayFrameLimit' : 'media.caption.replayIncompleteFrames');
            }
            const staged = admitPreviewSessionBatch(session.cache, other.cache, decoded.frames, replayPins[mode],
              mode === 'exact' ? evictableResting : replayPins.exact,
              previewFrameLimit(mode === 'resting' ? highlightWords : temporalPaint, result.width, result.height));
            if (!staged) {
              if (mode === 'resting') break;
              throw captionPreviewError('media.caption.replayTooLarge');
            }
            session.cache = staged.cache;
            other.cache = staged.other;
            redraw();
          }
        }
        if (controller.signal.aborted || sessionRef.current.exact !== current) return false;
        if (!targets.every(({ mode, key }) => mode === 'resting' || current.cache.has(key))) {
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
        if (sessionRef.current.exact === current) {
          current.error = {
            message: error.message, code: timedOut ? '' : normalized.code,
            messageMetadata: error.messageMetadata, serverText: error.serverText,
          };
          const exactState = exactStates[captionPreviewStateIndex(exactStates, liveTimeMs)];
          current.blockedCueKey = normalized.code === 'CAPTION_OVERFLOW' || normalized.retryable
            ? exactState?.key ? keyOf(exactState) : '' : null;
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
  }), [sessions, exactStates, exactIdentities, playbackStates, restingIdentities, index, contentKey, interacting, t]);

  useEffect(() => {
    const preparing = replayPreparation.current;
    if (preparing) {
      if (preparing.lookSignature === exactSession.lookSignature && !interacting && preparing.targets.every((target) => targetsMatch(target.mode, [target]))) return;
      preparing.controller.abort();
      replayPreparation.current = null;
    }
    const playback = media.current;
    if (interacting || playback?.paused !== false || playback.seeking
      || catchupDemand.current?.lookSignature !== lookSignature) catchupDemand.current = null;
    if (interacting || playback?.paused !== false || playback.seeking
      || catchupDurations.current.lookSignature !== lookSignature) {
      catchupDurations.current = { lookSignature, epoch: playbackEpoch.current, samples: [] };
    }
    const now = performance.now();
    const currentState = states[index];
    const playheadMode = captionPreviewMode(currentState);
    const playheadSession = sessions[playheadMode];
    const key = contentKey;
    if (paused && lastPausedChange.current.anchorKey !== anchorKey) {
      lastPausedChange.current = { anchorKey, time: now, rapid: now - lastPausedChange.current.time < PAUSED_SETTLE_MS };
    }
    for (const session of [exactSession, restingSession]) {
      if (session.blockedCueKey !== null && session.blockedCueKey !== key) {
        session.error = null;
        session.blockedCueKey = null;
        session.retries = 0;
      }
      if (session.pendingFocusKey !== key) session.pendingFocusKey = null;
    }
    const cachedKeys = new Set([...exactSession.cache.keys(), ...restingSession.cache.keys()]);
    if (playheadSession.confirmCurrentKey !== key || cachedKeys.has(key)) playheadSession.confirmCurrentKey = undefined;
    const streamMaxFrames = playheadSession.confirmCurrentKey ? 0 : negotiatedLimit;
    const tail = motionActive && paused && !playback?.seeking && !interacting && !playheadSession.error
      && streamMaxFrames > 1 ? pausedExactRampTail(states, index, captions, streamBatchLimit(streamMaxFrames, highResolution)) : [];
    const missingTail = tail.find((target) => !cachedKeys.has(keyOf(target)));
    const warmingExact = missingTail && (missingTail === currentState
      || exactSession.prefetchBlockedKey !== streamBlockKey(anchorKey, keyOf(missingTail)));
    const warmingResting = motionActive && paused && !playback?.seeking && !interacting
      && !playheadSession.error && !warmingExact && (!key || cachedKeys.has(key));
    const schedulingStates = warmingExact ? tail : warmingResting ? playbackStates : states;
    const schedulingIndex = warmingExact ? 0 : warmingResting ? captionPreviewStateIndex(schedulingStates, liveTimeMs) : index;
    const activeByMode = activeRequests.current;
    let cancelledPausedCurrent = false;
    for (const [mode, active] of activeByMode) {
      // The media rate can change before its ratechange event is delivered.
      // Match the event handler: paused resting warm-up has no playback deadline.
      if (mode === 'resting' && active.paused && playback && active.playbackEpoch === playbackEpoch.current) {
        active.playbackRate = playback.playbackRate;
      }
      const activeSession = sessions[active.mode];
      const pending = activeSession.pending;
      const sameTargets = targetsMatch(active.mode, active.streaming ? active.targets.filter((target) => pending.has(target.key)) : active.targets);
      const sameLook = active.lookSignature === activeSession.lookSignature;
      const samePlayback = !interacting && playing
        && active.playbackEpoch === playbackEpoch.current && active.playbackRate === playback?.playbackRate;
      const pendingCurrent = sameLook && sameTargets && !!key && pending.has(key);
      if (active.streaming) {
        if (sameLook && sameTargets && !interacting && !playback?.seeking && active.playbackEpoch === playbackEpoch.current
          && active.playbackRate === (playback?.playbackRate ?? 1)) {
          const other = sessions[mode === 'exact' ? 'resting' : 'exact'];
          const retainKeys = motionActive ? new Set([...cachedKeys, ...other.pending]) : cachedKeys;
          const retained = retainNativePreviewStream(schedulingStates, schedulingIndex, retainKeys, pending, liveTimeMs, active.lastTimeMs,
            activeSession.confirmCurrentKey === key ? 0 : negotiatedLimit, highResolution, keyOf);
          if (retained) {
            active.kind = retained;
            active.lastTimeMs = liveTimeMs;
            continue;
          }
        }
      } else if (sameLook && sameTargets) {
        if (active.kind === 'catchup' && samePlayback) continue;
        if (pendingCurrent && active.kind === 'current') {
          active.startedPlaying ||= samePlayback && active.started;
          continue;
        }
        if (pendingCurrent && active.kind === 'prefetch' && pending.size === 1 && active.started) {
          active.kind = 'current';
          active.startedPlaying ||= samePlayback;
          continue;
        }
        if (active.kind === 'current' && samePlayback && active.startedPlaying && active.started
          && liveTimeMs >= active.targets[0].atMs
          && active.mode === playheadMode
          && (!temporalPaint || currentState?.key === states[captionPreviewStateIndex(states, active.targets[0].atMs)]?.key)) continue;
        if (active.kind === 'prefetch' && !interacting && !pendingCurrent && !playback?.seeking
          && active.playbackEpoch === playbackEpoch.current && active.playbackRate === playback?.playbackRate
          && ((active.originKey === anchorKey && (active.paused === paused || active.started))
            || (active.started && samePlayback && retainNativePreviewPrefetch(states, index, cachedKeys, pending, liveTimeMs, keyOf)))) continue;
      }
      // A drag may keep one native render alive as an explicitly non-exact
      // approximation. Never retain a request for changed cue or focus content.
      if (!sameLook && sameTargets && active.started && active.kind === 'current'
        && active.interactive && interacting && active.continuityKey === continuityKey) continue;
      cancelledPausedCurrent = active.kind === 'current' && active.paused && active.started;
      active.cancel();
      activeByMode.delete(mode);
    }
    // A resting stream can publish while the next overlap's exact batch runs.
    // Keep all other dispatches serialized through the ordinary request policy.
    const canLeadOverlap = playing && motionActive && activeByMode.size === 1
      && activeByMode.get('resting')?.streaming === true;
    if (activeByMode.size && !canLeadOverlap) return;
    if (motionActive && paused && !key && !warmingResting) return;
    if (index < 0 && liveTimeMs >= (states.at(-1)?.endMs ?? 0)) return;
    if (playheadSession.error || (key && playheadSession.pendingFocusKey === key)) return;
    const demand = catchupDemand.current;
    catchupDemand.current = null;
    const catchupTimeMs = playback ? normalizeMediaTimeMs(playback.currentTime) : liveTimeMs;
    const catchup = !playheadSession.confirmCurrentKey && streamMaxFrames < 2 && demand && demand.epoch === playbackEpoch.current && demand.rate === playback?.playbackRate
      ? planNativePreviewCatchup(states, captionPreviewStateIndex(states, catchupTimeMs), cachedKeys,
        catchupTimeMs, demand.durationMs, demand.rate, keyOf) : null;
    const covered = canLeadOverlap ? new Set([...cachedKeys, ...restingSession.pending]) : warmingResting ? new Set(cachedKeys) : cachedKeys;
    if (warmingResting) {
      for (const target of nativePreviewWindow(schedulingStates, schedulingIndex, streamMaxFrames, highResolution, keyOf)) {
        if (target.key && captionPreviewMode(target) === 'exact') covered.add(keyOf(target));
      }
    }
    const ordinary = planNativePreviewBatch(schedulingStates, schedulingIndex, covered, temporalPaint, !playing, keyOf, streamMaxFrames, highResolution);
    const planned = catchup || ordinary;
    if (!planned) return;
    let batch = leadingNativePreviewModeBatch(planned);
    const batchMode = captionPreviewMode(batch.states[0]);
    if ((canLeadOverlap && batchMode !== 'exact') || (warmingResting && batchMode !== 'resting')) return;
    if (warmingResting) batch = { ...batch, kind: 'prefetch' };
    if (batch.kind === 'prefetch' && (interacting || (streamMaxFrames < 2 && now - changedAt.current.time < 150))) return;
    const prefetchScope = JSON.stringify([anchorKey, ...batch.states.map(keyOf)]);
    const beforeDispatch = sessions[captionPreviewMode(batch.states[0])];
    if (streamMaxFrames > 1) {
      if (batch.kind === 'prefetch' && beforeDispatch.prefetchBlockedKey === streamBlockKey(anchorKey, keyOf(batch.states[0]))) return;
    } else if (batch.kind !== 'current') {
      const mode = captionPreviewMode(batch.states[0]);
      const previous = beforeDispatch.cache.values().next().value;
      const maxFrames = previous ? previewFrameLimit(mode === 'resting' ? highlightWords : temporalPaint, previous.width, previous.height) : 24;
      const bytes = [...beforeDispatch.cache.values()].reduce((sum, image) => sum + image.png.length, 0);
      const estimatedBytes = Math.max(1024 * 1024, Math.ceil(bytes / Math.max(1, beforeDispatch.cache.size)) * batch.states.length);
      if (beforeDispatch.prefetchBlockedKey === prefetchScope || !reservePreviewCache(new Map(beforeDispatch.cache), pinnedKeys(mode),
        maxFrames - batch.states.length, Math.min(PREFETCH_PRESSURE_BYTES - 1, MAX_CACHED_PREVIEW_BYTES - estimatedBytes))) {
        beforeDispatch.prefetchBlockedKey = prefetchScope;
        if (ordinary?.kind !== 'current') return;
        batch = ordinary;
      }
    }
    const { states: missing, kind } = batch;
    const mode = captionPreviewMode(missing[0]);
    const current = sessions[mode];
    const otherMode = mode === 'exact' ? 'resting' : 'exact';
    const other = sessions[otherMode];
    const identities = mode === 'resting' ? restingIdentities : exactIdentities;
    const decodeLook = { ...payload, mode };
    const samples = missing.map((sample) => sample.atMs === captionPreviewRequestTime(sample)
      ? sample : { ...sample, atMs: captionPreviewRequestTime(sample) });
    const admit = (incoming: Map<string, ImageFrame>, width: number, height: number, speculative: boolean) => {
      if (sessionRef.current[mode] !== current) return false;
      const live = presentation.current;
      const staged = admitPreviewSessionBatch(current.cache, other.cache, incoming, live.pinnedKeys(mode), live.pinnedKeys(otherMode),
        previewFrameLimit(mode === 'resting' ? highlightWords : temporalPaint, width, height), speculative);
      if (!staged) return false;
      current.cache = staged.cache;
      other.cache = staged.other;
      return true;
    };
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
    const plannedAt = performance.now();
    let catchupDeadline = 0;
    const timer = window.setTimeout(() => {
      request.started = true;
      lastStart.current = performance.now();
      // A zero-delay timer can still wait behind main-thread work.
      const startedAt = delay === 0 ? plannedAt : performance.now();
      const dispatchMedia = media.current;
      request.startedPlaying = dispatchMedia?.paused === false && !dispatchMedia.seeking;
      if (kind === 'catchup') {
        // Native preflight can outlive a word (or several cues). Speculation
        // must not monopolize playback until a long server timeout completes.
        const timeoutMs = nativePreviewCatchupTimeoutMs(missing[0].endMs, normalizeMediaTimeMs(media.current?.currentTime ?? 0), request.playbackRate);
        catchupDeadline = window.setTimeout(() => {
          if (activeByMode.get(mode) !== request) return;
          request.cancel();
          activeByMode.delete(mode);
          redraw();
        }, timeoutMs);
      }
      void (async () => {
        try {
          const body = JSON.stringify({ ...payload, ...identities.selection(missing),
            timesMs: samples.map((item) => item.atMs), ...(mode === 'resting' ? { paint: mode } : {}) });
          // Recheck only unstarted playback singletons. The finally block releases
          // this request's pending set and replans against the live media clock.
          if (playing && dispatchMedia && request.startedPlaying && !interacting && kind === 'current' && !request.streaming
            && expiredNativePreviewCurrent(states, missing[0], normalizeMediaTimeMs(dispatchMedia.currentTime), keyOf)) return;
          const response = await fetch(`/api/video-export/${encodeURIComponent(project.id)}/preview`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Accept: request.streaming ? 'application/x-ndjson, application/json' : 'application/json' }, signal: controller.signal,
            body,
          });
          observeCapability(response);
          if (request.streaming || isNativePreviewStream(response)) {
            request.streaming = true;
            await receiveNativePreviewBatch(response, samples, identities, decodeLook, controller.signal, (targetKey, image) => {
              const live = presentation.current;
              if (!admit(new Map([[targetKey, image]]), image.width, image.height, targetKey !== live.contentKey)) return false;
              pendingKeys.delete(targetKey);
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
          const decoded = await decodePreviewBatch(result, samples, identities, decodeLook, controller.signal);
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
          if (!admit(decoded.frames, result.width, result.height, request.kind !== 'current')) {
            if (request.kind !== 'current') {
              current.prefetchBlockedKey = prefetchScope;
              return;
            }
            throw captionPreviewError('media.caption.frameLimit');
          }
          current.prefetchBlockedKey = null;
          current.retries = 0;
          const latest = media.current;
          // Only singleton current/catch-up renders measure latency; a
          // multi-frame prefetch batch would inflate the estimate.
          if ((streamLimitRef.current < 2 || oversizedCanvas) && request.kind !== 'prefetch'
            && request.startedPlaying && sessionRef.current[mode] === current
            && request.playbackEpoch === playbackEpoch.current && latest?.paused === false
            && !latest.seeking && latest.playbackRate === request.playbackRate) {
            const nowMs = normalizeMediaTimeMs(latest.currentTime);
            const durationMs = performance.now() - startedAt;
            const prevSamples = catchupDurations.current.lookSignature === lookSignature && catchupDurations.current.epoch === playbackEpoch.current
              ? catchupDurations.current.samples : [];
            const nextSamples = [...prevSamples.slice(-2), durationMs];
            catchupDurations.current = { lookSignature, epoch: playbackEpoch.current, samples: nextSamples };
            const estimatedDurationMs = estimateNativePreviewLatencyMs(nextSamples);
            const liveCached = new Set([...sessionRef.current.exact.cache.keys(), ...sessionRef.current.resting.cache.keys()]);
            if (shouldRequestNativePreviewCatchup(states, captionPreviewStateIndex(states, nowMs), liveCached,
              { kind: request.kind, endMs: missing[0].endMs }, nowMs, estimatedDurationMs, latest.playbackRate, temporalPaint, keyOf)) {
              catchupDemand.current = { lookSignature, epoch: playbackEpoch.current,
                durationMs: estimatedDurationMs, rate: latest.playbackRate };
            }
          }
        } catch (reason) {
          if (!controller.signal.aborted && sessionRef.current[mode] === current) {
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
          if (activeByMode.get(mode) === request) activeByMode.delete(mode);
          clearOwnedPending();
          if (!controller.signal.aborted) redraw();
        }
      })();
    }, delay);
    const request: ActivePreviewRequest = {
      lookSignature: current.lookSignature,
      mode,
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
    activeByMode.set(mode, request);
  }, [sessions, states, exactIdentities, restingIdentities, index, paused, playing, revision, continuityKey, interacting, temporalPaint, highResolution, negotiatedLimit]);

  const current = sessions[captionPreviewMode(state)];
  const { image, readyImage, error, motionState, visualKey, anchor } = rendered;
  const exactImage = image === readyImage && image?.mode === 'exact';
  const composited = image === readyImage && image?.mode === 'resting';
  useEffect(() => {
    if (!image || image !== readyImage) return;
    const cache = sessions[image.mode].cache;
    if (cache.get(visualKey) !== image) return;
    cache.delete(visualKey);
    cache.set(visualKey, image);
    lastPresented.current = { continuityKey: continuityFor(visualKey), image };
  }, [sessions, visualKey, image, readyImage]);
  const errorMessage = error?.messageMetadata ? t(error.messageMetadata.key, error.messageMetadata.params) : error?.message;
  const transform = image !== readyImage && image && frame ? captionPreviewTransform(image.appearance, payload.appearance, image.width, image.height, image.bounds, frame.width, frame.height) : undefined;
  const composite = motionStyle(rendered);
  const primary = image && <img className="native-caption-image" ref={captionImage} src={`data:image/png;base64,${image.png}`} alt={motionState?.text || ''} draggable={false} style={{ opacity: composite.opacity }}/>;
  const box = focusMask
    ? motionState?.key && exactIdentities.needsFocus(motionState) ? image?.focusBounds : undefined
    : image?.bounds;
  const preparing = usePreparingBanner(error || image ? 'reset' : state?.key ? 'missing'
    : state && state.endMs - state.atMs <= MISS_GRACE_MS ? 'short-gap' : 'reset');
  const retry = (trigger: HTMLButtonElement) => {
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
    {frame && image && <div className="native-caption-surface" ref={surface} data-preview-mode={anchor ? 'bridged' : exactImage ? 'exact' : composited ? 'composited' : transform ? 'interpolated' : 'pending'} data-paint-key={motionState?.key ? captionPreviewPaintKey(motionState) : ''} style={{ left: frame.x, top: frame.y, width: frame.width, height: frame.height }}>
      <div className="native-caption-canvas" style={{ transform, transformOrigin: '0 0' }}>
        <div className="native-caption-motion" ref={motionWrapper} style={{ transform: composite.transform, transformOrigin: composite.transformOrigin }}>
          {anchor ? <div className="native-caption-blend">
            {primary}
            <img className="native-caption-anchor" ref={anchorImage} src={`data:image/png;base64,${anchor.image.png}`} alt="" aria-hidden="true" draggable={false} style={composite.anchorStyle}/>
          </div> : primary}
          {reviewFocus && box && <div key={focusKey} className="native-caption-focus" style={{ left: `${box.x / image.width * 100}%`, top: `${box.y / image.height * 100}%`, width: `${box.width / image.width * 100}%`, height: `${box.height / image.height * 100}%` }} aria-hidden="true">
            <div className="review-focus-frame">
              {focusLabel && <span className="review-focus-label">{t('media.caption.reviewing')}</span>}
              <i className="review-focus-corner review-focus-tl"/><i className="review-focus-corner review-focus-tr"/><i className="review-focus-corner review-focus-bl"/><i className="review-focus-corner review-focus-br"/>
            </div>
          </div>}
        </div>
      </div>
    </div>}
    {image && !exactImage && !(playing && composited) && !error && <div className="native-preview-refining">{t(transform ? 'media.caption.refining' : 'media.caption.updating')}</div>}
    {state?.key && (preparing || error) && <div className={`native-preview-status ${error ? 'error' : ''}`} role={error || paused ? 'status' : undefined}>
      <span data-server-text={error?.serverText || undefined}>{errorMessage || t('media.caption.preparing')}</span>
      {error?.code === 'font-unavailable' && onChooseFont && <button type="button" onClick={(event) => onChooseFont(event.currentTarget)}>{t('media.caption.chooseFont')}</button>}
      {error && <button type="button" onClick={(event) => retry(event.currentTarget)}>{t('media.caption.retry')}</button>}
    </div>}
  </>;
});

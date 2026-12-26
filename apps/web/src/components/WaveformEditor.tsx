import { useI18n } from '../i18n';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { useTimingDock } from './EditorLayout';
import { EDITOR_LAYOUT_CHANGE } from '../editor-layout-state';
import type { CaptionSegment, TimedToken } from '@kcs/shared';
import { hasWordTimingEvidence, highlightAttention, resolveCaptionWordTiming, validateMarkedWordTiming } from '@kcs/shared';
import {
  AudioLines,
  LocateFixed,
  Focus,
  Expand,
  ZoomOut,
  ZoomIn,
  RefreshCw,
  ScanLine,
  ChevronLeft,
  ChevronRight,
  Play,
  Square,
  Undo2,
  Redo2,
} from 'lucide-react';
import { decodeWaveformAudio } from '../audio/wav';
import { computeSpectrum } from '../audio/spectrum';
import { buildWaveformPeaks, waveformExtrema, type WaveformPeaks } from '../audio/peaks';
import { TimestampInput } from './TimestampInput';
import { formatTimestamp } from '../timestamp';
import { focusedTimingViewport, sameTimingRevision, timingPreviewWindow, type TimingEditKind } from '../timing-edit';
import { captionTimingBasisMatches, prepareCaptionTiming, planCaptionTimingEdit, timingTransactionMatches, type CaptionTimingGestureBasis, type CaptionTimingOptions, type CaptionTimingTransaction, type PreparedCaptionTiming } from '../caption-timing-transaction';
import type { TimingPlaybackRange } from '../timing-playback';
import { WordTimingPanel, type WordTimingSyncResult } from './WordTimingPanel';
import { changeWordTiming } from '../word-timing-edit';
import { hitTestWaveformEdges, type WaveformEdgeTarget } from './waveform-hit-targets';
import './waveform-editor.css';

interface WaveformEditorProps {
  projectId: string;
  mediaIdentity: string;
  mediaDurationMs?: number;
  captions: CaptionSegment[];
  tokens: TimedToken[];
  selectedIds: string[];
  playheadMs: number;
  playbackRate: number;
  initialMode: 'waveform' | 'spectrum';
  initialZoom: number;
  editMode: 'caption' | 'words';
  onEditModeChange(mode: 'caption' | 'words'): void;
  wordTimingFocus?: { captionId: string; wordId: string } | null;
  onSyncWords(caption: CaptionSegment, signal?: AbortSignal): Promise<WordTimingSyncResult | null>;
  onNextWordTimingIssue?(): void;
  syncDisabled: boolean;
  onOpenAppearance?(): void;
  onTimingControlReady?(target: HTMLElement): void;
  onEditCaptionText(): void;
  onWordPreview(ownerId: string, preview: CaptionTimingTransaction | null): void;
  onSeek(ms: number): void;
  onSelect(id: string): void;
  onTimingChange(before: CaptionSegment[], after: CaptionSegment[], guards?: CaptionSegment[], gestureBasis?: CaptionTimingGestureBasis): boolean;
  onPreview(range: TimingPlaybackRange): void;
  onStopPreview(): void;
  onNotice(message: string): void;
  onPlaybackRate(rate: number): void;
  onPreferenceChange(value: { waveformMode?: 'waveform' | 'spectrum'; waveformZoom?: number }): void;
}

interface DragState {
  captionId: string;
  edge: TimingEditKind;
  before: CaptionSegment;
  basis: CaptionSegment[];
  prepared: PreparedCaptionTiming;
  options: CaptionTimingOptions;
  originMs: number;
  originX: number;
  pointerId: number;
  wordId?: string;
}

type WaveformHover = {
  kind: 'edge' | 'move';
  lane: 'caption' | 'word';
  ownerId: string;
  edge?: 'start' | 'end';
  timeMs?: number;
};

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

function formatMs(value: number) {
  const tenths = Math.max(0, Math.round(value / 100));
  return `${Math.floor(tenths / 600)}:${((tenths % 600) / 10).toFixed(1).padStart(4, '0')}`;
}

// The overview uses the existing multiresolution cache. Panning and playback
// move the native range thumb without redrawing the recording.
function OverviewTrace({ peaks }: { peaks: WaveformPeaks | null }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const ctx = canvas.current?.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, 640, 32);
    const level = peaks?.levels.find(({ min }) => min.length <= 640);
    if (!peaks || !level) return;
    ctx.fillStyle = '#849397';
    const bucketWidth = level.stride * 640 / peaks.samples.length;
    for (let i = 0; i < level.min.length; i++) {
      const top = 16 - 15 * level.max[i];
      ctx.fillRect(i * bucketWidth, top, Math.ceil(bucketWidth), Math.max(1, (level.max[i] - level.min[i]) * 15));
    }
  }, [peaks]);
  return <canvas ref={canvas} width={640} height={32} aria-hidden="true"/>;
}

function nearestBoundary(tokens: TimedToken[], value: number, edge: TimingEditKind) {
  let result = value;
  let distance = Number.POSITIVE_INFINITY;
  for (const token of tokens) {
    const candidate = edge === 'end' ? token.endMs : token.startMs;
    const next = Math.abs(candidate - value);
    if (next < distance) { distance = next; result = candidate; }
  }
  return distance <= 220 ? result : value;
}

type Spectrum = ReturnType<typeof computeSpectrum>;
interface WaveformMemoryEntry {
  samples: Float32Array;
  durationMs: number;
  spectrum: Spectrum | null;
  peaks?: WaveformPeaks | null;
  touchedAt: number;
}

const waveformMemory = new Map<string, WaveformMemoryEntry>();
const maxWaveformMemoryEntries = 4;
const maxWaveformMemoryBytes = 128 * 1024 * 1024;

function waveformIdentity(projectId: string, mediaIdentity: string, tokens: TimedToken[]) {
  const first = tokens[0];
  const last = tokens.at(-1);
  return JSON.stringify([
    projectId,
    mediaIdentity,
    tokens.length,
    first?.id || 'none',
    first?.startMs ?? 0,
    last?.id || 'none',
    last?.endMs ?? 0,
  ]);
}

function entryBytes(entry: WaveformMemoryEntry) {
  return entry.samples.byteLength + (entry.spectrum?.values.byteLength || 0) + (entry.peaks?.byteLength || 0);
}

function trimWaveformMemory(keepKey: string) {
  const entries = [...waveformMemory.entries()]
    .sort((a, b) => a[0] === keepKey ? -1 : b[0] === keepKey ? 1 : b[1].touchedAt - a[1].touchedAt);
  let keptBytes = 0;
  let keptEntries = 0;
  for (const [key, entry] of entries) {
    const bytes = entryBytes(entry);
    const isCurrent = key === keepKey;
    const fits = keptEntries < maxWaveformMemoryEntries && keptBytes + bytes <= maxWaveformMemoryBytes;
    if ((isCurrent && bytes <= maxWaveformMemoryBytes) || fits) {
      keptEntries += 1;
      keptBytes += bytes;
    } else {
      waveformMemory.delete(key);
    }
  }
}

function rememberWaveform(key: string, entry: WaveformMemoryEntry) {
  if (entryBytes(entry) > maxWaveformMemoryBytes) {
    waveformMemory.delete(key);
    return;
  }
  waveformMemory.set(key, { ...entry, touchedAt: Date.now() });
  trimWaveformMemory(key);
}

function recalledWaveform(key: string) {
  const entry = waveformMemory.get(key);
  if (!entry) return null;
  entry.touchedAt = Date.now();
  return entry;
}

export function WaveformEditor({
  projectId,
  mediaIdentity,
  mediaDurationMs,
  captions,
  tokens,
  selectedIds,
  playheadMs,
  playbackRate,
  initialMode,
  initialZoom,
  editMode,
  onEditModeChange,
  onSyncWords,
  wordTimingFocus,
  onNextWordTimingIssue,
  syncDisabled,
  onOpenAppearance,
  onTimingControlReady,
  onEditCaptionText,
  onWordPreview,
  onSeek,
  onSelect,
  onTimingChange,
  onPreview,
  onStopPreview,
  onNotice,
  onPlaybackRate,
  onPreferenceChange,
}: WaveformEditorProps) {
  const { t } = useI18n();
  const timingDock = useTimingDock();
  const unavailableId = useId();
  const waveformHintId = useId();
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const playheadCanvas = useRef<HTMLCanvasElement | null>(null);
  const host = useRef<HTMLDivElement | null>(null);
  const pairedAction = useRef<HTMLButtonElement | null>(null);
  const captionEdgesButton = useRef<HTMLButtonElement>(null);
  const canvasHost = useRef<HTMLDivElement | null>(null);
  const samplesRef = useRef<Float32Array | null>(null);
  const [durationMs, setDurationMs] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [width, setWidth] = useState(900);
  const [mode, setMode] = useState<'waveform' | 'spectrum'>(initialMode);
  const [zoom, setZoom] = useState(clamp(initialZoom || 2, 1, 24));
  const [viewStartMs, setViewStartMs] = useState(0);
  const [follow, setFollow] = useState(true);
  const [snap, setSnap] = useState<'word' | 'silence' | 'off'>(tokens.length ? 'word' : 'off');
  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const lastDragX = useRef(0);
  const [dragPreview, setDragPreview] = useState<CaptionSegment[] | null>(null);
  const [hover, setHover] = useState<WaveformHover | null>(null);
  const [allowOverlap, setAllowOverlap] = useState(false);
  const [sharedBoundary, setSharedBoundary] = useState(false);
  const [selectedWordId, setSelectedWordId] = useState<string | null>(null);
  const [wordCandidate, setWordCandidate] = useState<{ ownerId: string; preview: CaptionTimingTransaction } | null>(null);
  const [showReferenceWords, setShowReferenceWords] = useState(false);
  const [stepMs, setStepMs] = useState(50);
  const [loop, setLoop] = useState(false);
  const history = useRef<{ undo: CaptionTimingTransaction[]; redo: CaptionTimingTransaction[] }>({ undo: [], redo: [] });
  const [, setHistoryRevision] = useState(0);
  const focusIdentity = useRef('');
  const [spectrum, setSpectrum] = useState<Spectrum | null>(null);
  const [peaks, setPeaks] = useState<WaveformPeaks | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const selected = useMemo(() => new Set(selectedIds), [selectedIds]);
  const memoryKey = useMemo(() => waveformIdentity(projectId, mediaIdentity, tokens), [projectId, mediaIdentity, tokens]);
  const captionIndex = captions.findIndex((caption) => caption.id === selectedIds[0]);
  const selectedCaption = captions[captionIndex];
  const validCandidate = wordCandidate && selectedCaption?.id === wordCandidate.ownerId
    && timingTransactionMatches(captions, wordCandidate.preview) ? wordCandidate.preview : null;
  const previewCaptions = dragPreview ?? validCandidate?.after;
  const currentCaption = previewCaptions?.find((caption) => caption.id === selectedCaption?.id) ?? selectedCaption;
  const drawnCaptions = useMemo(() => previewCaptions ? captions.map((caption) => previewCaptions.find((preview) => preview.id === caption.id) ?? caption) : captions, [captions, previewCaptions]);
  const maxZoom = Math.max(24, durationMs / 500);
  const viewDurationMs = durationMs ? durationMs / zoom : 1;
  const viewEndMs = viewStartMs + viewDurationMs;
  const maxViewStartMs = Math.max(0, durationMs - viewDurationMs);
  const editLimitMs = mediaDurationMs && Number.isFinite(mediaDurationMs)
    ? (durationMs ? Math.min(durationMs, mediaDurationMs) : mediaDurationMs) : durationMs;
  const preparedTiming = useMemo(() => prepareCaptionTiming(captions, editLimitMs), [captions, editLimitMs]);
  const { repeatedIds } = preparedTiming;
  const ambiguous = Boolean(selectedCaption && repeatedIds.has(selectedCaption.id));
  const editingDisabled = !selectedCaption || ambiguous || Boolean(selectedCaption.timingLocked) || !editLimitMs;
  const editReason = ambiguous ? t('export.checks.duplicateId') : selectedCaption?.timingLocked ? t('timing.locked')
    : !editLimitMs ? t('timing.waveform.waitForAudio') : '';
  const editableWords = useMemo(() => {
    if (!currentCaption) return [];
    if (hasWordTimingEvidence(currentCaption.wordTiming)) {
      const checked = validateMarkedWordTiming(currentCaption.text, currentCaption.wordTiming);
      return checked.ok ? checked.timing.words : [];
    }
    const resolution = resolveCaptionWordTiming(currentCaption);
    return resolution.state === 'stale' ? [] : resolution.words;
  }, [currentCaption]);
  const wordAttention = useMemo(() => currentCaption ? highlightAttention(currentCaption) : 'needs-attention', [currentCaption]);
  const markedWordTiming = hasWordTimingEvidence(currentCaption?.wordTiming);
  const selectedWord = editableWords.find((word) => word.id === selectedWordId) || editableWords[0];
  const canShare = (other?: CaptionSegment) => Boolean(other && !other.timingLocked && !repeatedIds.has(other.id));
  const captionEdges = useMemo<WaveformEdgeTarget[]>(() => captions.flatMap((caption) => {
    if (caption.timingLocked || repeatedIds.has(caption.id)) return [];
    const limits = preparedTiming.limits.get(caption.id);
    const owner = { ownerId: caption.id, selected: selected.has(caption.id) };
    return [
      ...(!sharedBoundary || canShare(limits?.previous) ? [{ ...owner, edge: 'start' as const, timeMs: caption.startMs }] : []),
      ...(!sharedBoundary || canShare(limits?.next) ? [{ ...owner, edge: 'end' as const, timeMs: caption.endMs }] : []),
    ];
  }), [captions, selected, sharedBoundary, preparedTiming]);
  const wordEdges = useMemo<WaveformEdgeTarget[]>(() => selectedCaption?.timingLocked ? [] : editableWords.flatMap((word) => word.startMs === null || word.endMs === null ? [] : [
    { ownerId: word.id, edge: 'start' as const, timeMs: word.startMs, selected: word.id === selectedWord?.id },
    { ownerId: word.id, edge: 'end' as const, timeMs: word.endMs, selected: word.id === selectedWord?.id },
  ]), [editableWords, selectedCaption?.timingLocked, selectedWord?.id]);
  const neighbourLimits = preparedTiming.limits.get(selectedCaption?.id || '')
    || { lower: 0, upper: editLimitMs, previous: undefined, next: undefined };
  useLayoutEffect(() => {
    const gesture = dragRef.current;
    if (!gesture) return;
    const limits = gesture.prepared.limits.get(gesture.captionId);
    const adjoining = gesture.options.sharedBoundary && gesture.edge !== 'move'
      ? gesture.edge === 'start' ? limits?.previous : limits?.next : undefined;
    const owners = adjoining ? [gesture.before, adjoining] : [gesture.before];
    if (gesture.prepared.durationMs === editLimitMs && captionTimingBasisMatches(captions, gesture.basis, owners)) return;
    dragRef.current = null; setDrag(null); setDragPreview(null); setHover(null);
    if (canvas.current?.hasPointerCapture(gesture.pointerId)) canvas.current.releasePointerCapture(gesture.pointerId);
    onNotice(t('timing.waveform.dragChanged'));
  }, [captions, editLimitMs]);
  const edgeBounds = (edge: 'start' | 'end') => {
    if (!currentCaption) return { min: 0, max: editLimitMs, blocked: true };
    if (sharedBoundary) {
      const other = edge === 'start' ? neighbourLimits.previous : neighbourLimits.next;
      return {
        min: edge === 'start' ? (other?.startMs ?? 0) + 40 : currentCaption.startMs + 40,
        max: edge === 'start' ? currentCaption.endMs - 40 : (other?.endMs ?? editLimitMs) - 40,
        blocked: !canShare(other),
      };
    }
    return {
      min: edge === 'start' ? allowOverlap ? 0 : neighbourLimits.lower : currentCaption.startMs + 40,
      max: edge === 'start' ? currentCaption.endMs - 40 : allowOverlap ? editLimitMs : neighbourLimits.upper,
      blocked: false,
    };
  };
  const edgeReason = (edge: 'start' | 'end') => {
    if (editingDisabled || drag || !edgeBounds(edge).blocked) return '';
    const other = edge === 'start' ? neighbourLimits.previous : neighbourLimits.next;
    if (other && repeatedIds.has(other.id)) return t('export.checks.duplicateId');
    return other ? t('timing.waveform.adjoiningLocked')
      : edge === 'start' ? t('timing.waveform.noPreviousCaption') : t('timing.waveform.noNextCaption');
  };

  const focusCaption = (caption = selectedCaption) => {
    if (!caption || !durationMs) return;
    const view = focusedTimingViewport(caption, durationMs);
    setFollow(false);
    setZoom(durationMs / view.spanMs);
    setViewStartMs(view.startMs);
  };

  useEffect(() => () => onStopPreview(), []);
  useEffect(() => { dragRef.current = null; setDrag(null); setDragPreview(null); setHover(null); }, [timingDock]);
  useEffect(() => setHover(null), [selectedCaption?.id, editMode, viewStartMs, viewDurationMs]);
  useEffect(() => {
    const cancelForLayout = () => {
      const gesture = dragRef.current;
      dragRef.current = null; setDrag(null); setDragPreview(null); setHover(null);
      if (gesture && canvas.current?.hasPointerCapture(gesture.pointerId)) canvas.current.releasePointerCapture(gesture.pointerId);
    };
    window.addEventListener(EDITOR_LAYOUT_CHANGE, cancelForLayout);
    return () => window.removeEventListener(EDITOR_LAYOUT_CHANGE, cancelForLayout);
  }, []);

  useEffect(() => {
    setSelectedWordId(null);
    setWordCandidate(null);
    onStopPreview();
  }, [selectedCaption?.id]);
  useEffect(() => {
    if (wordTimingFocus?.captionId === selectedCaption?.id) setSelectedWordId(wordTimingFocus?.wordId ?? null);
  }, [wordTimingFocus, selectedCaption?.id]);
  // Only the docked waveform has an independent inspector. Do not move the
  // inline waveform out from under a pointer or a focused mode button.
  useLayoutEffect(() => {
    if (!timingDock?.contains(document.activeElement)) return;
    const target = editMode === 'words' ? '.word-timing-chips .selected, .word-timing-empty' : '.timing-header';
    host.current?.querySelector(target)?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  }, [editMode, timingDock, selectedWord?.id, drag?.wordId]);
  useLayoutEffect(() => {
    if (editMode === 'caption' && captionEdgesButton.current) onTimingControlReady?.(captionEdgesButton.current);
  }, [editMode, timingDock, onTimingControlReady]);

  useEffect(() => {
    setMode(initialMode);
  }, [projectId, initialMode]);
  useEffect(() => {
    setZoom(clamp(initialZoom || 2, 1, 24));
  }, [projectId, initialZoom]);

  useEffect(() => {
    const element = canvasHost.current;
    if (!element) return;
    const observer = new ResizeObserver((entries) => setWidth(Math.max(1, Math.round(entries[0].contentRect.width))));
    observer.observe(element);
    return () => observer.disconnect();
  }, [timingDock]);

  useEffect(() => {
    for (const key of waveformMemory.keys()) {
      const [cachedProject, cachedMedia] = JSON.parse(key) as [string, string];
      if (cachedProject === projectId && cachedMedia !== mediaIdentity) waveformMemory.delete(key);
    }
    setLoading(true);
    setLoadError('');
    setPeaks(null);
    setSpectrum(null);
    setDurationMs(0);
    samplesRef.current = null;

    if (reloadKey === 0) {
      const remembered = recalledWaveform(memoryKey);
      if (remembered) {
        if (import.meta.env.DEV) {
          (window as unknown as { __STHANG_TEST_HOOKS__?: { onAudioCacheHit?: (key: string) => void } }).__STHANG_TEST_HOOKS__?.onAudioCacheHit?.(memoryKey);
        }
        samplesRef.current = remembered.samples;
        setDurationMs(remembered.durationMs);
        setSpectrum(remembered.spectrum);
        setPeaks(remembered.peaks || null);
        setViewStartMs(0);
        setLoading(false);
        return;
      }
    } else {
      waveformMemory.delete(memoryKey);
    }

    const controller = new AbortController();
    const { signal } = controller;
    const fetchAndDecode = async (forceRefresh: boolean) => {
      const query = new URLSearchParams({ cacheBust: String(Date.now()) });
      if (forceRefresh) query.set('refresh', '1');
      const response = await fetch(`/api/projects/${projectId}/normalized-audio.wav?${query}`, {
        cache: 'no-store', signal,
      });
      if (!response.ok) {
        let detail = '';
        try {
          const body = await response.json() as { error?: string };
          detail = body.error || '';
        } catch {
          // The response may not be JSON; the status still explains the failure.
        }
        throw new Error(detail
          ? t('timing.waveform.loadRequestErrorWithDetail', { status: response.status, detail })
          : t('timing.waveform.loadRequestError', { status: response.status }));
      }
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength < 44) throw new Error(t('timing.waveform.incomplete'));
      return decodeWaveformAudio(buffer);
    };

    const load = async () => {
      try {
        let decoded: Awaited<ReturnType<typeof fetchAndDecode>>;
        try {
          decoded = await fetchAndDecode(reloadKey > 0);
        } catch (firstError) {
          if (signal.aborted || reloadKey > 0) throw firstError;
          console.warn('[waveform] Cached preview failed; rebuilding once.');
          decoded = await fetchAndDecode(true);
        }
        if (signal.aborted) return;
        samplesRef.current = decoded.samples;
        setDurationMs(decoded.durationMs);
        setViewStartMs(0);
        setLoading(false);
        rememberWaveform(memoryKey, {
          samples: decoded.samples,
          durationMs: decoded.durationMs,
          spectrum: null,
          touchedAt: Date.now(),
        });
      } catch (reason) {
        if (!signal.aborted) {
          setLoadError(reason instanceof Error ? reason.message : t('timing.waveform.loadError'));
          setLoading(false);
        }
      }
    };

    void load();
    return () => controller.abort();
  }, [projectId, memoryKey, reloadKey]);

  useEffect(() => {
    const samples = samplesRef.current;
    if (loading || !samples || peaks?.samples === samples) return;
    let cancelled = false;
    void buildWaveformPeaks(samples, () => cancelled || samplesRef.current !== samples).then((value) => {
      if (!value || cancelled || samplesRef.current !== samples) return;
      setPeaks(value);
      const entry = waveformMemory.get(memoryKey);
      // Do not resurrect an evicted project or replace concurrently computed spectrum.
      if (entry?.samples === samples) rememberWaveform(memoryKey, { ...entry, peaks: value });
    }).catch(() => { /* Optional peaks: exact raw PCM drawing remains the fallback. */ });
    return () => { cancelled = true; };
  }, [loading, memoryKey, reloadKey, durationMs, peaks]);

  useEffect(() => {
    if (loading || mode !== 'spectrum' || spectrum) return;
    const samples = samplesRef.current;
    if (!samples || !durationMs) return;

    const remembered = recalledWaveform(memoryKey);
    if (remembered?.samples === samples && remembered.spectrum) {
      if (import.meta.env.DEV) {
        (window as unknown as { __STHANG_TEST_HOOKS__?: { onSpectrumCacheHit?: (key: string) => void } }).__STHANG_TEST_HOOKS__?.onSpectrumCacheHit?.(memoryKey);
      }
      setSpectrum(remembered.spectrum);
      return;
    }

    if (import.meta.env.DEV) {
      (window as unknown as { __STHANG_TEST_HOOKS__?: { onScheduleSpectrum?: (key: string) => void } }).__STHANG_TEST_HOOKS__?.onScheduleSpectrum?.(memoryKey);
    }
    const delay = (import.meta.env.DEV && (window as unknown as { __STHANG_TEST_HOOKS__?: { spectrumDelayMs?: number } }).__STHANG_TEST_HOOKS__?.spectrumDelayMs) || 0;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled || samplesRef.current !== samples) return;
      if (import.meta.env.DEV) {
        (window as unknown as { __STHANG_TEST_HOOKS__?: { onComputeSpectrum?: (key: string) => void } }).__STHANG_TEST_HOOKS__?.onComputeSpectrum?.(memoryKey);
      }
      const computed = computeSpectrum(samples);
      if (cancelled) return;
      setSpectrum(computed);
      const existing = recalledWaveform(memoryKey);
      rememberWaveform(memoryKey, {
        samples,
        durationMs,
        peaks: existing?.samples === samples ? existing.peaks : null,
        spectrum: computed,
        touchedAt: Date.now(),
      });
      if (import.meta.env.DEV) {
        (window as unknown as { __STHANG_TEST_HOOKS__?: { onPublishSpectrum?: (key: string, spectrum: Spectrum) => void } }).__STHANG_TEST_HOOKS__?.onPublishSpectrum?.(memoryKey, computed);
      }
    }, delay);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mode, spectrum, memoryKey, durationMs, loading, reloadKey]);

  useEffect(() => {
    if (!follow || !durationMs) return;
    const left = viewStartMs + viewDurationMs * 0.14;
    const right = viewStartMs + viewDurationMs * 0.86;
    if (playheadMs < left || playheadMs > right) {
      setViewStartMs(clamp(playheadMs - viewDurationMs * 0.4, 0, Math.max(0, durationMs - viewDurationMs)));
    }
  }, [playheadMs, follow, durationMs, viewDurationMs, viewStartMs]);

  // A new caption owns the viewport even when the previous playhead was being followed.
  useEffect(() => {
    if (!selectedCaption || !durationMs) return;
    const identity = `${memoryKey}:${selectedCaption.id}`;
    if (focusIdentity.current === identity) return;
    focusIdentity.current = identity;
    focusCaption(selectedCaption);
  }, [memoryKey, selectedCaption?.id, durationMs]);

  const timeToX = (value: number) => (value - viewStartMs) / viewDurationMs * width;
  const xToTime = (value: number) => clamp(viewStartMs + value / width * viewDurationMs, 0, durationMs);

  const nearestSilence = (value: number) => {
    const samples = samplesRef.current;
    if (!samples || !durationMs) return value;
    const centerIndex = Math.round(value / durationMs * samples.length);
    const search = Math.max(1, Math.round(260 / durationMs * samples.length));
    const windowSize = Math.max(8, Math.round(24 / durationMs * samples.length));
    let best = centerIndex;
    let bestEnergy = Number.POSITIVE_INFINITY;
    let maximumEnergy = 0;
    for (let index = Math.max(windowSize, centerIndex - search); index < Math.min(samples.length - windowSize, centerIndex + search); index += Math.max(1, Math.floor(windowSize / 3))) {
      let energy = 0;
      for (let i = -windowSize; i <= windowSize; i += 1) energy += Math.abs(samples[index + i] || 0);
      energy /= windowSize * 2 + 1;
      maximumEnergy = Math.max(maximumEnergy, energy);
      if (energy < bestEnergy || (energy === bestEnergy && Math.abs(index - centerIndex) < Math.abs(best - centerIndex))) { bestEnergy = energy; best = index; }
    }
    // A flat tone or uniformly quiet recording is not evidence of a speech gap.
    return maximumEnergy > 0.003 && bestEnergy < maximumEnergy * 0.25 && bestEnergy < 0.015
      ? best / samples.length * durationMs : value;
  };

  const snapTime = (value: number, edge: TimingEditKind) => {
    const candidate = snap === 'word' ? nearestBoundary(tokens, value, edge) : snap === 'silence' ? nearestSilence(value) : value;
    return Math.abs(candidate - value) <= Math.min(160, viewDurationMs / Math.max(1, width) * 10) ? candidate : value;
  };

  useEffect(() => {
    const target = canvas.current;
    const samples = samplesRef.current;
    if (!target || !samples || !durationMs) return;
    const ratio = window.devicePixelRatio || 1;
    const height = 184;
    target.width = Math.round(width * ratio);
    target.height = Math.round(height * ratio);
    target.style.width = `${width}px`;
    target.style.height = `${height}px`;
    const ctx = target.getContext('2d');
    if (!ctx) return;
    ctx.scale(ratio, ratio);
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#090b0e';
    ctx.fillRect(0, 0, width, height);

    const secondsVisible = viewDurationMs / 1000;
    const gridSeconds = secondsVisible > 90 ? 15 : secondsVisible > 40 ? 10 : secondsVisible > 16 ? 5 : secondsVisible > 7 ? 2 : secondsVisible > 2 ? 1 : 0.25;
    const firstGrid = Math.ceil(viewStartMs / 1000 / gridSeconds) * gridSeconds * 1000;
    ctx.font = '11px ui-monospace, monospace';
    for (let value = firstGrid; value < viewEndMs; value += gridSeconds * 1000) {
      const x = timeToX(value);
      ctx.strokeStyle = '#20252c';
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, height); ctx.stroke();
      ctx.fillStyle = '#a6adb7';
      ctx.fillText(formatMs(value), x + 4, 14);
    }

    if (mode === 'spectrum' && spectrum) {
      const { values, columns, bands } = spectrum;
      for (let x = 0; x < width; x += 2) {
        const time = xToTime(x);
        const col = clamp(Math.floor(time / durationMs * columns), 0, columns - 1);
        for (let band = 0; band < bands; band += 1) {
          const energy = values[col * bands + band];
          if (energy < 0.055) continue;
          const y = 22 + (bands - 1 - band) / bands * 105;
          const alpha = Math.min(0.82, energy * 1.05);
          ctx.fillStyle = `rgba(139,158,174,${alpha})`;
          ctx.fillRect(x, y, 2, Math.ceil(106 / bands) + 1);
        }
      }
    } else {
      const startIndex = Math.floor(viewStartMs / durationMs * samples.length);
      const endIndex = Math.ceil(viewEndMs / durationMs * samples.length);
      const samplesPerPixel = Math.max(1, (endIndex - startIndex) / width);
      const middle = 80;
      // Separate the audio envelope from the lime cursor at full amplitude.
      ctx.strokeStyle = '#71808b';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = 0; x < width; x += 1) {
        const from = Math.floor(startIndex + x * samplesPerPixel);
        const to = Math.min(samples.length, Math.ceil(from + samplesPerPixel));
        const { min, max } = waveformExtrema(samples, peaks, from, to);
        ctx.moveTo(x + 0.5, middle + min * 54);
        ctx.lineTo(x + 0.5, middle + max * 54);
      }
      ctx.stroke();
      ctx.strokeStyle = '#39434d';
      ctx.beginPath(); ctx.moveTo(0, middle + 0.5); ctx.lineTo(width, middle + 0.5); ctx.stroke();
    }

    for (const caption of drawnCaptions) {
      if (caption.endMs < viewStartMs || caption.startMs > viewEndMs) continue;
      const x1 = timeToX(caption.startMs);
      const x2 = timeToX(caption.endMs);
      const isSelected = selected.has(caption.id);
      const editable = isSelected && editMode === 'caption' && !caption.timingLocked && !repeatedIds.has(caption.id);
      ctx.fillStyle = isSelected ? 'rgba(137,167,202,.25)' : caption.approved ? 'rgba(87,190,132,.08)' : 'rgba(126,138,154,.055)';
      ctx.fillRect(x1, 142, Math.max(2, x2 - x1), 32);
      ctx.strokeStyle = caption.timingLocked ? '#e7b95d' : editable ? '#d7ff4f' : isSelected ? '#aeb6c0' : '#48505b';
      ctx.lineWidth = isSelected ? 2 : 1;
      ctx.strokeRect(x1 + 0.5, 142.5, Math.max(1, x2 - x1 - 1), 31);
      if (editable) {
        const limits = preparedTiming.limits.get(caption.id);
        for (const x of [x1, x2]) {
          if (sharedBoundary && !canShare(x === x1 ? limits?.previous : limits?.next)) continue;
          ctx.fillStyle = '#d7ff4f';
          ctx.fillRect(x - 4, 139, 8, 38);
          ctx.strokeStyle = 'rgba(215,255,79,.55)';
          ctx.beginPath(); ctx.moveTo(x, 22); ctx.lineTo(x, 138); ctx.stroke();
        }
      }
      if (x2 - x1 > 35) {
        ctx.save();
        ctx.beginPath(); ctx.rect(Math.max(0, x1 + 8), 144, Math.max(0, Math.min(width, x2 - 8) - Math.max(0, x1 + 8)), 28); ctx.clip();
        ctx.fillStyle = isSelected ? '#f0f2f5' : '#adb5c0';
        ctx.font = '12px "Noto Sans Khmer", sans-serif';
        ctx.fillText(caption.text, Math.max(0, x1 + 8), 163);
        ctx.restore();
      }
    }

    const showWords = viewDurationMs <= 28_000;
    for (const token of showReferenceWords && editMode === 'caption' ? tokens : []) {
      if (token.endMs < viewStartMs || token.startMs > viewEndMs) continue;
      const x = timeToX(token.startMs);
      ctx.strokeStyle = token.timingSource === 'interpolated' ? '#d56565' : '#697748';
      ctx.beginPath(); ctx.moveTo(x, 112); ctx.lineTo(x, 124); ctx.stroke();
      if (showWords) {
        ctx.font = '11px "Noto Sans Khmer", "Plus Jakarta Sans", sans-serif';
        ctx.save();
        ctx.beginPath(); ctx.rect(x + 2, 96, Math.max(0, timeToX(token.endMs) - x - 4), 20); ctx.clip();
        ctx.fillStyle = 'rgba(8,13,19,.88)';
        ctx.fillRect(x + 2, 96, ctx.measureText(token.text).width + 5, 20);
        ctx.fillStyle = token.timingSource === 'interpolated' ? '#ffc2c2' : '#dce8c9';
        ctx.fillText(token.text, x + 2, 110);
        ctx.restore();
      }
    }

    if (editMode === 'words' && currentCaption) {
      for (const word of editableWords) {
        if (word.startMs === null || word.endMs === null || word.endMs < viewStartMs || word.startMs > viewEndMs) continue;
        const x1 = timeToX(word.startMs);
        const x2 = timeToX(word.endMs);
        const activeWord = word.id === selectedWord?.id;
        const tentative = word.needsReview || word.source === 'estimated';
        ctx.fillStyle = tentative ? 'rgba(112,76,25,.92)' : activeWord ? '#363f4a' : '#151e29';
        ctx.fillRect(x1, 100, Math.max(2, x2 - x1), 33);
        ctx.strokeStyle = tentative ? '#f0c179' : activeWord ? '#d7ff4f' : '#8d9aa9';
        ctx.lineWidth = activeWord ? 2 : 1;
        ctx.strokeRect(x1 + .5, 100.5, Math.max(1, x2 - x1 - 1), 32);
        if (activeWord && !currentCaption.timingLocked && !ambiguous && !validCandidate) for (const x of [x1, x2]) {
          ctx.fillStyle = '#d7ff4f'; ctx.fillRect(x - 4, 98, 8, 36);
        }
        ctx.save();
        ctx.beginPath(); ctx.rect(Math.max(0, x1 + 7), 102, Math.max(0, Math.min(width, x2 - 6) - Math.max(0, x1 + 7)), 28); ctx.clip();
        ctx.font = '12px "Noto Sans Khmer", sans-serif';
        ctx.fillStyle = '#f5f7ea';
        ctx.fillText(currentCaption.text.slice(word.startOffset, word.endOffset), Math.max(0, x1 + 7), 122);
        ctx.restore();
      }
    }

  }, [timingDock, width, durationMs, loading, memoryKey, mode, spectrum, peaks, viewStartMs, viewDurationMs, viewEndMs, drawnCaptions, tokens, selected, currentCaption, editMode, showReferenceWords, selectedWord?.id, validCandidate, sharedBoundary, preparedTiming, ambiguous]);

  // The moving cursor has its own transparent layer; it never invalidates the
  // expensive waveform/spectrum, word anchors, or caption background drawing.
  useEffect(() => {
    const target = playheadCanvas.current;
    if (!target) return;
    const ratio = window.devicePixelRatio || 1;
    const height = 184;
    target.width = Math.round(width * ratio);
    target.height = Math.round(height * ratio);
    target.style.width = `${width}px`;
    target.style.height = `${height}px`;
    const ctx = target.getContext('2d');
    if (!ctx) return;
    ctx.scale(ratio, ratio);
    ctx.clearRect(0, 0, width, height);
    if (!durationMs || loading) return;
    const playheadX = timeToX(playheadMs);
    if (playheadX >= 0 && playheadX <= width) {
      ctx.strokeStyle = '#d7ff4f';
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(playheadX, 0); ctx.lineTo(playheadX, height); ctx.stroke();
      ctx.fillStyle = '#d7ff4f';
      ctx.beginPath(); ctx.moveTo(playheadX - 5, 0); ctx.lineTo(playheadX + 5, 0); ctx.lineTo(playheadX, 7); ctx.closePath(); ctx.fill();
    }
    if (hover?.kind === 'edge' && hover.timeMs !== undefined) {
      const x = timeToX(hover.timeMs);
      if (x >= -13 && x <= width + 13) {
        const top = hover.lane === 'word' ? 96 : 136;
        const bottom = hover.lane === 'word' ? 136 : 180;
        ctx.fillStyle = 'rgba(215,255,79,.13)';
        ctx.fillRect(x - 12, top, 24, bottom - top);
        ctx.strokeStyle = '#edffb0';
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, bottom); ctx.stroke();
      }
    }
  }, [timingDock, width, durationMs, loading, viewStartMs, viewDurationMs, playheadMs, hover]);

  const pointerTime = (surface: HTMLCanvasElement, clientX: number) => {
    const rect = surface.getBoundingClientRect();
    return xToTime(clamp(clientX - rect.left, 0, rect.width) / rect.width * width);
  };

  const hitCaptionEdges = (value: number, pointerType: string) => hitTestWaveformEdges(captionEdges, value, viewDurationMs / width, pointerType);
  const hitWordEdges = (value: number, pointerType: string) => hitTestWaveformEdges(wordEdges, value, viewDurationMs / width, pointerType);
  const showHover = (next: WaveformHover | null) => setHover((previous) =>
    previous?.kind === next?.kind && previous?.lane === next?.lane && previous?.ownerId === next?.ownerId
      && previous?.edge === next?.edge && previous?.timeMs === next?.timeMs ? previous : next);
  const updateHover = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (event.pointerType === 'touch' || !durationMs || loading || loadError) { showHover(null); return; }
    const time = pointerTime(event.currentTarget, event.clientX);
    const y = event.clientY - event.currentTarget.getBoundingClientRect().top;
    let next: WaveformHover | null = null;
    if (editMode === 'words' && y >= 96 && y < 136 && selectedCaption) {
      const hit = hitWordEdges(time, event.pointerType);
      if (!selectedCaption.timingLocked && !ambiguous && !validCandidate) {
        if (hit.target) next = { kind: 'edge', lane: 'word', ownerId: hit.target.ownerId, edge: hit.target.edge, timeMs: hit.target.timeMs };
        else if (!hit.ambiguous) {
          const body = editableWords.find((word) => word.startMs !== null && word.endMs !== null && time >= word.startMs && time < word.endMs);
          if (body) next = { kind: 'move', lane: 'word', ownerId: body.id };
        }
      }
    } else if (editMode === 'caption' && y >= 136 && y <= 180) {
      const hit = hitCaptionEdges(time, event.pointerType);
      if (hit.target) next = { kind: 'edge', lane: 'caption', ownerId: hit.target.ownerId, edge: hit.target.edge, timeMs: hit.target.timeMs };
      else if (!hit.ambiguous) {
        const body = captions.find((caption) => selected.has(caption.id) && !caption.timingLocked && !repeatedIds.has(caption.id) && time >= caption.startMs && time < caption.endMs)
          || captions.find((caption) => !caption.timingLocked && !repeatedIds.has(caption.id) && time >= caption.startMs && time < caption.endMs);
        if (body) next = { kind: 'move', lane: 'caption', ownerId: body.id };
      }
    }
    showHover(next);
  };

  const commit = (transaction: CaptionTimingTransaction, record = true) => {
    const { before, after, guards, limited, limitedMessage, gestureBasis } = transaction;
    if (limited) onNotice(limitedMessage ? t(limitedMessage.key, limitedMessage.params) : limited);
    if (!after.length || after.every((caption, index) => sameTimingRevision(caption, before[index]))) return false;
    if (gestureBasis && !captionTimingBasisMatches(captions, gestureBasis.captions, before)
      || !timingTransactionMatches(captions, transaction) || !onTimingChange(before, after, guards, gestureBasis)) {
      onNotice(t('timing.waveform.editChanged'));
      return false;
    }
    onStopPreview();
    if (record) {
      history.current.undo = [...history.current.undo.slice(-49), { before, after, guards }];
      history.current.redo = [];
    }
    setHistoryRevision((value) => value + 1);
    return true;
  };
  const edit = (kind: TimingEditKind, value: number) => {
    return selectedCaption ? commit(planCaptionTimingEdit(captions, selectedCaption.id, kind, value, editLimitMs, { allowOverlap, sharedBoundary }, preparedTiming)) : false;
  };
  const restore = (direction: 'undo' | 'redo') => {
    const stack = history.current[direction];
    const entry = stack.at(-1);
    if (!entry) return;
    const focused = document.activeElement;
    if (focused instanceof HTMLButtonElement && focused.closest('.timing-history')) pairedAction.current = focused;
    const before = direction === 'undo' ? entry.after : entry.before;
    const after = direction === 'undo' ? entry.before : entry.after;
    if (commit({ before, after, guards: entry.guards }, false)) {
      stack.pop();
      history.current[direction === 'undo' ? 'redo' : 'undo'].push(entry);
      const target = after.find((caption) => caption.id === selectedCaption?.id) || after[0];
      onSelect(target.id);
      focusCaption(target);
    } else {
      history.current = { undo: [], redo: [] };
      setHistoryRevision((value) => value + 1);
    }
  };
  const previewForPointer = (gesture: DragState, clientX: number, bypassSnap: boolean) => {
    if (!canvas.current || Math.abs(clientX - gesture.originX) < 2) return { before: [], after: [] } as CaptionTimingTransaction;
    const delta = pointerTime(canvas.current, clientX) - gesture.originMs;
    if (gesture.wordId) {
      const word = gesture.before.wordTiming?.words.find((item) => item.id === gesture.wordId);
      if (word?.startMs == null || word.endMs == null) return { before: [], after: [] };
      const value = gesture.edge === 'move' ? delta : (gesture.edge === 'start' ? word.startMs : word.endMs) + delta;
      const after = changeWordTiming(gesture.before, gesture.wordId, gesture.edge, value);
      return after === gesture.before ? { before: [], after: [] } : { before: [gesture.before], after: [after], gestureBasis: gesture.prepared };
    }
    const target = gesture.edge === 'move' ? gesture.before.startMs + delta
      : gesture.before[gesture.edge === 'start' ? 'startMs' : 'endMs'] + delta;
    const snapped = bypassSnap ? target : snapTime(target, gesture.edge);
    return { ...planCaptionTimingEdit(gesture.basis, gesture.before.id, gesture.edge, gesture.edge === 'move' ? snapped - gesture.before.startMs : snapped, gesture.prepared.durationMs, gesture.options, gesture.prepared), gestureBasis: gesture.prepared };
  };
  const cancelDrag = () => { dragRef.current = null; setDrag(null); setDragPreview(null); setHover(null); };
  const updateDrag = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const gesture = dragRef.current;
    if (gesture?.pointerId !== event.pointerId) return;
    lastDragX.current = event.clientX;
    setDragPreview(previewForPointer(gesture, event.clientX, event.shiftKey).after);
  };
  // Reaching the end of the caption list or undo history can disable the
  // focused button. Keep focus in its pair if it would drop to the page.
  useLayoutEffect(() => {
    const button = pairedAction.current;
    pairedAction.current = null;
    if (button?.disabled && button.isConnected && (document.activeElement === button || document.activeElement === document.body)) {
      button.parentElement?.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true });
    }
  });
  const navigateCaption = (delta: number, button: HTMLButtonElement) => {
    const next = captions[clamp(captionIndex + delta, 0, captions.length - 1)];
    if (!next) return;
    pairedAction.current = document.activeElement === button ? button : null;
    onStopPreview(); onSelect(next.id); onSeek(next.startMs); focusCaption(next);
  };
  const audition = (part: 'caption' | 'start' | 'end') => {
    if (currentCaption && editLimitMs) onPreview({ ...timingPreviewWindow(currentCaption, part, editLimitMs), loop });
  };
  const lastUndo = history.current.undo.at(-1);
  const lastRedo = history.current.redo.at(-1);
  const canUndo = Boolean(lastUndo && timingTransactionMatches(captions, { before: lastUndo.after, after: lastUndo.before, guards: lastUndo.guards }));
  const canRedo = Boolean(lastRedo && timingTransactionMatches(captions, lastRedo));

  const setZoomValue = (value: number) => {
    const next = clamp(value, 1, maxZoom);
    const anchor = playheadMs >= viewStartMs && playheadMs <= viewEndMs ? playheadMs : viewStartMs + viewDurationMs / 2;
    const fraction = (anchor - viewStartMs) / viewDurationMs;
    const nextDuration = durationMs / next;
    setZoom(next);
    setFollow(false);
    setViewStartMs(clamp(anchor - nextDuration * fraction, 0, Math.max(0, durationMs - nextDuration)));
    // Caption-focused zoom can exceed the legacy whole-video preference range.
    if (next <= 24) onPreferenceChange({ waveformZoom: next });
  };

  const handleTimingKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.getModifierState('AltGraph') || document.querySelector('[aria-modal="true"]')) return;
      const commandModifier = event.ctrlKey || event.metaKey || event.altKey;
      if (!commandModifier && !event.shiftKey && event.key === 'Escape' && dragRef.current) { event.preventDefault(); event.stopPropagation(); cancelDrag(); return; }
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.matches('[data-media-preview-focus]') || target?.closest('video, audio, input, textarea, select, [contenteditable="true"], [role="dialog"], [aria-haspopup="dialog"], [data-editor-layout-control], [role="menu"], [aria-haspopup="menu"]')) return;
      if (dragRef.current) return;
      if (event.ctrlKey !== event.metaKey && !event.altKey && event.key.toLowerCase() === 'z') {
        event.preventDefault(); if (event.shiftKey ? canRedo : canUndo) restore(event.shiftKey ? 'redo' : 'undo');
      } else if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
        event.preventDefault();
        const delta = (event.key === 'ArrowLeft' ? -1 : 1) * stepMs;
        if (editMode === 'words') {
          if (selectedCaption && selectedWord && !validCandidate) {
            const after = changeWordTiming(selectedCaption, selectedWord.id, 'move', delta);
            if (after !== selectedCaption) commit({ before: [selectedCaption], after: [after] });
          }
        } else edit('move', delta);
      } else if (!commandModifier && !event.shiftKey && event.key.toLowerCase() === 'r') {
        event.preventDefault(); audition('caption');
      }
  };
  useEffect(() => {
    // While this workspace is open, its shortcuts share the same bounded edit and undo path.
    window.addEventListener('keydown', handleTimingKey, true);
    const refreshSnap = (event: KeyboardEvent) => {
      const gesture = dragRef.current;
      if (event.key === 'Shift' && !event.repeat && gesture && !gesture.wordId && gesture.edge !== 'move') {
        setDragPreview(previewForPointer(gesture, lastDragX.current, event.shiftKey).after);
      }
    };
    if (drag) {
      window.addEventListener('keydown', refreshSnap, true);
      window.addEventListener('keyup', refreshSnap, true);
    }
    return () => {
      window.removeEventListener('keydown', handleTimingKey, true);
      window.removeEventListener('keydown', refreshSnap, true);
      window.removeEventListener('keyup', refreshSnap, true);
    };
  });

  const showOverview = !loading && !loadError && durationMs > 0;
  let trimReadout = null;
  if (import.meta.env.DEV && drag && !drag.wordId && drag.edge !== 'move') {
    const field = drag.edge === 'start' ? 'startMs' : 'endMs';
    const preview = dragPreview?.find((caption) => caption.id === drag.captionId) ?? drag.before;
    const time = preview[field];
    const delta = time - drag.before[field];
    const position = clamp((time - viewStartMs) / viewDurationMs, 0, 1) * 100;
    trimReadout = <div className="timing-trim-readout" aria-hidden="true"
      style={{ left: `${position}%`, transform: `translateX(-${position}%)` }}>
      {t('timing.waveform.trimReadout', {
        edgeLabel: t(drag.edge === 'start' ? 'timing.start' : 'timing.end'),
        edgeTime: formatTimestamp(time),
        signedDeltaMs: delta < 0 ? `−${Math.abs(delta)}` : delta > 0 ? `+${delta}` : '0',
      })}
    </div>;
  }
  const nudgeStep = <label>{t('timing.waveform.step')}
    <select aria-label={t(editMode === 'words' ? 'timing.waveform.wordNudgeStep' : 'timing.waveform.captionNudgeStep')}
      value={stepMs} onChange={(event) => setStepMs(Number(event.target.value))}>
      {[10, 50, 100].map((value) => <option key={value} value={value}>{value} ms</option>)}
    </select>
  </label>;
  const waveform = <div className="timing-waveform-surface">
    <div className="timing-waveform-toolbar">
      <div className="timing-mode-switch" role="group" aria-label={t('timing.waveform.mode')}>
        <button ref={captionEdgesButton} aria-pressed={editMode === 'caption'} className={editMode === 'caption' ? 'selected' : ''} onClick={() => { cancelDrag(); onStopPreview(); onEditModeChange('caption'); }}>{t('timing.waveform.captionEdges')}</button>
        <button aria-pressed={editMode === 'words'} className={editMode === 'words' ? 'selected' : ''} onClick={() => { cancelDrag(); onStopPreview(); onEditModeChange('words'); }}>{t('timing.waveform.wordTiming')}</button>
        {editMode === 'words' && wordAttention !== 'not-applicable' && <span className="timing-hint">
          {wordAttention === 'ok' ? t('timing.waveform.ready') : markedWordTiming ? t('timing.normalWordColor') : t('timing.waveform.needsReview')}
        </span>}
      </div>
      <div className="timing-view-controls">
        <span className="timing-view-span">{t('timing.waveform.visibleSpan', { seconds: (viewDurationMs / 1000).toFixed(1) })}</span>
        <div className="timing-view-actions" role="group" aria-label={t('timing.waveform.view')}>
          <button aria-label={t('timing.waveform.focusCaption')} data-tooltip={t('timing.waveform.focusCaption')} onClick={() => focusCaption()} disabled={!currentCaption || !durationMs}><Focus size={17}/></button>
          <button aria-label={t('timing.waveform.fullClip')} data-tooltip={t('timing.waveform.fullClip')} onClick={() => setZoomValue(1)} disabled={!durationMs}><Expand size={17}/></button>
          <button aria-label={t('timing.waveform.zoomOut')} data-tooltip={t('timing.waveform.zoomOut')} onClick={() => setZoomValue(zoom / 1.5)} disabled={zoom <= 1 || !durationMs}><ZoomOut size={17}/></button>
          <button aria-label={t('timing.waveform.zoomIn')} data-tooltip={t('timing.waveform.zoomIn')} onClick={() => setZoomValue(zoom * 1.5)} disabled={zoom >= maxZoom || !durationMs}><ZoomIn size={17}/></button>
        </div>
      </div>
    </div>
    <div ref={canvasHost} className={`waveform-canvas-wrap ${drag ? 'dragging' : ''}`}>
      {loading && <div className="waveform-loading">{t('timing.waveform.preparing')}</div>}
      {loadError && <div className="waveform-loading error waveform-recovery">
        <strong>{t('timing.waveform.audioPreviewError')}</strong>
        <span>{t('timing.waveform.rebuildHelp')}</span>
        <button type="button" onClick={() => setReloadKey((value) => value + 1)}>
          <RefreshCw size={14}/>{t('timing.waveform.rebuild')}</button>
        <small>{t('timing.waveform.systemCheckHelp')}</small>
      </div>}
      <canvas
        ref={canvas}
        className={`waveform-data-canvas${hover?.kind === 'edge' ? ' hover-edge' : hover?.kind === 'move' ? ' hover-move' : ''}`}
        role="slider" tabIndex={durationMs && !loadError ? 0 : -1}
        aria-label={t('timing.waveform.playhead')} aria-describedby={waveformHintId}
        aria-disabled={!durationMs || Boolean(loadError) || undefined} aria-valuemin={0} aria-valuemax={editLimitMs}
        aria-valuenow={clamp(Math.round(playheadMs), 0, editLimitMs)} aria-valuetext={formatTimestamp(clamp(playheadMs, 0, editLimitMs))}
        onKeyDown={(event) => {
          if (!durationMs || loadError || dragRef.current || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          let next = playheadMs;
          switch (event.key) {
            case 'ArrowLeft': case 'ArrowDown': next -= stepMs; break;
            case 'ArrowRight': case 'ArrowUp': next += stepMs; break;
            case 'Home': next = 0; break;
            case 'End': next = editLimitMs; break;
            default: return;
          }
          event.preventDefault();
          const position = clamp(Math.round(next), 0, editLimitMs);
          setFollow(false);
          if (position < viewStartMs || position > viewEndMs) setViewStartMs(clamp(position - viewDurationMs / 2, 0, maxViewStartMs));
          onSeek(position);
        }}
        onPointerDown={(event: React.PointerEvent<HTMLCanvasElement>) => {
          if (!durationMs || loading || loadError || event.button !== 0) return;
          event.currentTarget.focus({ preventScroll: true });
          showHover(null);
          const value = pointerTime(event.currentTarget, event.clientX);
          const y = event.clientY - event.currentTarget.getBoundingClientRect().top;
          if (editMode === 'words' && y >= 96 && y < 136 && selectedCaption) {
            const hit = hitWordEdges(value, event.pointerType);
            const possible = editableWords.filter((word) => word.startMs !== null && word.endMs !== null);
            const wordEdge = hit.target;
            const word = hit.ambiguous ? undefined : wordEdge ? possible.find((item) => item.id === wordEdge.ownerId)
              : possible.find((item) => value >= item.startMs! && value < item.endMs!);
            setFollow(false); onStopPreview();
            if (word) {
              setSelectedWordId(word.id);
              if (!selectedCaption.timingLocked && !ambiguous && !validCandidate) {
                event.currentTarget.setPointerCapture(event.pointerId);
                const gesture: DragState = { captionId: selectedCaption.id, edge: wordEdge?.edge || 'move', wordId: word.id, before: selectedCaption, basis: captions, prepared: preparedTiming, options: {}, originMs: value, originX: event.clientX, pointerId: event.pointerId };
                dragRef.current = gesture; setDrag(gesture); setDragPreview([selectedCaption]);
              }
            } else onSeek(value);
            return;
          }
          const inCaptionLane = y >= 136 && y <= 180;
          const hit = inCaptionLane ? hitCaptionEdges(value, event.pointerType) : null;
          const boundary = hit?.target ? { caption: captions.find((item) => item.id === hit.target?.ownerId), edge: hit.target.edge } : null;
          const bodyCaption = inCaptionLane && !hit?.ambiguous ? (captions.find((item) => selected.has(item.id) && value >= item.startMs && value < item.endMs)
            || captions.find((item) => value >= item.startMs && value < item.endMs)) : undefined;
          const target = boundary?.caption || bodyCaption;
          setFollow(false);
          onStopPreview();
          if (target && !target.timingLocked && !repeatedIds.has(target.id) && editMode === 'caption') {
            event.currentTarget.setPointerCapture(event.pointerId);
            lastDragX.current = event.clientX;
            focusIdentity.current = `${memoryKey}:${target.id}`;
            const gesture: DragState = { captionId: target.id, edge: boundary?.edge || 'move', before: target, basis: captions, prepared: preparedTiming, options: { allowOverlap, sharedBoundary }, originMs: value, originX: event.clientX, pointerId: event.pointerId };
            dragRef.current = gesture;
            setDrag(gesture);
            setDragPreview([target]);
            onSelect(target.id);
          } else {
            if (target) onSelect(target.id);
            onSeek(value);
          }
        }}
        onPointerMove={(event) => { if (dragRef.current) updateDrag(event); else updateHover(event); }}
        onPointerLeave={() => { if (!dragRef.current) showHover(null); }}
        onPointerUp={(event: React.PointerEvent<HTMLCanvasElement>) => {
          const gesture = dragRef.current;
          if (gesture?.pointerId === event.pointerId) commit(previewForPointer(gesture, event.clientX, event.shiftKey));
          cancelDrag();
          if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onPointerCancel={cancelDrag}
        onLostPointerCapture={cancelDrag}
      />
      <canvas ref={playheadCanvas} aria-hidden="true" style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}/>
      {trimReadout}
    </div>
    <div className={showOverview ? 'waveform-navigation timing-overview' : 'waveform-navigation'}>
      {showOverview && <div className="overview-heading">
        <strong>{t('timing.waveform.overview')}</strong>
        <span>{t('timing.waveform.viewRange', { start: formatMs(viewStartMs), end: formatMs(viewEndMs) })}</span>
      </div>}
      <span>{formatMs(showOverview ? 0 : viewStartMs)}</span>
      <div className="timing-pan-track" style={showOverview ? { '--window-size': `${100 / zoom}%` } as CSSProperties : undefined}>
        {showOverview && <OverviewTrace peaks={peaks}/>}
        <input
          type="range"
          aria-label={t('timing.waveform.scroll')}
          aria-valuetext={t('timing.waveform.viewRange', { start: formatTimestamp(viewStartMs), end: formatTimestamp(viewEndMs) })}
          min="0"
          max={maxViewStartMs}
          disabled={!maxViewStartMs}
          step="50"
          value={Math.min(viewStartMs, maxViewStartMs)}
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            const direction = ['ArrowLeft', 'ArrowDown'].includes(event.key) ? -1 : ['ArrowRight', 'ArrowUp'].includes(event.key) ? 1 : 0;
            if (!direction) return;
            event.preventDefault();
            setFollow(false);
            setViewStartMs(clamp(viewStartMs + direction * Math.max(50, Math.round(viewDurationMs / 10)), 0, maxViewStartMs));
          }}
          onChange={(event: React.ChangeEvent<HTMLInputElement>) => { setFollow(false); setViewStartMs(Number(event.target.value)); }}
        />
      </div>
      <span>{formatMs(showOverview ? durationMs : viewEndMs)}</span>
    </div>
    <p className="timing-hint" id={waveformHintId}>{editMode === 'words' ? t('timing.waveform.wordHelp') : t('timing.waveform.captionHelp')}</p>
  </div>;

  return <section className="waveform-card fine-timing" ref={host} aria-label={t('timing.waveform.title')}>
    <div className="timing-header">
      <div className="timing-navigation">
        <div className="timing-caption-nav">
          <strong>{selectedCaption ? t('timing.waveform.captionNumber', { number: captionIndex + 1, total: captions.length }) : t('timing.waveform.selectCaption')}</strong>
          <div className="timing-caption-actions" role="group" aria-label={t('timing.waveform.navigation')}>
            <button aria-label={t('timing.waveform.previousCaption')} disabled={captionIndex <= 0} onClick={event => navigateCaption(-1, event.currentTarget)}><ChevronLeft size={16}/><span>{t('timing.waveform.previous')}</span></button>
            <button aria-label={t('timing.waveform.nextCaption')} disabled={captionIndex < 0 || captionIndex >= captions.length - 1} onClick={event => navigateCaption(1, event.currentTarget)}><span>{t('timing.waveform.next')}</span><ChevronRight size={16}/></button>
          </div>
        </div>
        <div className="timing-transport">
          <button className="timing-primary" disabled={!currentCaption || !editLimitMs || Boolean(drag)} onClick={() => audition('caption')} data-tooltip={t('timing.waveform.replayTooltip')} data-tooltip-shortcut="R"><Play size={15}/>{t('timing.waveform.replay')}</button>
          <button onClick={onStopPreview} data-tooltip={t('timing.waveform.stopTooltip')}><Square size={14}/>{t('timing.waveform.stop')}</button>
          <label className="timing-loop"><input type="checkbox" checked={loop} onChange={(event) => { setLoop(event.target.checked); onStopPreview(); }}/>{t('timing.waveform.loop')}</label>
        </div>
      </div>
      <div className="timing-history">
        <button disabled={!canUndo || Boolean(drag)} onClick={() => restore('undo')} data-tooltip={t('timing.waveform.undoTooltip')} data-tooltip-shortcut="Ctrl Z"><Undo2 size={15}/>{t('timing.waveform.undo')}</button>
        <button disabled={!canRedo || Boolean(drag)} onClick={() => restore('redo')} data-tooltip={t('timing.waveform.redoTooltip')} data-tooltip-shortcut="Ctrl Shift Z"><Redo2 size={15}/>{t('timing.waveform.redo')}</button>
      </div>
    </div>
    <div className="timing-selection">
      <p className="timing-caption-text">{currentCaption?.text || t('timing.waveform.chooseCaption')}</p>
      {selectedIds.length > 1 && <p className="timing-hint">{t('timing.waveform.multipleSelected')}</p>}
    </div>
    {timingDock ? createPortal(waveform, timingDock) : waveform}
    {currentCaption && editMode === 'caption' && <>
      {editReason && <p id={unavailableId} className="timing-lock-status">{editReason}</p>}
      <div className="timing-edge-grid">
        {(['start', 'end'] as const).map((edge) => <div className="timing-edge" key={edge}>
          <div className="timing-edge-value"><span>{edge === 'start' ? t('timing.start') : t('timing.end')}</span>
            <TimestampInput key={currentCaption.id} label={t(`timing.waveform.edge.${edge}.field`)} valueMs={currentCaption[edge === 'start' ? 'startMs' : 'endMs']}
              minMs={edgeBounds(edge).min} maxMs={edgeBounds(edge).max}
              describedBy={editReason ? unavailableId : edgeReason(edge) ? `${unavailableId}-${edge}` : undefined} disabled={editingDisabled || Boolean(drag) || edgeBounds(edge).blocked} onFocus={onStopPreview} onCommit={(value) => edit(edge, value)}/>
          </div>
          <div className="timing-edge-actions">
            <button aria-describedby={editReason ? unavailableId : edgeReason(edge) ? `${unavailableId}-${edge}` : undefined} disabled={editingDisabled || Boolean(drag) || edgeBounds(edge).blocked || currentCaption[edge === 'start' ? 'startMs' : 'endMs'] <= edgeBounds(edge).min} onClick={() => edit(edge, currentCaption[edge === 'start' ? 'startMs' : 'endMs'] - stepMs)} aria-label={t(`timing.waveform.edge.${edge}.earlier`, { step: stepMs })}>−{stepMs} ms</button>
            <button aria-describedby={editReason ? unavailableId : edgeReason(edge) ? `${unavailableId}-${edge}` : undefined} disabled={editingDisabled || Boolean(drag) || edgeBounds(edge).blocked || currentCaption[edge === 'start' ? 'startMs' : 'endMs'] >= edgeBounds(edge).max} onClick={() => edit(edge, currentCaption[edge === 'start' ? 'startMs' : 'endMs'] + stepMs)} aria-label={t(`timing.waveform.edge.${edge}.later`, { step: stepMs })}>+{stepMs} ms</button>
            <button disabled={editingDisabled || Boolean(drag) || edgeBounds(edge).blocked || playheadMs < edgeBounds(edge).min || playheadMs > edgeBounds(edge).max} onClick={() => edit(edge, playheadMs)} aria-label={t(`timing.waveform.edge.${edge}.setPlayhead`)} aria-describedby={editReason ? unavailableId : edgeReason(edge) ? `${unavailableId}-${edge}` : undefined} data-tooltip={editReason || edgeReason(edge) || (playheadMs < edgeBounds(edge).min || playheadMs > edgeBounds(edge).max ? t('timing.waveform.playheadOutsideRange') : t(`timing.waveform.edge.${edge}.setPlayheadTip`))}>{t('timing.setPlayhead')}</button>
            <button disabled={!editLimitMs || Boolean(drag)} onClick={() => audition(edge)}>{t(`timing.waveform.edge.${edge}.hear`)}</button>
          </div>
          {edgeReason(edge) && <p id={`${unavailableId}-${edge}`} className="timing-unavailable-reason">{edgeReason(edge)}</p>}
        </div>)}
      </div>
      <p className="timing-hint">{sharedBoundary ? t('timing.waveform.sharedBoundaryHelp') : allowOverlap ? t('timing.waveform.overlapHelp') : t('timing.waveform.neighborHelp')}</p>
      <div className="timing-move-controls">
        {nudgeStep}
        <button disabled={editingDisabled || Boolean(drag) || currentCaption.startMs <= (allowOverlap ? 0 : neighbourLimits.lower)} onClick={() => edit('move', -stepMs)} aria-describedby={editReason ? unavailableId : undefined} data-tooltip={editReason || t('timing.waveform.moveEarlierTooltip')} data-tooltip-shortcut={editingDisabled ? undefined : 'Alt ←'}>{t('timing.waveform.moveEarlier')}</button>
        <button disabled={editingDisabled || Boolean(drag) || currentCaption.endMs >= (allowOverlap ? editLimitMs : neighbourLimits.upper)} onClick={() => edit('move', stepMs)} aria-describedby={editReason ? unavailableId : undefined} data-tooltip={editReason || t('timing.waveform.moveLaterTooltip')} data-tooltip-shortcut={editingDisabled ? undefined : 'Alt →'}>{t('timing.waveform.moveLater')}</button>
        <span className="timing-duration">{t('timing.waveform.duration', { seconds: ((currentCaption.endMs - currentCaption.startMs) / 1000).toFixed(3) })}</span>
      </div>
      {captions.some((caption) => caption.id !== currentCaption.id && caption.startMs < currentCaption.endMs && caption.endMs > currentCaption.startMs)
        && <p className="timing-lock-status">{t('timing.waveform.overlapping')}</p>}
    </>}
    {ambiguous && editMode === 'words' && <p className="timing-lock-status">{t('editor.captions.ambiguousWordTiming')}</p>}
    {selectedCaption && !ambiguous && editMode === 'words' && <WordTimingPanel key={selectedCaption.id} caption={selectedCaption} selectedWordId={selectedWordId}
      playheadMs={playheadMs} stepMs={stepMs} nudgeStep={nudgeStep} disabled={Boolean(drag)} syncDisabled={syncDisabled} loop={loop}
      onSelectWord={setSelectedWordId} onChange={(before, after) => commit({ before: [before], after: [after] })} onSync={onSyncWords} onNextWordTimingIssue={onNextWordTimingIssue}
      captionContext={captions} onApplyEdgeRepair={commit}
      onCandidatePreview={(basis, preview, repair) => {
        const change = preview ? repair ?? { before: [basis], after: [preview] } : null;
        setWordCandidate(change ? { ownerId: basis.id, preview: change } : null);
        onWordPreview(basis.id, change);
      }}
      onPreview={onPreview} onStopPreview={onStopPreview} onOpenAppearance={onOpenAppearance} onEditText={onEditCaptionText} onWordControlReady={onTimingControlReady}/>}
    {editMode === 'words' && !selectedCaption && <div className="timing-move-controls">{nudgeStep}</div>}
    <details className="timing-options" onToggle={(event) => {
      const section = event.currentTarget;
      const inspector = section.closest('.inspector-content');
      if (section.open && inspector && inspector.scrollHeight > inspector.clientHeight && section.contains(document.activeElement)) {
        section.querySelector('.timing-options-controls')?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      }
    }}><summary>{t('timing.waveform.options')}</summary>
      <div className="timing-options-controls">
        <label><input type="checkbox" checked={allowOverlap} onChange={(event) => setAllowOverlap(event.target.checked)}/>{t('timing.waveform.allowOverlap')}</label>
        <label><input type="checkbox" checked={sharedBoundary} onChange={(event) => setSharedBoundary(event.target.checked)}/>{t('timing.waveform.sharedBoundary')}</label>
        <label><input type="checkbox" checked={showReferenceWords} onChange={(event) => setShowReferenceWords(event.target.checked)}/>{t('timing.waveform.originalEstimates')}</label>
        <label>{t('timing.waveform.snap')}<select value={snap} onChange={(event) => setSnap(event.target.value as typeof snap)} data-tooltip={t('timing.waveform.boundarySnapping')} aria-label={t('timing.waveform.boundarySnapping')}>
          <option value="word" disabled={!tokens.length}>{t('timing.waveform.snapWords')}</option><option value="silence">{t('timing.waveform.snapQuiet')}</option><option value="off">{t('timing.waveform.snapOff')}</option>
        </select></label>
        <label>{t('timing.waveform.speed')}<select value={playbackRate} onChange={(event) => onPlaybackRate(Number(event.target.value))} data-tooltip={t('timing.waveform.playbackSpeed')} aria-label={t('timing.waveform.timingPlaybackSpeed')}>
          {[0.5, 0.75, 1, 1.25, 1.5, 2].map((rate) => <option key={rate} value={rate}>{rate}×</option>)}
        </select></label>
        <button className={mode === 'waveform' ? 'selected' : ''} aria-pressed={mode === 'waveform'} onClick={() => { setMode('waveform'); onPreferenceChange({ waveformMode: 'waveform' }); }} data-tooltip={t('timing.waveform.waveform')}><AudioLines size={15}/>{t('timing.waveform.waveform')}</button>
        <button className={mode === 'spectrum' ? 'selected' : ''} aria-pressed={mode === 'spectrum'} onClick={() => { setMode('spectrum'); onPreferenceChange({ waveformMode: 'spectrum' }); }} data-tooltip={t('timing.waveform.spectralView')}><ScanLine size={15}/>{t('timing.waveform.spectrum')}</button>
        <button className={follow ? 'selected' : ''} aria-pressed={follow} onClick={() => setFollow((value) => !value)} data-tooltip={follow ? t('timing.waveform.pauseFollow') : t('timing.waveform.followTooltip')}><LocateFixed size={15}/>{follow ? t('timing.waveform.following') : t('timing.waveform.follow')}</button>
      </div>
      <p className="timing-hint">{t('timing.waveform.optionsHelp')}</p>
    </details>
  </section>;
}

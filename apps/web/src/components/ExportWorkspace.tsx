import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react';
import { useI18n } from '../i18n';
import {
  normalizeCaptionAppearance, normalizeVideoExportSettings, estimateVideoExportBytes, hasWordTimingEvidence, highlightAttention, isVideoProject,
  type AppProfile,
  type CaptionAppearance,
  type CaptionProject,
  type CaptionLayoutCheckResult,
  type ProcessingJob,
  type VideoCodec,
  type VideoEncoderPreference,
  type VideoExportCapabilities,
  type VideoExportSettings,
  type VideoFrameRatePreset,
  type VideoQualityPreset,
  type VideoResolutionPreset,
} from '@kcs/shared';
import { FileText, Film, HardDrive, LoaderCircle, Palette, RefreshCw, Save, ShieldCheck, Trash2, TriangleAlert } from 'lucide-react';
import { api } from '../api';
import { ExportHistory, useExportHistory } from './ExportHistory';
import type { AppearanceReconciliation } from '../caption-appearance-reconciliation';
import { CaptionHandoffPanel, captionFormatBadge } from './CaptionHandoffPanel';
import { CaptionLayerCard } from './CaptionLayerCard';
import { CaptionRestoreReview, type CaptionRestoreReviewState } from './CaptionRestoreReview';
import type { CaptionFileFormat } from '../caption-handoff-client';
import type { ReviewIssue } from '../review';
import type { ExportWorkspaceSession } from '../export-session';
import { buildExportCaptionIssues, exportLayoutKey, layoutIssueKey, videoTimingCollapses, type ExportCheckIssue, type ExportRepairTarget } from '../export-checks';
import { ExportChecksPanel, type ExportLayoutState } from './ExportChecksPanel';
import type { StudioConfirmOptions } from './ConfirmationDialog';
import './video-export.css';

// A colon is forbidden in persisted preset IDs, so imported IDs cannot shadow this choice.
const LAST_USED_PRESET_ID = ':last-used';
type VideoExportPreset = NonNullable<AppProfile['videoExportPresets']>[number];

interface Props {
  project: CaptionProject;
  appearanceReconciliation: AppearanceReconciliation;
  busy: boolean;
  activeExportJob?: ProcessingJob;
  completedCaptionLayer?: ProcessingJob;
  layerCancelPending: boolean;
  onCancelCaptionLayer(id: string): void;
  onStartCaptionLayer(appearance: CaptionAppearance, isCurrent: () => boolean): Promise<void>;
  onViewExportJob(id: string): void;
  onInlineVideoJobChange?(jobId: string | null): void;
  onExportCaptions(format: CaptionFileFormat): Promise<boolean>;
  onImportCaptionData(file: File): Promise<void>;
  captionImportPreview?: CaptionRestoreReviewState;
  importBlockedReason: string;
  onApplyCaptionImport(): void;
  onCancelCaptionImport(): void;
  onEditAppearance(): void;
  onEditWordTiming?(id?: string): void;
  onPreviewResolution(resolution: VideoResolutionPreset): void;
  onStartVideoExport(settings: VideoExportSettings, appearance: CaptionAppearance, isCurrent: () => boolean): Promise<ProcessingJob | null>;
  onConfirm(options: StudioConfirmOptions): Promise<boolean>;
  session: ExportWorkspaceSession;
  onSessionChange(update: SetStateAction<ExportWorkspaceSession>, remember?: boolean): void;
  sessionStorageError?: string;
  onRepair(target: ExportRepairTarget): void;
  reviewIssues: ReviewIssue[];
  unsaved: boolean;
  saveBlocked: boolean;
  fontRevision: number;
  profileImportRevision?: number;
}

type Translate = ReturnType<typeof useI18n>['t'];

const qualityCopy = {
  smaller: 'export.workspace.smallerFile',
  recommended: 'export.workspace.recommended',
  high: 'export.workspace.highQuality',
} as const;

function bytes(value: number, t: Translate) {
  if (!Number.isFinite(value) || value <= 0) return t('export.workspace.unknownSize');
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let current = value;
  let unit = 0;
  while (current >= 1024 && unit < units.length - 1) { current /= 1024; unit += 1; }
  return `${current >= 100 || unit === 0 ? current.toFixed(0) : current.toFixed(1)} ${units[unit]}`;
}

function frameRateLabel(value: VideoFrameRatePreset, source: number, t: Translate) {
  if (value !== 'source') return `${value} fps`;
  return source > 0
    ? t('export.workspace.matchSourceFrameRate', { rate: source.toFixed(source % 1 ? 2 : 0) })
    : t('export.workspace.matchSourceAutoFrameRate');
}

function resolutionLabel(item: VideoExportCapabilities['resolutions'][number], t: Translate) {
  const label = item.id === 'source' ? t('export.workspace.matchSource') : item.label;
  const params = { label, width: item.width, height: item.height };
  return item.upscaled ? t('export.workspace.resolutionUpscaled', params)
    : t('export.workspace.resolutionDimensions', params);
}

function elapsedLabel(job: ProcessingJob, t: Translate) {
  if (!job.startedAt) return '';
  const started = Date.parse(job.startedAt);
  if (!Number.isFinite(started)) return '';
  const seconds = Math.max(0, Math.round((Date.now() - started) / 1000));
  if (seconds >= 3600) return t('export.workspace.elapsedHours', { hours: Math.floor(seconds / 3600), minutes: Math.floor(seconds % 3600 / 60) });
  if (seconds >= 60) return t('export.workspace.elapsedMinutes', { minutes: Math.floor(seconds / 60), seconds: seconds % 60 });
  return t('export.workspace.elapsedSeconds', { seconds });
}

export function ExportWorkspace({ project, appearanceReconciliation, busy, activeExportJob, completedCaptionLayer, layerCancelPending, onCancelCaptionLayer, onStartCaptionLayer,
  onViewExportJob, onInlineVideoJobChange, onExportCaptions, onImportCaptionData, captionImportPreview, importBlockedReason,
  onApplyCaptionImport, onCancelCaptionImport, onEditAppearance, onEditWordTiming, onStartVideoExport, onPreviewResolution,
  onConfirm, session, onSessionChange, sessionStorageError = '', onRepair, reviewIssues, unsaved, saveBlocked, fontRevision, profileImportRevision = 0 }: Props) {
  const { t, tn, tr } = useI18n();
  const videoProject = isVideoProject(project);
  const captionOutput = useRef<HTMLButtonElement>(null);
  const videoOutput = useRef<HTMLButtonElement>(null);
  const jobLink = useRef<HTMLButtonElement | null>(null);
  const trackJobLink = useCallback((next: HTMLButtonElement | null) => {
    const previous = jobLink.current;
    if (!next && previous && document.activeElement === previous) {
      previous.closest<HTMLElement>('.export-finalize')?.focus({ preventScroll: true });
    }
    jobLink.current = next;
  }, []);
  const checksHeading = useRef<HTMLHeadingElement>(null);
  const managePresets = useRef<HTMLElement>(null);
  const importFocus = useRef<{ owner: HTMLButtonElement; release(): void } | null>(null);
  const releaseImportFocus = useCallback(() => {
    const pending = importFocus.current;
    importFocus.current = null;
    pending?.release();
  }, []);
  useEffect(() => releaseImportFocus, [releaseImportFocus]);
  useEffect(() => { if (!busy && !captionImportPreview) releaseImportFocus(); }, [busy, captionImportPreview, releaseImportFocus]);
  const importCaptionData = (file: File, trigger: HTMLInputElement) => {
    releaseImportFocus();
    const owner = captionOutput.current;
    if (trigger.isConnected && owner?.isConnected && !document.querySelector('[aria-modal="true"]')) {
      // The file choice owns this immediate handoff. Preview arrival may use it
      // only until a newer interaction takes over the persistent editor.
      owner.focus({ preventScroll: true });
      owner.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      if (document.activeElement === owner) {
        const relinquish = () => releaseImportFocus();
        const onFocus = (event: FocusEvent) => { if (event.target !== owner) relinquish(); };
        importFocus.current = { owner, release: () => {
          document.removeEventListener('focusin', onFocus);
          document.removeEventListener('pointerdown', relinquish, true);
          document.removeEventListener('keydown', relinquish, true);
          window.removeEventListener('blur', relinquish);
        } };
        document.addEventListener('focusin', onFocus);
        document.addEventListener('pointerdown', relinquish, true);
        document.addEventListener('keydown', relinquish, true);
        window.addEventListener('blur', relinquish);
      }
    }
    return onImportCaptionData(file);
  };
  const focusImportPreview = useCallback((heading: HTMLHeadingElement) => {
    const pending = importFocus.current;
    releaseImportFocus();
    if (!pending || document.activeElement !== pending.owner || document.querySelector('[aria-modal="true"]')) return;
    heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  }, [releaseImportFocus]);
  const { outputMode, settings, advancedOpen } = session;
  const showingCaptionImport = outputMode === 'captions' && Boolean(captionImportPreview);
  const setOutputMode = (mode: ExportWorkspaceSession['outputMode']) => {
    releaseImportFocus();
    onSessionChange((current) => ({ ...current, outputMode: mode }));
  };
  const setSettings = (value: SetStateAction<VideoExportSettings>, remember = true) => {
    setPresetNotice('');
    onSessionChange((current) => ({ ...current, settingsHydrated: true, selectedPresetId: '',
      settings: typeof value === 'function' ? value(current.settings) : value }), remember);
  };
  const setAdvancedOpen = (open: boolean) => onSessionChange((current) => ({ ...current, advancedOpen: open }));
  const [presets, setPresets] = useState<VideoExportPreset[]>([]);
  const [lastUsedSettings, setLastUsedSettings] = useState<VideoExportSettings | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(videoProject);
  const [profileLoadError, setProfileLoadError] = useState('');
  const [profileReload, setProfileReload] = useState(0);
  const [savingPreset, setSavingPreset] = useState(false);
  const [presetSaveAction, setPresetSaveAction] = useState<'save' | 'update' | null>(null);
  const presetNameRevision = useRef(0);
  const presetMutation = useRef(false);
  const presetName = session.presetNameDraft ?? '';
  const [presetError, setPresetError] = useState('');
  const [presetNotice, setPresetNotice] = useState('');
  const [lastUsedError, setLastUsedError] = useState('');
  const acceptedExportInVisit = useRef(false);
  const importRevision = useRef(profileImportRevision);
  importRevision.current = profileImportRevision;
  const loadedImportRevision = useRef(profileImportRevision);
  const mounted = useRef(true);
  const currentSettings = useRef(settings);
  currentSettings.current = settings;
  const [capabilities, setCapabilities] = useState<VideoExportCapabilities | null>(null);
  const [loadingCapabilities, setLoadingCapabilities] = useState(videoProject);
  const [capabilityError, setCapabilityError] = useState('');
  const [actionError, setActionError] = useState('');
  const appearanceState = appearanceReconciliation.value;
  const lastAppearance = useRef(normalizeCaptionAppearance(project.captionAppearance));
  if (appearanceState.status === 'ready') lastAppearance.current = appearanceState.appearance;
  // Retain display/check geometry during refresh; freshness remains unknown.
  const appearance = lastAppearance.current;
  const appearanceError = appearanceState.status === 'error' ? appearanceState.error : null;
  const appearanceSaveBlocked = appearanceError !== null;
  const [startingOutput, setStartingOutput] = useState<'video' | 'caption-layer' | null>(null);
  const startingExport = startingOutput !== null;
  const loadingAppearance = appearanceState.status === 'pending';
  // Diagnostics belong to this in-memory export visit, including repair trips.
  // The session storage writer deliberately picks output preferences only.
  const capabilityRevision = session.layoutCapabilityRevision || 0;
  const layoutCheck = session.layoutCheck || null;
  const setLayoutCheck = (value: { key: string; result?: CaptionLayoutCheckResult; error?: string } | null) =>
    onSessionChange((current) => ({ ...current, layoutCheck: value }), false);
  const [checkingLayoutKey, setCheckingLayoutKey] = useState<string | null>(null);
  const layoutRequest = useRef<AbortController | null>(null);
  const startRequest = useRef(0);
  const presetLifecycle = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; startRequest.current += 1; presetLifecycle.current += 1; };
  }, []);
  useEffect(() => {
    const active = document.activeElement;
    // Opening Export may finish after a tool retry or a newer editor action.
    // Keep those targets; only the original launcher or a removed trigger yields.
    if (document.querySelector('[aria-modal="true"]')
      || (active && active !== document.body && !active.matches('[data-workspace-trigger="export"]'))) return;
    document.getElementById('export-checks-heading')?.focus({ preventScroll: true });
  }, []);

  const capabilityRequest = useRef(0);
  useEffect(() => { onPreviewResolution(outputMode === 'video' ? settings.resolution : 'source'); }, [outputMode, settings.resolution, onPreviewResolution]);
  useEffect(() => () => { capabilityRequest.current += 1; onPreviewResolution('source'); }, [onPreviewResolution]);

  useEffect(() => {
    if (!videoProject) { setLoadingProfile(false); return; }
    const imported = loadedImportRevision.current !== profileImportRevision;
    loadedImportRevision.current = profileImportRevision;
    if (imported) {
      presetLifecycle.current += 1;
      acceptedExportInVisit.current = false;
      setPresetError(''); setPresetNotice(''); setLastUsedError('');
      onSessionChange((current) => ({ ...current, settingsHydrated: true }), false);
    }
    let active = true;
    const owns = () => active && importRevision.current === profileImportRevision;
    setLoadingProfile(true);
    setProfileLoadError('');
    void api.profile().then((profile) => {
      if (!owns()) return;
      const loadedPresets = profile.videoExportPresets || [];
      const lastUsed = profile.lastVideoExportSettings ? normalizeVideoExportSettings(profile.lastVideoExportSettings) : null;
      setPresets(loadedPresets);
      // A stale profile read must not replace a newer accepted render's choices.
      if (!acceptedExportInVisit.current) setLastUsedSettings(lastUsed);
      onSessionChange((current) => {
        const managedPresetId = loadedPresets.some((preset) => preset.id === current.managedPresetId)
          ? current.managedPresetId : '';
        if (imported || current.settingsHydrated) {
          const selected = current.selectedPresetId;
          const selectedPreset = loadedPresets.find((preset) => preset.id === selected);
          const selectedSettings = selected === LAST_USED_PRESET_ID ? lastUsed : selectedPreset?.settings;
          const selectionMissing = selected === LAST_USED_PRESET_ID
            ? !lastUsed && !acceptedExportInVisit.current : Boolean(selected && !selectedPreset);
          const selectionChanged = selectedSettings && !(selected === LAST_USED_PRESET_ID && acceptedExportInVisit.current)
            && JSON.stringify(normalizeVideoExportSettings(selectedSettings)) !== JSON.stringify(normalizeVideoExportSettings(current.settings));
          return { ...current, settingsHydrated: true, managedPresetId,
            selectedPresetId: selectionMissing || selectionChanged ? '' : selected };
        }
        return { ...current, settings: lastUsed || current.settings, settingsHydrated: true,
          selectedPresetId: lastUsed ? LAST_USED_PRESET_ID : '', managedPresetId };
      }, false);
    }).catch(() => {
      if (owns()) setProfileLoadError(t('export.workspace.presetsLoadError'));
    }).finally(() => { if (owns()) setLoadingProfile(false); });
    return () => { active = false; };
  }, [project.id, project.media.filename, project.media.size, profileReload, profileImportRevision]);

  const loadCapabilities = async (refresh = false) => {
    if (!videoProject) {
      setCapabilities(null);
      setLoadingCapabilities(false);
      setCapabilityError('');
      return;
    }
    const request = ++capabilityRequest.current;
    setLoadingCapabilities(true);
    setCapabilityError('');
    if (refresh) onSessionChange((current) => ({ ...current, layoutCapabilityRevision: (current.layoutCapabilityRevision || 0) + 1 }), false);
    try { const result = await api.videoExportCapabilities(project.id, refresh); if (request === capabilityRequest.current) setCapabilities(result); }
    catch (error) { if (request === capabilityRequest.current) { setCapabilities(null); setCapabilityError(error instanceof Error ? error.message : t('export.workspace.supportError')); } }
    finally { if (request === capabilityRequest.current) setLoadingCapabilities(false); }
  };

  useEffect(() => {
    setCapabilities(null);
    setCapabilityError('');
    setActionError('');
    // Font mutations already invalidate server prerequisites. A revision signals
    // a new read, not a permanent instruction to rerun every machine probe.
    void loadCapabilities();
  }, [project.id, project.media.filename, project.media.size, fontRevision]);

  const h264Available = Boolean(capabilities?.encoders.some((encoder) => encoder.codec === 'h264' && encoder.available));
  const hevcAvailable = Boolean(capabilities?.encoders.some((encoder) => encoder.codec === 'hevc' && encoder.available));
  const codecAvailable = settings.codec === 'h264' ? h264Available : hevcAvailable;
  useEffect(() => {
    if (!capabilities?.supported || !session.settingsHydrated) return;
    if (!codecAvailable) {
      const fallback = h264Available ? 'h264' : hevcAvailable ? 'hevc' : undefined;
      if (!fallback) return;
      setSettings((current) => ({ ...current, codec: fallback, encoder: 'auto' }), false);
      setPresetNotice(t(fallback === 'h264' ? 'export.workspace.hevcFallback' : 'export.workspace.h264Fallback'));
      return;
    }
    if (settings.encoder !== 'auto' && !capabilities.encoders.some((encoder) => encoder.codec === settings.codec && encoder.id === settings.encoder && encoder.available)) {
      const unavailable = settings.encoder.toUpperCase();
      setSettings((current) => ({ ...current, encoder: 'auto' }), false);
      setPresetNotice(t('export.workspace.encoderFallback', { encoder: unavailable }));
    }
  }, [capabilities, codecAvailable, h264Available, hevcAvailable, settings.codec, settings.encoder, session.settingsHydrated]);

  const resolution = useMemo(() => capabilities?.resolutions.find((item) => item.id === settings.resolution), [capabilities, settings.resolution]);
  const estimatedBytes = useMemo(() => capabilities ? estimateVideoExportBytes(capabilities.source, settings) : 0, [capabilities, settings]);
  const availableEncoders = useMemo(() => capabilities?.encoders.filter((item) => item.codec === settings.codec && item.available) || [], [capabilities, settings.codec]);
  const source = capabilities?.source;
  const appearanceFontUnavailable = Boolean(capabilities && !capabilities.fonts.some((font) => font.available && font.name === appearance.fontFamily && (!appearance.bold || font.boldAvailable)));
  const plainWordCaptions = useMemo(() => appearance.highlightMode === 'word'
    ? project.captions.filter((caption) => caption.text.trim() && highlightAttention(caption) === 'needs-attention') : [], [project.captions, appearance.highlightMode]);
  const hasMarkedCaptions = project.captions.some((caption) => hasWordTimingEvidence(caption.wordTiming));
  const selectedFormat = outputMode === 'video' ? 'video' : session.handoff.advancedFormat || 'srt';
  const checksAppearance = outputMode === 'video' || selectedFormat === 'ass';
  const layoutResolution = outputMode === 'video' ? settings.resolution : 'source';
  const layoutKey = useMemo(() => exportLayoutKey({ projectId: project.id, media: project.media, captions: project.captions,
    appearance, resolution: layoutResolution, fontRevision, capabilityRevision }),
  [project.id, project.media.filename, project.media.size, project.captions, appearance, layoutResolution, fontRevision, capabilityRevision]);
  const currentLayoutKey = useRef(layoutKey);
  currentLayoutKey.current = layoutKey;
  const startContext = useMemo(() => JSON.stringify([layoutKey, outputMode, outputMode === 'video' ? settings : showingCaptionImport]),
    [layoutKey, outputMode, settings, showingCaptionImport]);
  const currentStartContext = useRef(startContext);
  currentStartContext.current = startContext;
  useEffect(() => {
    layoutRequest.current?.abort();
    layoutRequest.current = null;
    setCheckingLayoutKey(null);
    return () => { layoutRequest.current?.abort(); layoutRequest.current = null; };
  }, [layoutKey, checksAppearance]);
  const currentLayout = layoutCheck?.key === layoutKey ? layoutCheck : null;
  const layoutState: ExportLayoutState = checkingLayoutKey === layoutKey ? 'checking'
    : currentLayout?.error || currentLayout?.result?.status === 'unavailable' ? 'error'
      : currentLayout?.result?.status === 'blocked' ? 'blocked'
        : currentLayout?.result?.status === 'passed' ? 'passed'
          : layoutCheck ? 'stale' : 'unchecked';
  const unavailableIssues = currentLayout?.result?.status === 'unavailable' ? currentLayout.result.issues : undefined;

  const history = useExportHistory(project, activeExportJob?.id);
  const fileDurationMs = history.fileDurationMs;
  const captionIssues = useMemo(() => buildExportCaptionIssues({ captions: project.captions, reviewIssues, format: selectedFormat,
    appearance, durationMs: fileDurationMs }), [project.captions, reviewIssues, selectedFormat, appearance, fileDurationMs]);
  const selectedFormatBlocked = captionIssues.some((issue) => issue.severity === 'blocker');
  const invalidCaptionFiles = useMemo(() => buildExportCaptionIssues({ captions: project.captions, reviewIssues: [], format: 'srt',
    appearance, durationMs: fileDurationMs }).some((issue) => issue.severity === 'blocker'), [project.captions, appearance, fileDurationMs]);
  const checkIssues = useMemo(() => {
    const stale = layoutCheck?.key !== layoutKey;
    const existingIds = new Set(project.captions.map((caption) => caption.id));
    const native: ExportCheckIssue[] = checksAppearance && layoutCheck?.result?.status === 'blocked'
      ? layoutCheck.result.issues.flatMap((issue, index) => {
        if (issue.code === 'no-visible-captions' && captionIssues.some(row => row.id === 'caption-required')) return [];
        const captionIds = issue.captionIds.filter((id) => existingIds.has(id));
        if (issue.captionIds.length && !captionIds.length) return [];
        const key = layoutIssueKey(issue);
        return [{ id: `layout:${stale ? 'previous:' : ''}${index}:${captionIds.join(':')}`, severity: stale ? 'advisory' as const : 'blocker' as const,
          title: stale ? t('export.workspace.previousLayout')
            : captionIds.length > 1 ? t('export.workspace.overlapOverflow') : t('export.workspace.layoutAttention'),
          reasons: [issue.message, ...(stale ? [t('export.workspace.previousSnapshot')] : [])],
          reasonMessages: key ? [{ key }] : undefined,
          remedy: t(issue.code === 'font-unavailable' ? 'export.workspace.fontRemedy' : 'export.workspace.layoutRemedy'),
          captionIds, repair: 'appearance' as const }];
      }) : [];
    if (checksAppearance && appearanceFontUnavailable) native.unshift({ id: 'font', severity: 'blocker', title: t('export.workspace.fontUnavailable'),
      reasons: [t('export.workspace.fontUnavailableReason', { font: appearance.bold ? t('export.workspace.boldFont', { font: appearance.fontFamily }) : appearance.fontFamily })],
      remedy: t('export.workspace.fontRemedy'), captionIds: [], repair: 'appearance' });
    return [...native, ...captionIssues];
  }, [checksAppearance, layoutCheck, layoutKey, project.captions, appearanceFontUnavailable, appearance, captionIssues, t]);
  const layoutMessage = currentLayout?.error || (layoutState === 'stale' && checkIssues.some(row => row.id.startsWith('layout:previous:'))
    ? t('export.workspace.staleLayoutHelp') : undefined);
  const nativeLayoutBlocked = checksAppearance && currentLayout?.result?.status === 'blocked';
  const waitingForVideoSettings = loadingProfile && !session.settingsHydrated;
  const hasCaptionText = project.captions.some((caption) => caption.text.trim());
  const layerTimingIndex = useMemo(() => videoProject && outputMode === 'captions' ? project.captions.findIndex(videoTimingCollapses) : -1,
    [videoProject, outputMode, project.captions]);
  const exportBlocked = Boolean(!videoProject || !capabilities?.supported || !codecAvailable || loadingCapabilities || loadingAppearance
    || waitingForVideoSettings || appearanceSaveBlocked || appearanceFontUnavailable || nativeLayoutBlocked || saveBlocked
    || activeExportJob || busy || startingExport || checkingLayoutKey || selectedFormatBlocked);
  const layerBlockedReason = activeExportJob ? t('export.workspace.alreadyRunning')
    : !hasCaptionText ? t('export.handoff.layerNoCaptions')
    : layerTimingIndex !== -1 ? t('export.handoff.layerTiming', { position: layerTimingIndex + 1 })
    : saveBlocked ? t('export.checks.savedConflict')
    : appearanceError === 'save' ? t('export.workspace.appearanceSaveError')
    : appearanceError ? t('export.handoff.layerAppearanceUnavailable')
    : loadingCapabilities || loadingAppearance ? t('export.handoff.layerChecking')
    : !capabilities?.subtitlesFilter ? t('export.handoff.layerSupportUnavailable')
    : appearanceFontUnavailable ? t('export.workspace.fontRemedy')
    : currentLayout?.result?.status === 'blocked' ? t('export.workspace.layoutRemedy')
    : busy || startingExport ? t('export.handoff.layerBusy') : '';

  const checkLayout = async () => {
    if (layoutRequest.current || !videoProject || loadingAppearance || startingExport || !capabilities?.subtitlesFilter || appearanceSaveBlocked || appearanceFontUnavailable
      || (outputMode === 'video' && waitingForVideoSettings)) return;
    const key = layoutKey;
    const controller = new AbortController();
    layoutRequest.current = controller;
    setCheckingLayoutKey(key);
    try {
      const result = await api.checkCaptionLayout(project.id, { captions: project.captions, appearance, resolution: layoutResolution,
        expectedMedia: { filename: project.media.filename, size: project.media.size } }, controller.signal);
      if (!controller.signal.aborted && layoutRequest.current === controller && currentLayoutKey.current === key) setLayoutCheck({ key, result });
    } catch (error) {
      if (!controller.signal.aborted && layoutRequest.current === controller && currentLayoutKey.current === key) {
        setLayoutCheck({ key, error: error instanceof Error ? error.message : t('export.workspace.layoutError') });
      }
    } finally {
      if (layoutRequest.current === controller) { layoutRequest.current = null; setCheckingLayoutKey(null); }
    }
  };
  const cancelLayoutCheck = () => {
    layoutRequest.current?.abort();
    layoutRequest.current = null;
    setCheckingLayoutKey(null);
    setLayoutCheck({ key: layoutKey, error: t('export.workspace.layoutCancelled') });
  };
  const retryAppearanceLoad = (trigger: HTMLButtonElement, focusTarget: HTMLElement | null) => {
    // Loading removes Retry. Transfer only its own focus before refresh; the
    // separate Appearance navigation and later user focus keep their owners.
    if (document.activeElement === trigger) {
      focusTarget?.focus({ preventScroll: true });
      focusTarget?.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'nearest' });
    }
    layoutRequest.current?.abort();
    layoutRequest.current = null;
    setCheckingLayoutKey(null);
    setLayoutCheck(null);
    void appearanceReconciliation.refresh();
  };

  const startExport = async () => {
    if (exportBlocked) return;
    const request = ++startRequest.current;
    const context = startContext;
    const active = () => startRequest.current === request && currentStartContext.current === context;
    const requestedSettings = normalizeVideoExportSettings(settings);
    const submittedImportRevision = importRevision.current;
    onSessionChange((current) => current.settingsHydrated ? current : { ...current, settingsHydrated: true });
    setStartingOutput('video');
    setActionError('');
    try {
      const latestAppearance = await appearanceReconciliation.refresh();
      if (!active() || !latestAppearance) return;
      const fontUnavailable = Boolean(capabilities && !capabilities.fonts.some((font) => font.available && font.name === latestAppearance.fontFamily && (!latestAppearance.bold || font.boldAvailable)));
      if (fontUnavailable) {
        setActionError(t('export.workspace.fontStartError', { font: latestAppearance.bold ? t('export.workspace.boldFont', { font: latestAppearance.fontFamily }) : latestAppearance.fontFamily }));
        return;
      }
      const job = await onStartVideoExport(requestedSettings, latestAppearance, active);
      if (job && importRevision.current === submittedImportRevision) {
        setLastUsedError('');
        // The job admission response confirms whether the server durably saved last-used settings.
        if (job.lastUsedSettingsSaved === true) {
          acceptedExportInVisit.current = true;
          setLastUsedSettings(requestedSettings);
        } else {
          setLastUsedError(t('export.workspace.lastUsedSaveError'));
        }
      }
    } catch (error) {
      if (active()) setActionError(error instanceof Error ? error.message : t('export.workspace.startError'));
    } finally { if (startRequest.current === request) setStartingOutput(null); }
  };

  const startCaptionLayer = async () => {
    if (layerBlockedReason || !videoProject || appearanceState.status !== 'ready') return;
    const request = ++startRequest.current;
    const context = startContext;
    const active = () => startRequest.current === request && currentStartContext.current === context;
    setStartingOutput('caption-layer');
    try {
      // Admission compares this visible style with the saved handoff summary
      // after the caption save settles, even if that save refreshes appearance.
      await onStartCaptionLayer(appearanceState.appearance, active);
    } finally { if (startRequest.current === request) setStartingOutput(null); }
  };

  const setCodec = (codec: VideoCodec) => setSettings((current) => ({ ...current, codec, encoder: 'auto' }));
  const setEncoder = (encoder: VideoEncoderPreference) => setSettings((current) => ({ ...current, encoder }));

  const applyPreset = (id: string) => {
    if (!id) {
      onSessionChange((current) => ({ ...current, selectedPresetId: '', settingsHydrated: true }));
      return;
    }
    const value = id === LAST_USED_PRESET_ID ? lastUsedSettings : presets.find((preset) => preset.id === id)?.settings;
    if (!value) return;
    const next = normalizeVideoExportSettings(value);
    setPresetNotice('');
    onSessionChange((current) => ({ ...current, settings: next, selectedPresetId: id,
      managedPresetId: id === LAST_USED_PRESET_ID ? current.managedPresetId : id, settingsHydrated: true }));
  };

  const savePreset = async () => {
    const name = presetName.trim();
    if (!name || presetMutation.current || loadingProfile || profileLoadError) return;
    presetMutation.current = true;
    const ownership = presetLifecycle.current;
    const submittedImportRevision = importRevision.current;
    const owns = () => presetLifecycle.current === ownership && importRevision.current === submittedImportRevision;
    const nameRevision = presetNameRevision.current;
    const snapshot = normalizeVideoExportSettings(currentSettings.current);
    const snapshotKey = JSON.stringify(snapshot);
    const previous = presets.find((preset) => preset.name.toLocaleLowerCase('en') === name.toLocaleLowerCase('en'));
    setSavingPreset(true);
    setPresetSaveAction(previous ? 'update' : 'save');
    setPresetError('');
    setPresetNotice('');
    try {
      const updated = await api.saveVideoExportPreset(name, snapshot);
      if (!owns()) return;
      const entries = updated.videoExportPresets || [];
      const saved = entries.find((preset) => preset.name.toLocaleLowerCase('en') === name.toLocaleLowerCase('en'));
      setPresets(entries);
      if (!saved || JSON.stringify(normalizeVideoExportSettings(saved.settings)) !== snapshotKey) throw new Error(t('export.workspace.presetUnconfirmed'));
      const currentForm = presetNameRevision.current === nameRevision && JSON.stringify(normalizeVideoExportSettings(currentSettings.current)) === snapshotKey;
      if (currentForm) onSessionChange((current) => ({ ...current,
        managedPresetId: saved.id, settingsHydrated: true, presetNameDraft: '',
        selectedPresetId: JSON.stringify(normalizeVideoExportSettings(currentSettings.current)) === snapshotKey
          ? saved.id : current.selectedPresetId,
      }), false);
      if (currentForm) {
        setPresetNotice(previous ? t('export.workspace.presetUpdated', { name: saved.name }) : t('export.workspace.presetSaved', { name: saved.name }));
      }
    } catch (error) {
      if (owns()) setPresetError(error instanceof Error ? error.message : t('export.workspace.presetSaveError'));
    } finally {
      presetMutation.current = false;
      if (mounted.current) { setSavingPreset(false); setPresetSaveAction(null); }
    }
  };

  const deletePreset = async () => {
    if (presetMutation.current || loadingProfile || profileLoadError) return;
    const selectedId = session.managedPresetId;
    const target = presets.find((preset) => preset.id === selectedId);
    if (!target) return;
    const ownership = presetLifecycle.current;
    const submittedImportRevision = importRevision.current;
    const owns = () => presetLifecycle.current === ownership && importRevision.current === submittedImportRevision;
    const confirmed = await onConfirm({
      title: t('export.workspace.confirmDelete', { name: target.name }),
      message: t('export.workspace.deletePresetDetail'),
      confirmLabel: t('export.workspace.deletePreset'),
      tone: 'warning',
    });
    if (!confirmed || !owns() || presetMutation.current) return;
    // The confirmed action disables, then removes, its modal return target.
    // Hand focus to a persistent control before waiting for the deletion.
    managePresets.current?.focus({ preventScroll: true });
    managePresets.current?.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'nearest' });
    presetMutation.current = true;
    setSavingPreset(true);
    setPresetError('');
    setPresetNotice('');
    try {
      const updated = await api.deleteVideoExportPreset(target.id);
      if (!owns()) return;
      setPresets(updated.videoExportPresets || []);
      onSessionChange((current) => ({ ...current, settingsHydrated: true,
        selectedPresetId: current.selectedPresetId === target.id ? '' : current.selectedPresetId,
        managedPresetId: current.managedPresetId === target.id ? '' : current.managedPresetId,
      }), false);
      setPresetNotice(t('export.workspace.presetDeleted', { name: target.name }));
    } catch (error) {
      if (owns()) setPresetError(error instanceof Error ? error.message : t('export.workspace.presetDeleteError'));
    } finally {
      presetMutation.current = false;
      if (mounted.current) setSavingPreset(false);
    }
  };

  const currentPreset = presets.find((preset) => preset.id === session.selectedPresetId);
  const matchingPresetName = presets.some((preset) => preset.name.toLocaleLowerCase('en') === presetName.trim().toLocaleLowerCase('en'));
  const managedPreset = presets.find((preset) => preset.id === session.managedPresetId);
  const selectedPresetId = session.selectedPresetId === LAST_USED_PRESET_ID
    ? (lastUsedSettings ? LAST_USED_PRESET_ID : '')
    : currentPreset?.id || '';

  // The global activity toast remains the fallback until this panel can own
  // progress. Switching output or leaving Export restores it.
  const inlineJob = outputMode === 'video' && capabilities?.supported ? activeExportJob?.id : undefined;
  useEffect(() => {
    if (!inlineJob || !onInlineVideoJobChange) return;
    onInlineVideoJobChange(inlineJob);
    return () => onInlineVideoJobChange(null);
  }, [inlineJob, onInlineVideoJobChange]);
  const activeElapsed = activeExportJob ? elapsedLabel(activeExportJob, t) : '';
  const selectedFont = appearance.bold ? t('export.workspace.boldFont', { font: appearance.fontFamily }) : appearance.fontFamily;
  const motion = appearance.motionPreset;
  const alignment = ({ left: t('export.workspace.alignLeft'), center: t('export.workspace.alignCenter'), right: t('export.workspace.alignRight') })[appearance.alignment];
  const appearanceDetails = [
    t('export.workspace.appearanceDetails', { font: appearance.fontFamily, size: appearance.fontSize1080, alignment, position: appearance.positionBottomPct }),
    appearance.glowEnabled && t('export.workspace.glow'),
    motion && motion !== 'none' && t('export.workspace.motionDetails', { motion: ({ fade: t('export.workspace.fade'), rise: t('export.workspace.rise'), 'soft-pop': t('export.workspace.softPop') })[motion], duration: String(appearance.motionDurationMs) }),
  ].filter(Boolean).join(' · ');
  const videoSummary = [
    resolution?.upscaled && t('export.workspace.upscaled'),
    frameRateLabel(settings.frameRate, source?.frameRate || 0, t),
    settings.codec.toUpperCase(),
    !settings.customBitrateMbps && t(qualityCopy[settings.quality]),
    settings.encoder !== 'auto' && t('export.workspace.encoderSummary', { encoder: settings.encoder.toUpperCase() }),
    settings.customBitrateMbps && t('export.workspace.bitrateSummary', { bitrate: settings.customBitrateMbps }),
  ].filter(Boolean).join(' · ');

  return <div className="export-workspace export-graphite" onFocusCapture={(event) => {
    const target = event.target;
    const footer = event.currentTarget.querySelector('.export-finalize');
    if (!footer || footer.contains(target)) return;
    requestAnimationFrame(() => {
      // Scrolling a pressed control out from under the pointer can cancel its click.
      if (document.activeElement !== target || !footer.isConnected || target.matches(':active')) return;
      const controlRect = target.getBoundingClientRect();
      const footerRect = footer.getBoundingClientRect();
      if (controlRect.top < footerRect.bottom && controlRect.bottom + 4 > footerRect.top) {
        target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      }
    });
  }}>
    <div className="export-mode-switch" role="group" aria-label={t('export.workspace.outputLabel')}>
      <button ref={videoOutput} aria-pressed={outputMode === 'video'} disabled={!videoProject} onClick={() => setOutputMode('video')}><Film size={16}/><span>{t('export.workspace.video')}</span><small>{t('export.workspace.videoOutput')}</small></button>
      <button ref={captionOutput} aria-pressed={outputMode === 'captions'} onClick={() => setOutputMode('captions')}><FileText size={16}/><span>{t('export.workspace.captions')}</span><small>{t('export.workspace.captionOutput')}</small></button>
    </div>

    {sessionStorageError && <p className="export-mode-help" role="status">{sessionStorageError}</p>}
    {!videoProject && <p className="export-mode-help">{t('export.workspace.audioOnly')}</p>}

    {!showingCaptionImport && <ExportChecksPanel key={selectedFormat} captions={project.captions} issues={checkIssues} onRepair={onRepair} headingRef={checksHeading}
      output={selectedFormat === 'video' ? 'MP4' : captionFormatBadge(selectedFormat)}
      supportAction={videoProject && outputMode === 'video' ? <button className="export-support-recheck" onClick={() => { if (!loadingCapabilities) void loadCapabilities(true); }} aria-disabled={loadingCapabilities || undefined} aria-busy={loadingCapabilities || undefined} aria-label={t('export.workspace.recheckSupportLabel')} title={t('export.workspace.recheckSupportLabel')}><RefreshCw className={loadingCapabilities ? 'spin' : ''} size={14}/>{t('export.workspace.recheckSupport')}</button> : undefined}
      unsaved={unsaved} saveBlocked={saveBlocked}
      appearancePending={checksAppearance && loadingAppearance}
      appearancePrerequisite={checksAppearance && appearanceError ? {
        message: appearanceError === 'save'
          ? t('export.workspace.appearanceSaveError')
          : appearanceError === 'source'
            ? t('export.workspace.appearanceSourceChanged')
            : t('export.workspace.appearanceLoadError'),
        actionLabel: appearanceError === 'save' ? t('export.workspace.retryInAppearance') : t('export.workspace.retryAppearanceLoad'),
        onRecover: appearanceError === 'save' ? onEditAppearance : (trigger) => retryAppearanceLoad(trigger, checksHeading.current),
      } : undefined}
      {...(videoProject && checksAppearance ? { layoutState, layoutMessage, unavailableIssues, onCheckLayout: () => void checkLayout(), onCancelLayout: cancelLayoutCheck,
        layoutDisabled: loadingCapabilities || loadingAppearance || !capabilities?.subtitlesFilter || appearanceSaveBlocked || appearanceFontUnavailable || busy || startingExport
          || (outputMode === 'video' && waitingForVideoSettings) } : {})}/>}

    {outputMode === 'captions' && (captionImportPreview
      ? <CaptionRestoreReview key={captionImportPreview.preview.candidateDigest} review={captionImportPreview} busy={busy} importBlockedReason={importBlockedReason} onReady={focusImportPreview}
          onApply={() => {
            // Hand off before the preview becomes busy or disappears. A later
            // response must never move focus away from newer editing/navigation.
            captionOutput.current?.focus({ preventScroll: true });
            onApplyCaptionImport();
          }} onCancel={() => {
            captionOutput.current?.focus({ preventScroll: true });
            onCancelCaptionImport();
          }}/>
      : <CaptionHandoffPanel project={project} busy={busy} onExport={onExportCaptions} downloadFocusTarget={captionOutput} onImport={importCaptionData}
          session={session.handoff} onSessionChange={(handoff) => onSessionChange((current) => ({ ...current, handoff }))}
          saveBlocked={saveBlocked} invalidCaptions={invalidCaptionFiles}
          selectedFormatBlocked={selectedFormatBlocked}
          styledLayoutBlocked={Boolean(loadingAppearance || appearanceFontUnavailable || nativeLayoutBlocked || appearanceSaveBlocked)}
          captionLayer={videoProject ? <CaptionLayerCard project={project} appearance={appearanceState}
            activeJob={activeExportJob?.type === 'export-caption-layer' ? activeExportJob : undefined}
            completedJob={completedCaptionLayer} blockedReason={layerBlockedReason} preparing={startingOutput === 'caption-layer'}
            cancelling={layerCancelPending} onCreate={() => void startCaptionLayer()} onCancel={onCancelCaptionLayer}/> : undefined}
          onEditWordTiming={onEditWordTiming} onRenderedVideo={videoProject ? () => {
            videoOutput.current?.focus();
            setOutputMode('video');
          } : undefined}/>)}

    {outputMode === 'video' && <>
      {loadingCapabilities && <div className="export-status" role="status"><LoaderCircle className="spin" size={16}/>{t('export.workspace.checkingSupport')}</div>}
      {capabilityError && <div className="export-block" role="alert"><TriangleAlert size={17}/><div><strong>{t('export.workspace.checkFailed')}</strong><span>{capabilityError}</span></div></div>}
      {actionError && <div className="export-block" role="alert"><TriangleAlert size={17}/><div><strong>{t('export.workspace.attention')}</strong><span>{actionError}</span></div></div>}
      {lastUsedError && <div className="export-block" role="alert"><TriangleAlert size={17}/><div><strong>{t('export.workspace.lastUsedSaveTitle')}</strong><span>{lastUsedError}</span></div></div>}
      {capabilities && !capabilities.supported && <div className="export-block" role="alert"><TriangleAlert size={17}/><div><strong>{t('export.workspace.blocked')}</strong><span>{capabilities.blockingReason}</span></div></div>}

      {capabilities?.supported && <>
        <section className="export-section" aria-labelledby="video-quality-title">
          <div className="export-section-title"><div><strong id="video-quality-title">{t('export.workspace.videoSettings')}</strong></div>{source && <span className="export-source-chip">{t('export.workspace.source')} · {t('export.workspace.sourceDetails', { width: source.displayWidth, height: source.displayHeight, rate: source.frameRate.toFixed(source.frameRate % 1 ? 2 : 0), hdr: source.hdr === 'sdr' ? 'SDR' : source.hdr.toUpperCase() })}</span>}</div>

          <div className="export-setting-grid">
            <label htmlFor="export-resolution-select">
              <span>{t('export.workspace.resolution')}</span>
              <select id="export-resolution-select" aria-label={t('export.workspace.resolution')} value={settings.resolution} onChange={(event) => setSettings((current) => ({ ...current, resolution: event.target.value as VideoExportSettings['resolution'] }))}>
                {capabilities.resolutions.map((item) => <option key={item.id} value={item.id}>{resolutionLabel(item, t)}</option>)}
              </select>
            </label>
            <label htmlFor="export-framerate-select">
              <span>{t('export.workspace.frameRate')}</span>
              <select id="export-framerate-select" aria-label={t('export.workspace.frameRate')} value={String(settings.frameRate)} onChange={(event) => setSettings((current) => ({ ...current, frameRate: event.target.value === 'source' ? 'source' : Number(event.target.value) as VideoFrameRatePreset }))}>
                {(['source', 24, 25, 30, 50, 60] as VideoFrameRatePreset[]).map((value) => <option key={String(value)} value={String(value)}>{frameRateLabel(value, source?.frameRate || 0, t)}</option>)}
              </select>
            </label>
            <div className="export-quality-choice">
              <span>{t('export.workspace.quality')}</span>
              <div role="group" aria-label={t('export.workspace.qualityLabel')}>{(['smaller', 'recommended', 'high'] as VideoQualityPreset[]).map((quality) =>
                <button key={quality} aria-pressed={settings.quality === quality} className={settings.quality === quality ? 'selected' : ''} onClick={() => {
                  if (settings.quality !== quality) setSettings((current) => ({ ...current, quality, customBitrateMbps: undefined }));
                }}>{t(qualityCopy[quality])}</button>
              )}</div>
            </div>
          </div>

          <div className="export-preset-bar">
            <label htmlFor="video-export-preset-select">
              <span>{t('export.workspace.videoPreset')}</span>
              <select id="video-export-preset-select" aria-label={t('export.workspace.videoPresetLabel')} value={selectedPresetId} disabled={loadingProfile || savingPreset} onChange={(event) => applyPreset(event.target.value)}>
                <option value="">{t('export.workspace.customPreset')}</option>
                {lastUsedSettings && <option value={LAST_USED_PRESET_ID}>{t('export.workspace.lastUsed')}</option>}
                {presets.map((preset) => <option key={preset.id} value={preset.id}>{preset.name}</option>)}
              </select>
            </label>
            <details className="export-preset-tools" open={Boolean(session.presetManagerOpen)} onToggle={(event) => {
              const open = event.currentTarget.open;
              if (open !== Boolean(session.presetManagerOpen)) onSessionChange((current) => ({ ...current, presetManagerOpen: open }), false);
            }}>
              <summary ref={managePresets}>{t('export.workspace.managePresets')}</summary>
              <div className="export-preset-tools-body">
                {presets.length > 0 && <label className="export-preset-manage" htmlFor="video-export-manage-preset-select">
                  <span>{t('export.workspace.manageSelection')}</span>
                  <select id="video-export-manage-preset-select" aria-label={t('export.workspace.manageSelectionLabel')}
                    value={managedPreset?.id || ''} disabled={loadingProfile || savingPreset}
                    onChange={(event) => onSessionChange((current) => ({ ...current, managedPresetId: event.target.value, settingsHydrated: true }))}>
                    <option value="">{t('export.workspace.choosePreset')}</option>
                    {presets.map((preset) => <option key={preset.id} value={preset.id}>{preset.name}</option>)}
                  </select>
                </label>}
                <label htmlFor="video-export-preset-name"><span>{t('export.workspace.presetName')}</span>
                  <input id="video-export-preset-name" aria-label={t('export.workspace.presetNameLabel')} value={presetName} maxLength={80} placeholder={t('export.workspace.presetExample')} onChange={(event) => {
                    const name = event.currentTarget.value;
                    presetNameRevision.current++;
                    onSessionChange((current) => ({ ...current, presetNameDraft: name }), false);
                    setPresetNotice('');
                  }}/>
                </label>
                <button type="button" disabled={!presetName.trim() || loadingProfile || Boolean(profileLoadError) || savingPreset} aria-busy={Boolean(presetSaveAction) || undefined} onClick={() => void savePreset()}><Save size={14}/>{presetSaveAction ? presetSaveAction === 'update' ? t('export.workspace.updatingPreset') : t('export.workspace.savingPreset') : matchingPresetName ? t('export.workspace.updatePreset') : t('export.workspace.savePreset')}</button>
                {managedPreset && <div className="export-preset-delete"><span>{tr('export.workspace.deleteSavedPreset', { name: managedPreset.name }, {})}</span><button type="button" className="danger-quiet" disabled={loadingProfile || Boolean(profileLoadError) || savingPreset} onClick={() => void deletePreset()}><Trash2 size={14}/>{t('export.workspace.deletePreset')}</button></div>}
                <p className="export-preset-hint">{t('export.workspace.presetScope')}</p>
              </div>
            </details>
          </div>
          {loadingProfile && <div className="export-preset-status" role="status"><LoaderCircle className="spin" size={14}/>{t('export.workspace.loadingPresets')}</div>}
          {profileLoadError && <div className="export-preset-warning export-preset-load-error"><span role="alert">{profileLoadError}</span><button type="button" disabled={loadingProfile} onClick={() => {
            if (loadingProfile) return;
            managePresets.current?.focus({ preventScroll: true });
            managePresets.current?.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'nearest' });
            setProfileReload((value) => value + 1);
          }}>{t('export.workspace.retryPresets')}</button></div>}
          {presetError && <div className="export-preset-warning" role="alert"><TriangleAlert size={15}/>{presetError}</div>}
          {presetNotice && <div className="export-preset-status" role="status">{presetNotice}</div>}

          <details className="export-advanced" open={advancedOpen} onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}>
            <summary>{t('export.workspace.advanced')}</summary>
            <div className="export-advanced-grid">
              <label htmlFor="export-codec-select">
                <span>{t('export.workspace.codec')}</span>
                <select id="export-codec-select" aria-label={t('export.workspace.codec')} value={settings.codec} onChange={(event) => setCodec(event.target.value as VideoCodec)}>
                  {h264Available && <option value="h264">{t('export.workspace.h264')}</option>}
                  {hevcAvailable && <option value="hevc">{t('export.workspace.hevc')}</option>}
                </select>
              </label>
              <label htmlFor="export-encoder-select">
                <span>{t('export.workspace.encoder')}</span>
                <select id="export-encoder-select" aria-label={t('export.workspace.encoder')} value={settings.encoder} onChange={(event) => setEncoder(event.target.value as VideoEncoderPreference)}>
                  <option value="auto">{t('export.workspace.autoEncoder')}</option>
                  {availableEncoders.map((encoder) => <option key={`${encoder.codec}-${encoder.id}`} value={encoder.id}>{encoder.hardware ? t('export.workspace.hardwareEncoder', { encoder: encoder.label }) : t('export.workspace.cpuEncoder', { encoder: encoder.label })}</option>)}
                </select>
              </label>
              <label htmlFor="export-bitrate-input">
                <span>{t('export.workspace.customBitrate')}</span>
                <input id="export-bitrate-input" aria-label={t('export.workspace.customBitrate')} type="number" min="1" max="200" step="0.5" value={settings.customBitrateMbps ?? ''} placeholder={t('export.workspace.useQualityPreset')} onChange={(event) => setSettings((current) => ({ ...current, customBitrateMbps: event.target.value ? Math.max(1, Math.min(200, Number(event.target.value))) : undefined }))}/>
              </label>
            </div>
            <span className="export-advanced-help">{t('export.workspace.encoderHelp')} {t('export.workspace.videoSettingsHelp')}</span>
          </details>
        </section>

        <section className="export-appearance-summary" aria-labelledby="export-appearance-title">
          <div className="export-appearance-copy"><Palette size={17}/><div><strong id="export-appearance-title">{t('export.workspace.appearance')}</strong><span><i className="export-color-swatch" style={{ background: appearance.textColor }} aria-hidden="true"/>{appearanceDetails}</span></div></div>
          <button onClick={onEditAppearance}>{t('export.workspace.editAppearance')}</button>
        </section>

        {appearance.highlightMode === 'word' && <div className={`export-warnings${plainWordCaptions.length === 0 ? ' export-information' : ''}`} role="status">
          <div><Palette size={14}/><span>{plainWordCaptions.length > 0
            ? hasMarkedCaptions
              ? tn('export.workspace.highlightPartial', plainWordCaptions.length)
              : tn('export.workspace.highlightPlain', plainWordCaptions.length)
            : hasMarkedCaptions ? t('export.workspace.highlightReady')
              : t('export.workspace.highlightUsable')}</span></div>
          {plainWordCaptions.length > 0 && onEditWordTiming && <button type="button" onClick={() => onEditWordTiming(plainWordCaptions[0].id)}>{t('export.workspace.reviewWordTiming')}</button>}
        </div>}

        {appearanceFontUnavailable && <div className="export-block" role="alert"><TriangleAlert size={17}/><div><strong>{t('export.workspace.fontSelectionUnavailable')}</strong><span>{t('export.workspace.fontBlocked', { font: selectedFont })}</span></div></div>}

        {capabilities.warnings.length > 0 && <div className="export-warnings" aria-label={t('export.workspace.notices')}>{capabilities.warnings.map((warning) => <div key={warning}><TriangleAlert size={14}/><span data-server-text>{warning}</span></div>)}</div>}

        <div className="export-source-note"><ShieldCheck size={17}/><span>{t('export.workspace.sourceNote')}</span></div>
        <div className="export-finalize" data-modal-return-fallback tabIndex={-1} role="group" aria-label={t('export.workspace.render')}>
          {activeExportJob ? <div className="export-active">
            <div role="status">
              <strong data-server-text={activeExportJob.type === 'export-caption-layer' ? undefined : true}>
                {activeExportJob.type === 'export-caption-layer' ? t('activity.captionLayer') : activeExportJob.message}
              </strong>
              {activeElapsed && <span>{activeElapsed}</span>}
              <small>{t('export.workspace.backgroundRender')}</small>
              <div className="export-active-progress" role="progressbar" aria-valuenow={activeExportJob.progress}
                aria-label={t('export.workspace.progressComplete', { progress: activeExportJob.progress })}>
                <i style={{ width: activeExportJob.progress + '%' }}/>
              </div>
            </div>
            <button type="button" className="export-job-link" ref={trackJobLink}
              aria-description={t('export.workspace.progressComplete', { progress: activeExportJob.progress })} onClick={() => onViewExportJob(activeExportJob.id)}>
              {t('editor.tools.activity')}<span aria-hidden="true">{activeExportJob.progress}%</span>
            </button>
          </div> : <div className="export-summary-line" aria-live="polite">
            <span><Film size={14}/>{tr('export.workspace.videoSummary', { resolution: resolution ? `${resolution.width}×${resolution.height}` : t('export.workspace.source'), settings: videoSummary }, {})}</span>
            <span><HardDrive size={14}/>{tr('export.workspace.diskSummary', { estimate: bytes(estimatedBytes, t), free: bytes(capabilities.availableDiskBytes, t) }, {})}</span>
          </div>}
          <button className="primary" disabled={exportBlocked} onClick={() => void startExport()}>{startingOutput === 'video' ? <LoaderCircle className="spin" size={16}/> : <Film size={16}/>} {activeExportJob || startingOutput === 'caption-layer' ? t('export.workspace.alreadyRunning') : startingOutput === 'video' ? t('export.workspace.starting') : t('export.workspace.render')}</button>
        </div>
      </>}
    </>}
    <ExportHistory project={project} appearance={appearanceState} history={history}
      appearanceRecovery={appearanceError ? {
        message: appearanceError === 'save'
          ? t('export.workspace.compareNeedsSave')
          : appearanceError === 'source'
            ? t('export.workspace.compareSourceChanged')
            : t('export.workspace.compareAppearanceError'),
        actionLabel: appearanceError === 'save' ? t('export.workspace.retryAppearanceSave') : t('export.workspace.retryAppearanceComparison'),
        onRecover: appearanceError === 'save' ? onEditAppearance : retryAppearanceLoad,
      } : undefined}/>
  </div>;
}

import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { formatInterfaceDate } from '../i18n/dates';
import { captionFileDurationMs, EXPORT_HISTORY_WITH_TIMELINE, type CaptionProject, type ExportEvidence, type ExportEvidenceFormat, type ProcessingJob } from '@kcs/shared';
import { appearanceComparisonBasis, type ReconciledAppearance } from '../caption-appearance-reconciliation';
import './export-history.css';

export const EXPORT_HISTORY_UPDATED = 'sthang:export-history-updated';

function comparisonBasis(project: CaptionProject, format: ExportEvidenceFormat, appearance: ReconciledAppearance, durationMs?: number | null) {
  if (format === 'caption-layer' && appearance.status !== 'ready') return null;
  return appearanceComparisonBasis(project, format, appearance, durationMs);
}

async function fingerprint(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

type ComparisonState = { owner: string; basis: string; values: Record<string, string>; pending: string[]; failed: string[] };

/** Retry only failed hashes of the same content; unknown appearance is not a hash failure. */
function useExportComparisons(owner: string, basis: string) {
  const inputs = useMemo(() => JSON.parse(basis) as Array<[string, string | null]>, [basis]);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<ComparisonState>({ owner: '', basis: '', values: {}, pending: [], failed: [] });
  const observed = useRef(state);
  observed.current = state;
  const request = useRef<symbol | null>(null);
  const current: ComparisonState = state.owner === owner && state.basis === basis ? state
    : { owner, basis, values: {}, pending: inputs.filter(([, value]) => value !== null).map(([format]) => format), failed: [] };

  useEffect(() => {
    const token = Symbol('export comparison');
    request.current = token;
    let cancelled = false;
    const previous = observed.current.owner === owner && observed.current.basis === basis ? observed.current : null;
    const values = { ...previous?.values };
    const needed = inputs.filter(([format, value]) => value !== null && !values[format]);
    const pending = needed.map(([format]) => format);
    setState({ owner, basis, values, pending, failed: previous?.failed || [] });
    void Promise.all(needed.map(async ([format, value]) => {
      try { return { format, value: await fingerprint(value!) }; }
      catch { return { format, value: null }; }
    })).then((results) => {
      if (cancelled || request.current !== token) return;
      const failed = [];
      for (const result of results) {
        if (result.value !== null) values[result.format] = result.value;
        else failed.push(result.format);
      }
      request.current = null;
      setState({ owner, basis, values, pending: [], failed });
    });
    return () => { cancelled = true; if (request.current === token) request.current = null; };
  }, [owner, basis, attempt]);

  const retry = () => {
    if (request.current || current.pending.length || !current.failed.length) return false;
    // Set synchronously: two activations before React renders still make one attempt.
    request.current = Symbol('queued export comparison');
    setState({ ...current, pending: current.failed });
    setAttempt((value) => value + 1);
    return true;
  };
  return { ...current, retry };
}

export function useExportHistory(project: CaptionProject, activeJobId?: string) {
  const [history, setHistory] = useState({ projectId: project.id, entries: [] as ExportEvidence[], loaded: false, loading: true, error: false });
  const { entries, loaded, loading, error } = history.projectId === project.id ? history
    : { entries: [] as ExportEvidence[], loaded: false, loading: true, error: false };
  const [refresh, setRefresh] = useState(0);
  const recordedDuration = captionFileDurationMs(project);
  const { filename, size, mimeType } = project.media;
  const owner = JSON.stringify([project.id, filename, size, mimeType, recordedDuration]);
  const [timeline, setTimeline] = useState<{ owner: string; durationMs?: number } | null>(null);
  useEffect(() => {
    const update = () => setRefresh((value) => value + 1);
    window.addEventListener(EXPORT_HISTORY_UPDATED, update);
    return () => window.removeEventListener(EXPORT_HISTORY_UPDATED, update);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setHistory((current) => ({ projectId: project.id, entries: current.projectId === project.id ? current.entries : [],
      loaded: current.projectId === project.id && current.loaded, loading: true, error: false }));
    void fetch(`/api/caption-handoff/${encodeURIComponent(project.id)}/export-history`, {
      signal: controller.signal, cache: 'no-store', headers: { Accept: EXPORT_HISTORY_WITH_TIMELINE },
    })
      .then(async (response) => {
        const body = await response.json();
        if (controller.signal.aborted) return;
        const source = body?.timeline;
        if (source?.projectId === project.id && source.media?.filename === filename && source.media.size === size
          && source.media.mimeType === mimeType && (source.durationMs === undefined || Number.isFinite(source.durationMs) && source.durationMs > 0)) {
          setTimeline({ owner, durationMs: source.durationMs });
        }
        if (!response.ok) throw new Error();
        const value = Array.isArray(body) ? body : body?.entries;
        if (!Array.isArray(value) || value.length > 10 || !value.every((entry) => entry?.version === 1
          && ['srt', 'vtt', 'ttml', 'word-srt', 'word-vtt', 'ass', 'data', 'bundle', 'video', 'caption-layer'].includes(entry.format)
          && typeof entry.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(entry.fingerprint)
          && typeof entry.preparedAt === 'string' && Number.isFinite(Date.parse(entry.preparedAt)))) throw new Error();
        if (!controller.signal.aborted) setHistory({ projectId: project.id, entries: value, loaded: true, loading: false, error: false });
      }).catch(() => { if (!controller.signal.aborted) setHistory((current) => ({ ...current, loading: false, error: true })); });
    return () => controller.abort();
  }, [project.id, owner, activeJobId, refresh]);
  const fileDurationMs = timeline?.owner === owner ? timeline.durationMs : recordedDuration;
  return { entries, loaded, loading, error, fileDurationMs, refresh: () => setRefresh((value) => value + 1) };
}

export function ExportHistory({ project, appearance, appearanceRecovery, history }: {
  project: CaptionProject;
  appearance: ReconciledAppearance;
  appearanceRecovery?: { message: string; actionLabel: string; onRecover(trigger: HTMLButtonElement, focusTarget: HTMLElement | null): void };
  history: ReturnType<typeof useExportHistory>;
}) {
  const { locale, t, tn } = useI18n();
  const { entries, loaded, loading, error, fileDurationMs } = history;
  const summary = useRef<HTMLElement | null>(null);
  const basis = useMemo(() => JSON.stringify(entries.map((entry) => {
    try { return [entry.format, comparisonBasis(project, entry.format, appearance, fileDurationMs ?? null)]; }
    catch { return [entry.format, null]; }
  })), [entries, appearance, fileDurationMs, project.captions, project.captionAppearance, project.media.filename, project.media.size, project.media.mimeType, project.transcript, project.transcriptNeedsSync]);
  const comparison = useExportComparisons(project.id, basis);
  const comparisons = comparison.values;
  const changed = entries.filter((entry) => comparisons[entry.format] && comparisons[entry.format] !== entry.fingerprint).length;
  const retained = loaded && (loading || error);
  return <details className="export-history">
    <summary ref={summary}>{retained ? t('export.history.lastLoaded') : changed > 0 ? t('export.history.needsUpdating', { count: changed }) : t('export.history.title')}</summary>
    <p>{t('export.history.description')}</p>
    {appearanceRecovery && <div role="status"><p>{t('export.history.withPlainAvailable', { message: appearanceRecovery.message })}</p><button type="button" onClick={(event) => appearanceRecovery.onRecover(event.currentTarget, summary.current)}>{appearanceRecovery.actionLabel}</button></div>}
    <div className="export-history-toolbar"><p role="status">{loading ? loaded ? t('export.history.refreshing') : t('export.history.loading') : loaded ? tn('export.history.recorded', entries.length) : t('export.history.unavailable')}</p>
      <button type="button" aria-disabled={loading || undefined} onClick={() => { if (!loading) history.refresh(); }}>{error ? t('export.history.retry') : t('export.history.refresh')}</button></div>
    {error && <p className="export-history-error" role="alert">{t(loaded ? 'export.history.refreshError' : 'export.history.loadError')}</p>}
    {comparison.failed.length > 0 && <div className="export-comparison-recovery">
      <p role="status">{comparison.pending.length ? t('export.history.retryingComparison') : t('export.history.comparisonError')}</p>
      <button type="button" aria-disabled={comparison.pending.length > 0 || undefined} aria-busy={comparison.pending.length > 0 || undefined}
        onClick={() => { if (comparison.retry()) summary.current?.focus({ preventScroll: true }); }}>{t('export.history.retryComparison')}</button>
    </div>}
    {entries.length > 0 && <ul aria-busy={loading}>{entries.map((entry) => {
      const freshness = comparison.pending.includes(entry.format) ? t('export.history.checking')
        : !comparisons[entry.format] ? t('export.history.unknown')
          : comparisons[entry.format] === entry.fingerprint ? t('export.history.matches') : t('export.history.changed');
      return <li key={entry.format}>
        <strong>{entry.format === 'video' ? t('export.history.video')
          : entry.format === 'caption-layer' ? t('activity.captionLayer') : entry.format.toUpperCase()}</strong>
        <time dateTime={entry.preparedAt}>{t('export.history.prepared', { date: formatInterfaceDate(locale, entry.preparedAt, { time: true }) })}</time>
        <span>{retained ? t('export.history.lastLoadedRecord', { status: freshness }) : freshness}</span>
      </li>;
    })}</ul>}
    {loaded && !loading && !error && !entries.length && <p>{t('export.history.empty')}</p>}
  </details>;
}

export function useExportJobComparison(job: ProcessingJob | undefined, project: CaptionProject | undefined, appearance: ReconciledAppearance) {
  const format = job?.type === 'export-caption-layer' ? 'caption-layer' : 'video';
  const receipt = job?.exportContentFingerprint;
  const basis = useMemo(() => {
    try { return receipt && project && project.id === job?.projectId ? comparisonBasis(project, format, appearance) : null; }
    catch { return null; }
  }, [receipt, format, appearance, job?.projectId, project?.id, project?.captions, project?.captionAppearance, project?.media, project?.transcript, project?.transcriptNeedsSync]);
  const comparison = useExportComparisons(`${job?.id || ''}:${project?.id || ''}`, JSON.stringify([[format, basis]]));
  return { ...comparison, basis, value: comparison.values[format] };
}

export function ExportJobFreshness({ job, project, appearance }: { job: ProcessingJob; project?: CaptionProject; appearance: ReconciledAppearance }) {
  const { t } = useI18n();
  const comparison = useExportJobComparison(job, project, appearance);
  const label = useRef<HTMLElement | null>(null);
  const { basis, value } = comparison;
  return <><small ref={label} tabIndex={-1} className="export-job-freshness" role="status">{!job.exportContentFingerprint ? t('export.history.noReceipt')
    : project?.id !== job.projectId ? t('export.history.openProject')
    : !basis ? appearance.status === 'pending' ? t('export.history.checking') : t('export.history.unknown')
    : comparison.failed.length && !comparison.pending.length ? t('export.history.unknown')
    : !value ? t('export.history.checking')
    : value === job.exportContentFingerprint ? t('export.history.matches')
    : t(job.type === 'export-caption-layer' ? 'export.handoff.layerStale' : 'export.history.earlierVideo')}</small>
    {comparison.failed.length > 0 && <button type="button" className="export-comparison-retry"
      aria-disabled={comparison.pending.length > 0 || undefined} aria-busy={comparison.pending.length > 0 || undefined}
      onClick={() => { if (comparison.retry()) label.current?.focus({ preventScroll: true }); }}>{t('export.history.retryComparison')}</button>}
  </>;
}

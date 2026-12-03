import { useCallback, useId, useRef } from 'react';
import type { CaptionProject, ProcessingJob } from '@kcs/shared';
import type { ReconciledAppearance } from '../caption-appearance-reconciliation';
import { useI18n } from '../i18n';
import { useExportJobComparison } from './ExportHistory';
import './CaptionLayerCard.css';

interface Props {
  project: CaptionProject;
  appearance: ReconciledAppearance;
  activeJob?: ProcessingJob;
  completedJob?: ProcessingJob;
  blockedReason: string;
  preparing: boolean;
  cancelling: boolean;
  onCreate(): void;
  onCancel(id: string): void;
}

function fileSize(locale: string, sizeBytes: number) {
  const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte'];
  let amount = sizeBytes;
  let unit = 0;
  while (amount >= 1000 && unit < units.length - 1) {
    amount /= 1000;
    unit += 1;
  }
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 1, style: 'unit', unit: units[unit], unitDisplay: 'short' }).format(amount);
}

export function CaptionLayerCard({ project, appearance, activeJob, completedJob, blockedReason, preparing, cancelling, onCreate, onCancel }: Props) {
  const { locale, t } = useI18n();
  const titleId = useId();
  const reasonId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const action = useRef<HTMLButtonElement | null>(null);
  const trackAction = useCallback((next: HTMLButtonElement | null) => {
    if (!next && action.current === document.activeElement) heading.current?.focus({ preventScroll: true });
    action.current = next;
  }, []);
  const comparison = useExportJobComparison(completedJob, project, appearance);
  const result = completedJob?.resultCaptionLayer;
  const stale = Boolean(comparison.value && comparison.value !== completedJob?.exportContentFingerprint);
  const checking = Boolean(completedJob?.exportContentFingerprint && !comparison.value
    && (appearance.status === 'pending' || comparison.pending.length));
  const unknown = Boolean(result && !comparison.value && !checking);
  const showDownload = !activeJob && !preparing && !stale && !checking && result;
  const stopping = Boolean(activeJob && (cancelling || activeJob.message.toLowerCase().startsWith('cancellation requested')));
  const progress = activeJob?.progress ?? 0;
  const progressLabel = t('export.handoff.layerProgress', { progress });
  const size = result ? fileSize(locale, result.sizeBytes) : '';

  return <section className="caption-layer-card" aria-labelledby={titleId}>
    <h3 id={titleId} ref={heading} tabIndex={-1}>{t('export.handoff.layerTitle')}</h3>
    <p>{t('export.handoff.layerHelp')}</p>
    {activeJob && <div className="caption-layer-progress">
      <progress max={100} value={progress} aria-label={t('activity.progress', { job: t('activity.captionLayer') })}/>
      <p role="status">{progressLabel}</p>
    </div>}
    {showDownload && <>
      <div className="caption-layer-ready"><strong role="status">{t('export.handoff.layerReady', { size })}</strong>
        <a className="caption-layer-action" href={result.url} download={result.filename}>{t('export.handoff.layerDownload')}</a>
      </div>
      <p>{t('export.handoff.layerTrim')}</p>
      <details>
        <summary>{t('export.handoff.layerDetails')}</summary>
        <dl>
          <div><dt>{t('export.workspace.resolution')}</dt><dd>{result.width}×{result.height}</dd></div>
          <div><dt>{t('export.workspace.frameRate')}</dt><dd>{t('export.handoff.layerRate', { rate: result.frameRate.toFixed(result.frameRate % 1 ? 2 : 0) })}</dd></div>
          <div><dt>{t('export.handoff.layerSize')}</dt><dd>{size}</dd></div>
          <div><dt>{t('export.handoff.layerFormatLabel')}</dt><dd>{t('export.handoff.layerFormat')}</dd></div>
        </dl>
      </details>
    </>}
    {!activeJob && !preparing && result && (stale || checking || unknown) && <p role="status">{t(stale ? 'export.handoff.layerStale'
      : checking ? 'export.history.checking' : 'export.history.unknown')}</p>}
    {(activeJob || preparing || !checking) && <button type="button" ref={trackAction} className="caption-layer-action"
      disabled={!activeJob && !preparing && Boolean(blockedReason)}
      aria-disabled={preparing || stopping || undefined} aria-busy={preparing || stopping || undefined}
      aria-describedby={!activeJob && blockedReason ? reasonId : undefined}
      onClick={() => {
        if (activeJob) { if (!stopping) onCancel(activeJob.id); }
        else if (!preparing && !blockedReason) onCreate();
      }}>{t(activeJob ? stopping ? 'activity.stoppingAction' : 'activity.cancel'
        : preparing ? 'export.handoff.layerPreparing' : showDownload ? 'export.handoff.layerCreateAgain' : 'export.handoff.layerCreate')}</button>}
    {!activeJob && !preparing && !checking && blockedReason && <p id={reasonId}>{blockedReason}</p>}
  </section>;
}

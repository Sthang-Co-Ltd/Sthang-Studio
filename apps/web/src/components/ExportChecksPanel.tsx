import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { useI18n } from '../i18n';
import type { CaptionLayoutCheckResult, CaptionSegment } from '@kcs/shared';
import { Check, ChevronLeft, ChevronRight, Info, ListChecks, LoaderCircle, TriangleAlert } from 'lucide-react';
import { groupExportChecks, layoutIssueKey, type ExportCheckIssue, type ExportRepairTarget } from '../export-checks';
import { formatTimestamp } from '../timestamp';
import './export-checks.css';

export type ExportLayoutState = 'unchecked' | 'checking' | 'passed' | 'blocked' | 'stale' | 'error';

interface Props {
  output: string;
  captions: CaptionSegment[];
  issues: ExportCheckIssue[];
  onRepair(target: ExportRepairTarget): void;
  unsaved: boolean;
  saveBlocked: boolean;
  headingRef?: Ref<HTMLHeadingElement>;
  appearancePending?: boolean;
  appearancePrerequisite?: { message: string; actionLabel: string; onRecover(trigger: HTMLButtonElement): void };
  layoutState?: ExportLayoutState;
  layoutMessage?: string;
  unavailableIssues?: CaptionLayoutCheckResult['issues'];
  layoutDisabled?: boolean;
  onCheckLayout?(): void;
  onCancelLayout?(): void;
  supportAction?: ReactNode;
}

const PAGE_SIZE = 8;

function LayoutReason({ raw, localized }: { raw: string; localized?: string }) {
  const { t } = useI18n();
  if (!localized) return <span data-server-text>{raw}</span>;
  return <><span>{localized}</span>{raw && raw !== localized && <details className="layout-diagnostic">
    <summary>{t('activity.details')}</summary><p data-server-text>{raw}</p>
  </details>}</>;
}

export function ExportChecksPanel({ output, captions, issues: findings, onRepair, unsaved, saveBlocked,
  headingRef, appearancePending, appearancePrerequisite,
  layoutState, layoutMessage, unavailableIssues, layoutDisabled, onCheckLayout, onCancelLayout, supportAction }: Props) {
  const { t, tn } = useI18n();
  const [page, setPage] = useState(0);
  const [issuesExpanded, setIssuesExpanded] = useState(false);
  const checkTrigger = useRef<HTMLButtonElement | null>(null);
  const details = useRef<HTMLDetailsElement>(null);
  const { issues, counts } = useMemo(() => groupExportChecks(findings), [findings]);
  const identity = issues.map((issue) => issue.id).join('\0');
  useEffect(() => { setPage(0); }, [identity]);
  const captionsById = useMemo(() => {
    const rows = new Map<string, { caption: typeof captions[number]; index: number; repeated: boolean }>();
    captions.forEach((caption, index) => rows.set(caption.id, { caption, index, repeated: rows.has(caption.id) }));
    return rows;
  }, [captions]);
  const pages = Math.max(1, Math.ceil(issues.length / PAGE_SIZE));
  const currentPage = Math.min(page, pages - 1);
  const visible = issues.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE)
    .map((issue) => ({ ...issue, visibleReasons: issue.reasons.map((text, index) => ({ text, message: issue.reasonMessages?.[index], index }))
      .filter(({ text, index }) => issue.titleIsFirstReason ? index > 0 : text !== issue.title) }));
  const { blockers } = counts;
  const suggestions = issues.length - blockers;
  const blockerSummary = blockers > 0 ? tn('export.checks.blockerCount', blockers) : t('export.checks.noBlockers');
  const breakdown = [
    counts.captions && tn('export.checks.captionChecks', counts.captions),
    counts.words && tn('export.checks.wordChecks', counts.words),
    counts.previousLayout && tn('export.checks.previousLayout', counts.previousLayout),
  ].filter(Boolean).join(' · ');
  // A previous layout describes an older draft. Only current checks can
  // attribute a finding to a caption with its present approval status.
  const includesApproved = useMemo(() => issues.some((issue) => (issue.repair !== 'appearance' || issue.severity === 'blocker')
    && (issue.captionIndex !== undefined ? captions[issue.captionIndex].approved
      : issue.captionIds.some((id) => {
          const row = captionsById.get(id);
          return row && !row.repeated && row.caption.approved;
        }))), [issues, captions, captionsById]);
  useEffect(() => { if (blockers > 0) setIssuesExpanded(true); }, [blockers]);

  useLayoutEffect(() => {
    const trigger = checkTrigger.current;
    if (!trigger || layoutState === 'checking') return;
    checkTrigger.current = null;
    if (layoutState !== 'blocked' || document.activeElement !== trigger) return;
    const workbench = trigger.closest('.editor-workbench');
    const preview = workbench?.querySelector('.stage-column');
    if (!workbench || !preview || getComputedStyle(preview).position !== 'sticky') return;
    const box = trigger.getBoundingClientRect();
    if (!trigger.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))) return;

    // Only the explicit check that still owns focus can bring its result into view.
    if (!issuesExpanded || currentPage !== 0) {
      checkTrigger.current = trigger;
      setIssuesExpanded(true);
      setPage(0);
      return;
    }
    const title = details.current?.querySelector<HTMLElement>('[data-severity="blocker"] .export-check-title strong');
    if (!title) return;
    title.focus({ preventScroll: true });
    workbench.scrollBy({ top: title.getBoundingClientRect().top - preview.getBoundingClientRect().bottom - 12, behavior: 'instant' });
  }, [layoutState, issuesExpanded, currentPage]);

  const changePage = (next: number) => {
    setPage(next);
    document.getElementById('export-checks-heading')?.focus();
  };

  return <section className="export-checks" aria-labelledby="export-checks-heading">
    <div className="export-checks-head">
      <h3 id="export-checks-heading" ref={headingRef} tabIndex={-1} aria-describedby="export-check-summary">
        <ListChecks size={17}/>{t('export.checks.title')}
      </h3>
      <div id="export-check-summary" className="export-check-summary" role="status" aria-atomic="true">
        <p>{suggestions > 0
          ? t('export.checks.countsWithSuggestions', { output, blockers: blockerSummary, suggestions: tn('export.checks.suggestionCount', suggestions) })
          : t('export.checks.counts', { output, blockers: blockerSummary })}</p>
        {breakdown && <p>{breakdown}</p>}
        {includesApproved && <p>{t('export.checks.includesApproved')}</p>}
      </div>
      {supportAction}
    </div>

    {saveBlocked ? <p className="export-check-save" role="status"><TriangleAlert size={16}/>{t('export.checks.savedConflict')}</p>
      : unsaved && <p className="export-check-save" role="status">{t('export.checks.unsaved')}</p>}

    {appearancePending && <p className="export-check-save" role="status"><LoaderCircle className="spin" size={16}/>{t('export.checks.appearanceLoading')}</p>}
    {appearancePrerequisite && <div className="export-layout-check error export-appearance-prerequisite" role="alert">
      <div><strong><TriangleAlert size={16}/>{t('export.checks.appearanceAttention')}</strong><span>{t('export.checks.withSrtAvailable', { message: appearancePrerequisite.message })}</span></div>
      <button type="button" onClick={(event) => appearancePrerequisite.onRecover(event.currentTarget)}>{appearancePrerequisite.actionLabel}</button>
    </div>}

    {onCheckLayout && <div className={`export-layout-check ${layoutState || 'unchecked'}`}
      onBlurCapture={() => { checkTrigger.current = null; }}>
      <div role={unavailableIssues?.length ? undefined : 'status'}>
        <strong role={unavailableIssues?.length ? 'status' : undefined}>{layoutState === 'passed' ? <><Check size={15}/>{t('export.checks.layoutPassed')}</>
          : layoutState === 'checking' ? <><LoaderCircle className="spin" size={15}/>{t('export.checks.layoutChecking')}</>
            : layoutState === 'stale' ? t('export.checks.layoutStale')
              : layoutState === 'blocked' ? t('export.checks.layoutBlocked')
                : layoutState === 'error' ? t('export.checks.layoutError')
                  : t('export.checks.layoutOptional')}</strong>
        {unavailableIssues?.length && !layoutMessage ? unavailableIssues.map((issue, index) => {
          const key = layoutIssueKey(issue);
          return <div key={index}><LayoutReason raw={issue.message} localized={key && t(key)}/></div>;
        }) : <span data-server-text={layoutState === 'error' && Boolean(layoutMessage) || undefined}>{layoutMessage || (layoutState === 'passed'
          ? t('export.checks.layoutPassedHelp')
          : layoutState === 'unchecked' || !layoutState ? t('export.checks.layoutUncheckedHelp')
            : t('export.checks.layoutHelp'))}</span>}
      </div>
      {layoutState === 'checking'
        ? <button type="button" onClick={onCancelLayout}>{t('export.checks.cancelCheck')}</button>
        : <button type="button" disabled={layoutDisabled} onClick={(event) => {
          checkTrigger.current = event.currentTarget;
          onCheckLayout();
        }}>{layoutState === 'unchecked' ? t('export.checks.checkLayout') : t('export.checks.recheckLayout')}</button>}
    </div>}

    {issues.length > 0 && <details ref={details} className="export-check-details" open={issuesExpanded} onToggle={(event) => setIssuesExpanded(event.currentTarget.open)}>
      <summary>{blockers > 0 ? t('export.checks.expandBlockers') : t('export.checks.expandSuggestions')}</summary>
      <ol className="export-check-list" aria-label={t('export.checks.issuesLabel')} start={currentPage * PAGE_SIZE + 1}>
        {visible.map((issue) => <li key={issue.id} className="export-check-item" data-severity={issue.severity}>
          <div className="export-check-title">
            <strong tabIndex={-1}>{issue.titleMessage ? t(issue.titleMessage.key, issue.titleMessage.params) : issue.title}</strong>
            <span>{issue.severity === 'blocker'
              ? <><TriangleAlert size={14} aria-hidden="true"/>{t('export.checks.blocks')}</>
              : <><Info size={14} aria-hidden="true"/>{t('export.checks.suggestion')}</>}</span>
          </div>
          {issue.visibleReasons.length > 0 && <ul className="export-check-reasons">{issue.visibleReasons.map(({ text, message, index }) => <li key={index}>{issue.id.startsWith('layout:') && index === 0
            ? <LayoutReason raw={text} localized={message && t(message.key, message.params)}/>
            : message ? t(message.key, message.params) : text}</li>)}</ul>}
          <p className="export-check-remedy">{issue.remedyMessage ? t(issue.remedyMessage.key, issue.remedyMessage.params) : issue.remedy}</p>
          {issue.captionIds.length > 1 && <p className="export-check-group">{t('export.checks.group')}</p>}
          {Array.from(new Set(issue.captionIds)).map((id) => {
            const row = captionsById.get(id);
            const match = issue.captionIndex === undefined ? row
              : { caption: captions[issue.captionIndex], index: issue.captionIndex };
            if (!match) return null;
            // Repair navigation is ID-based. A legacy duplicate must never
            // send the user to another row while naming an exact position.
            if (row?.repeated) return <div className="export-check-caption" key={id}>
              <div>{issue.captionIndex !== undefined && <strong>{t('export.checks.caption', { position: issue.captionIndex + 1 })}
                <small>{formatTimestamp(match.caption.startMs)} – {formatTimestamp(match.caption.endMs)}</small></strong>}
                <p>{t('export.checks.duplicateId')}</p></div>
              <button type="button" onClick={() => onRepair({ kind: 'caption' })}>{t('export.checks.reviewCaptions')}</button>
            </div>;
            return <div className="export-check-caption" key={id}>
              <div><strong>{t('export.checks.caption', { position: match.index + 1 })}<small>{formatTimestamp(match.caption.startMs)} – {formatTimestamp(match.caption.endMs)}</small></strong>
                <p lang={/\p{Script=Khmer}/u.test(match.caption.text) ? 'km' : undefined}>{match.caption.text || t('export.checks.emptyCaption')}</p></div>
              <button type="button" onClick={() => onRepair({ kind: issue.repair, captionId: id })}>{t('export.checks.goToCaption', { position: match.index + 1 })}</button>
            </div>;
          })}
          {issue.captionIds.length === 0 && <button className="export-check-global-action" type="button" onClick={() => onRepair({ kind: issue.repair, focus: issue.id === 'font' ? 'font' : undefined })}>{issue.id === 'font' ? t('export.checks.chooseFont') : issue.repair === 'appearance' ? t('export.checks.reviewAppearance') : t('export.checks.reviewCaptions')}</button>}
        </li>)}
      </ol>
      {pages > 1 && <nav className="export-check-pages" aria-label={t('export.checks.pagesLabel')}>
        <button type="button" disabled={currentPage === 0} onClick={() => changePage(currentPage - 1)}><ChevronLeft size={15}/>{t('export.checks.previous')}</button>
        <span aria-live="polite">{t('export.checks.pageRange', { start: currentPage * PAGE_SIZE + 1, end: Math.min((currentPage + 1) * PAGE_SIZE, issues.length), total: issues.length })}</span>
        <button type="button" disabled={currentPage === pages - 1} onClick={() => changePage(currentPage + 1)}>{t('export.checks.next')}<ChevronRight size={15}/></button>
      </nav>}
    </details>}
  </section>;
}

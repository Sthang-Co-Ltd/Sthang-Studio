import {
  captionFileBlockers, captionRenderTime, compileHighlightPlan, hasWordTimingEvidence, highlightAttention, resolveCaptionWordTiming, resolveWordExport,
  type CaptionLayoutCheckResult, type CaptionAppearance, type CaptionFileFormat, type CaptionSegment,
} from '@kcs/shared';
import type { ReviewIssue } from './review';
import { translate } from './i18n/translate';
import type { MessageKey, MessageParams } from './i18n/types';

export function layoutIssueKey(issue: CaptionLayoutCheckResult['issues'][number]): MessageKey | undefined {
  switch (issue.code) {
    case 'no-visible-captions': return 'export.layoutIssue.noVisible';
    case 'renderer-unavailable': return 'export.layoutIssue.rendererUnavailable';
    case 'font-unavailable': return 'export.layoutIssue.fontUnavailable';
    case 'layout-unverified': return 'export.layoutIssue.unverified';
    case 'caption-overflow':
      if (issue.captionIds.length === 0) return 'export.layoutIssue.projectOverflow';
      return issue.captionIds.length === 1 ? 'export.layoutIssue.oneOverflow' : 'export.layoutIssue.groupOverflow';
  }
}

export type ExportRepairKind = 'caption' | 'timing' | 'word-timing' | 'appearance';

export interface ExportRepairTarget {
  kind: ExportRepairKind;
  captionId?: string;
  focus?: 'font';
}

interface ExportCheckMessage {
  key: MessageKey;
  params?: MessageParams;
}

export interface ExportCheckIssue {
  id: string;
  severity: 'blocker' | 'advisory';
  title: string;
  reasons: string[];
  titleIsFirstReason?: boolean;
  remedy: string;
  titleMessage?: ExportCheckMessage;
  reasonMessages?: (ExportCheckMessage | undefined)[];
  remedyMessage?: ExportCheckMessage;
  captionIds: string[];
  /** Disambiguates individual file and word checks in legacy drafts with repeated IDs. */
  captionIndex?: number;
  repair: ExportRepairKind;
}

function english(key: MessageKey) {
  return translate('en', key);
}

/** Count the actionable rows, never their individual reasons or every member
 * of an overlap. Keep the underlying checks intact for export admission. */
export function groupExportChecks(findings: readonly ExportCheckIssue[]) {
  const blockers: ExportCheckIssue[] = [];
  const suggestions: ExportCheckIssue[] = [];
  const counts = { blockers: 0, captions: 0, words: 0, previousLayout: 0 };
  // File validation precedes readiness in buildExportCaptionIssues. A corrupt
  // track can fail both. Keep both explanations on its one required repair.
  const wordBlockers = new Map<string | number, number>();
  for (const finding of findings) {
    if (finding.repair === 'word-timing' && finding.captionIds.length === 1) {
      const row = finding.captionIndex ?? finding.captionIds[0];
      const index = wordBlockers.get(row);
      if (finding.id.startsWith('file:')) wordBlockers.set(row, blockers.length);
      else if (index !== undefined) {
        const blocker = blockers[index];
        const reasons = [...blocker.reasons];
        const reasonMessages = reasons.map((_, i) => blocker.reasonMessages?.[i]);
        for (const [i, reason] of finding.reasons.entries()) {
          // The serializer can already include the resolver's exact diagnostic.
          if (reasons.some((text) => text.endsWith(reason))) continue;
          reasons.push(reason);
          reasonMessages.push(finding.reasonMessages?.[i]);
        }
        blockers[index] = { ...finding, id: blocker.id, severity: 'blocker', reasons, reasonMessages };
        wordBlockers.delete(row);
        continue;
      }
    }
    if (finding.severity === 'blocker') {
      blockers.push(finding);
      counts.blockers++;
      continue;
    }
    suggestions.push(finding);
    if (finding.repair === 'word-timing') counts.words++;
    else if (finding.repair === 'appearance') counts.previousLayout++;
    else counts.captions++;
  }
  // A previous layout can have an entire page of advice. Current blockers go first.
  return { issues: blockers.concat(suggestions), counts };
}

/** Match validateStyledCaptionTiming for both MP4 and transparent caption layers. */
export function videoTimingCollapses(caption: CaptionSegment) {
  return Boolean(caption.text.trim()) && captionRenderTime(caption.endMs) <= captionRenderTime(caption.startMs);
}

/** Reuse the editor's QA and word-readiness authorities; no native rendering here. */
export function buildExportCaptionIssues(input: {
  captions: CaptionSegment[];
  reviewIssues: ReviewIssue[];
  format: 'video' | CaptionFileFormat;
  appearance: CaptionAppearance;
  durationMs?: number;
}): ExportCheckIssue[] {
  const { captions, reviewIssues, format, appearance, durationMs } = input;
  const issues: ExportCheckIssue[] = [];
  const indices = new Map(captions.map((caption, index) => [caption.id, index]));
  const repeatedIds = indices.size !== captions.length;
  const blockedText = new Set<string>();
  const blockedTiming = new Set<string>();
  // A blank row among usable captions is optional for video. With no
  // visible text at all, the existing Render action needs one repair.
  if (!captions.length || format === 'video' && !captions.some(caption => caption.text.trim())) {
    for (const caption of captions) blockedText.add(caption.id);
    issues.push({ id: 'caption-required', severity: 'blocker', repair: 'caption',
      captionIds: captions.length ? [captions[0].id] : [], ...(repeatedIds ? { captionIndex: 0 } : {}),
      title: english('export.issue.captionRequired'), titleMessage: { key: 'export.issue.captionRequired' }, reasons: [],
      remedy: english('export.issue.addText'), remedyMessage: { key: 'export.issue.addText' } });
    if (!captions.length) return issues;
  }
  if (format === 'video') {
    for (const [index, caption] of captions.entries()) {
      if (!videoTimingCollapses(caption)) continue;
      blockedTiming.add(caption.id);
      issues.push({ id: `video-timing:${index}:${caption.id}`, severity: 'blocker', repair: 'timing',
        captionIds: [caption.id], ...(repeatedIds ? { captionIndex: index } : {}),
        title: english('export.issue.timing'), titleMessage: { key: 'export.issue.timing' },
        reasons: [english('export.issue.videoTiming')], reasonMessages: [{ key: 'export.issue.videoTiming' }],
        remedy: english('export.issue.videoTimingRemedy'), remedyMessage: { key: 'export.issue.videoTimingRemedy' } });
    }
  } else {
    // Caption-file validation is stricter than the editorial QA profile. These
    // findings describe the existing serializer's rejection, not a new QA gate.
    for (const [index, issue] of captionFileBlockers({ captions, appearance,
      durationMs: durationMs && Number.isFinite(durationMs) && durationMs > 0 ? durationMs : undefined }, format).entries()) {
      const caption = issue.captionIndex === null ? undefined : captions[issue.captionIndex];
      if (caption && issue.field === 'text') blockedText.add(caption.id);
      if (caption && issue.field === 'timing') blockedTiming.add(caption.id);
      const timing = issue.field === 'timing' || issue.field === 'word-timing';
      const title = timing ? 'export.issue.timing' : !caption ? 'export.issue.dataLimit'
        : caption.text.trim() ? 'export.issue.text' : 'export.issue.empty';
      const remedy = timing ? 'export.issue.timingRemedy'
        : 'export.issue.textRemedy';
      issues.push({ id: `file:${caption?.id || 'project'}:${issue.field}:${index}`, severity: 'blocker',
        ...(repeatedIds && issue.captionIndex !== null ? { captionIndex: issue.captionIndex } : {}),
        title: english(title), titleMessage: { key: title }, reasons: [issue.message],
        remedy: english(remedy), remedyMessage: { key: remedy },
        captionIds: caption ? [caption.id] : [], repair: issue.field === 'word-timing' ? 'word-timing' : timing ? 'timing' : 'caption' });
    }
  }

  // Review groups reasons by ID. Locate the actual adjacent rows before
  // offering an overlap repair, even in older projects that reuse an ID.
  const overlaps = new Set(reviewIssues.filter(issue => issue.severity !== 'info'
    && issue.reasons.some(reason => reason.code === 'overlap')).map(issue => issue.captionId));
  if (overlaps.size) for (let index = 1; index < captions.length; index++) {
    const previous = captions[index - 1];
    const current = captions[index];
    if (!overlaps.has(current.id) || current.startMs >= previous.endMs) continue;
    issues.push({ id: `overlap:${previous.id}:${current.id}${repeatedIds ? ':' + index : ''}`, severity: 'advisory',
      title: english('export.issue.overlap'), titleMessage: { key: 'export.issue.overlap' },
      reasons: [english('export.issue.overlapReason')], reasonMessages: [{ key: 'export.issue.overlapReason' }],
      remedy: english('export.issue.overlapRemedy'), remedyMessage: { key: 'export.issue.overlapRemedy' },
      captionIds: [previous.id, current.id], repair: 'timing' });
  }
  for (const issue of reviewIssues) {
    if (!indices.has(issue.captionId) || issue.severity === 'info') continue;
    // A required correction isn't also an optional suggestion. Keep
    // independent reasons (e.g. a late caption can also be hard to read).
    const reasons = issue.reasons.filter(({ code }) => {
      if (code === 'overlap') return false;
      if (code === 'empty') return !blockedText.has(issue.captionId);
      if (format === 'video' && code === 'too-short') return !blockedTiming.has(issue.captionId);
      if (format !== 'video' && (code === 'starts-before-media' || code === 'ends-after-media')) return !blockedTiming.has(issue.captionId);
      return true;
    });
    // An issue inherits its highest severity. Removing that reason must not
    // promote informational flags into stand-alone export suggestions.
    if (!reasons.some(({ code }) => code !== 'small-gap' && code !== 'mixed-language' && code !== 'name-or-number')) continue;
    const reasonMessages = reasons.map(({ code, label, params }) => {
      const key = `review.reason.${code}.label` as const;
      return translate('en', key, params) === label ? { key, params } : undefined;
    });
    issues.push({ id: `review:${issue.captionId}`, severity: 'advisory', title: reasons[0].label,
      titleMessage: reasonMessages[0], reasons: reasons.map(({ label }) => label), reasonMessages,
      titleIsFirstReason: true, remedy: english('export.issue.listenRemedy'), remedyMessage: { key: 'export.issue.listenRemedy' },
      captionIds: [issue.captionId], repair: 'caption' });
  }

  const needsWords = format === 'word-srt' || format === 'word-vtt';
  const showsWords = needsWords || format === 'bundle' || ((format === 'video' || format === 'ass') && appearance.highlightMode === 'word');
  if (showsWords) {
    for (const [index, caption] of captions.entries()) {
      if (!caption.text.trim()) continue;
      const strict = needsWords || format === 'bundle';
      const wordExport = strict ? resolveWordExport(caption) : null;
      if (wordExport ? wordExport.ready : highlightAttention(caption) !== 'needs-attention') continue;
      const marked = hasWordTimingEvidence(caption.wordTiming);
      const plan = marked && !strict ? compileHighlightPlan(caption, 'measured-and-manual') : null;
      const externalReason = wordExport && !wordExport.ready ? wordExport.reason : marked ? undefined : resolveCaptionWordTiming(caption).reason;
      const reasonKey = marked ? 'export.issue.unusableWords' : 'export.issue.missingWords';
      const reason = wordExport && !wordExport.ready ? wordExport.reason : externalReason || english(reasonKey);
      const consequence = needsWords ? 'export.issue.wordFilesRequireTiming'
        : format === 'bundle' ? 'export.issue.kitOmitsWordFiles'
          : plan?.coverage === 'partial' ? 'export.issue.somePlainWords'
            : plan ? 'export.issue.normalColor'
              : 'export.issue.plainWithoutHighlight';
      issues.push({ id: repeatedIds ? `words:${index}:${caption.id}` : `words:${caption.id}`, severity: needsWords ? 'blocker' : 'advisory',
        ...(repeatedIds ? { captionIndex: index } : {}),
        title: english('export.issue.wordTiming'), titleMessage: { key: 'export.issue.wordTiming' },
        reasons: plan ? [english(consequence)] : [reason, english(consequence)],
        reasonMessages: plan ? [{ key: consequence }] : [externalReason !== undefined ? undefined : { key: reasonKey }, { key: consequence }],
        remedy: english('export.issue.wordTimingRemedy'), remedyMessage: { key: 'export.issue.wordTimingRemedy' },
        captionIds: [caption.id], repair: 'word-timing' });
    }
  }
  return issues.sort((a, b) => Number(b.severity === 'blocker') - Number(a.severity === 'blocker')
    || (a.captionIndex ?? indices.get(a.captionIds[0]) ?? -1) - (b.captionIndex ?? indices.get(b.captionIds[0]) ?? -1)
    || a.id.localeCompare(b.id));
}

/** The complete draft, including word timing, owns a native check. */
export function exportLayoutKey(input: {
  projectId: string;
  media: { filename: string; size: number };
  captions: CaptionSegment[];
  appearance: CaptionAppearance;
  resolution: string;
  fontRevision: number;
  capabilityRevision: number;
}) {
  return JSON.stringify([input.projectId, input.media.filename, input.media.size, input.captions,
    input.appearance, input.resolution, input.fontRevision, input.capabilityRevision]);
}

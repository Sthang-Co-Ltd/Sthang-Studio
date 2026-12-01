import type { CaptionSegment, QaProfileId, QaProfileSettings } from '@kcs/shared';

export type ReviewSeverity = 'info' | 'warning' | 'error';
export type ReviewReasonCode = 'empty' | 'timing-estimated' | 'timing-listen' | 'too-short' | 'too-long' | 'fast-reading'
  | 'long-line' | 'too-many-lines' | 'mixed-language' | 'name-or-number' | 'extra-spaces' | 'key-term-alias'
  | 'overlap' | 'small-gap' | 'duplicate' | 'starts-before-media' | 'ends-after-media';

export interface ReviewReason {
  code: ReviewReasonCode;
  label: string;
  hint: string;
  params: Record<string, string | number>;
}

export interface ReviewIssue {
  captionId: string;
  severity: ReviewSeverity;
  reasons: ReviewReason[];
}

export const QA_PROFILES: Record<Exclude<QaProfileId, 'custom'>, QaProfileSettings> = {
  'khmer-tiktok-fast': {
    id: 'khmer-tiktok-fast',
    name: 'Khmer TikTok: Fast',
    description: 'Punchy single-line captions for rapid short-form delivery.',
    maxCps: 25,
    maxCharsPerLine: 26,
    maxLines: 1,
    minDurationMs: 220,
    maxDurationMs: 3000,
    minGapMs: 35,
    leadInMs: 60,
    leadOutMs: 90,
    snapToleranceMs: 150,
  },
  'khmer-tiktok-comfortable': {
    id: 'khmer-tiktok-comfortable',
    name: 'Khmer TikTok: Comfortable',
    description: 'Balanced reading rhythm with slightly longer display time.',
    maxCps: 20,
    maxCharsPerLine: 32,
    maxLines: 2,
    minDurationMs: 380,
    maxDurationMs: 3800,
    minGapMs: 45,
    leadInMs: 80,
    leadOutMs: 120,
    snapToleranceMs: 180,
  },
  'capcut-srt': {
    id: 'capcut-srt',
    name: 'CapCut SRT',
    description: 'Practical sidecar-subtitle limits for CapCut handoff.',
    maxCps: 22,
    maxCharsPerLine: 42,
    maxLines: 2,
    minDurationMs: 320,
    maxDurationMs: 4500,
    minGapMs: 40,
    leadInMs: 70,
    leadOutMs: 100,
    snapToleranceMs: 160,
  },
  accessibility: {
    id: 'accessibility',
    name: 'Accessibility',
    description: 'Slower, more readable captions with conservative limits.',
    maxCps: 15,
    maxCharsPerLine: 37,
    maxLines: 2,
    minDurationMs: 750,
    maxDurationMs: 6000,
    minGapMs: 80,
    leadInMs: 120,
    leadOutMs: 180,
    snapToleranceMs: 220,
  },
};

export function resolveQaProfile(id: QaProfileId | undefined, custom?: Partial<QaProfileSettings>): QaProfileSettings {
  if (id === 'custom') {
    const base = QA_PROFILES['khmer-tiktok-comfortable'];
    return {
      ...base,
      ...custom,
      id: 'custom',
      name: custom?.name || 'Custom QA',
      description: custom?.description || 'Your own subtitle quality thresholds.',
    };
  }
  const key: Exclude<QaProfileId, 'custom'> = id || 'khmer-tiktok-comfortable';
  return QA_PROFILES[key];
}

const hasKhmer = (value: string) => /\p{Script=Khmer}/u.test(value);
const hasLatin = (value: string) => /[A-Za-z]/.test(value);
// Initialize on first use, not at module import; empty projects need no segmenter.
let graphemes: Intl.Segmenter | undefined;
// Printable ASCII has one grapheme per character. Leave the first character
// of a trailing ASCII run to ICU: it can still join a preceding Unicode Prepend.
function graphemeLength(value: string, counts: Map<string, number>) {
  let tail = value.length;
  while (tail > 0) {
    const code = value.charCodeAt(tail - 1);
    if (code < 32 || code > 126) break;
    tail--;
  }
  if (!tail) return value.length;
  const end = Math.min(tail + 1, value.length);
  const prefix = value.slice(0, end);
  let length = counts.get(prefix);
  if (length === undefined) {
    length = 0;
    for (const _ of (graphemes ??= new Intl.Segmenter('km', { granularity: 'grapheme' })).segment(prefix)) length++;
    // One analysis pass can share repeated lines without retaining project text.
    if (counts.size >= 512) counts.clear();
    counts.set(prefix, length);
  }
  return length + value.length - end;
}

interface CaptionTextMetrics {
  text: string;
  compactLength: number;
  longestLine: number;
  lineCount: number;
}
// Repeated local edits retain the other caption objects. Cache only their text
// measurements, never QA decisions; timing, metadata and neighbors remain fresh.
// Weak ownership releases private text with its caption, and the text comparison
// also protects callers that deliberately mutate an existing object in place.
const captionTextMetrics = new WeakMap<CaptionSegment, CaptionTextMetrics>();
function textMetrics(caption: CaptionSegment, counts: Map<string, number>): CaptionTextMetrics {
  const known = captionTextMetrics.get(caption);
  if (known?.text === caption.text) return known;
  const lines = caption.text.split(/\r?\n/);
  const metrics = {
    text: caption.text,
    compactLength: graphemeLength(caption.text.trim().replace(/\s+/g, ''), counts),
    longestLine: Math.max(0, ...lines.map((line) => graphemeLength(line, counts))),
    lineCount: lines.length,
  };
  captionTextMetrics.set(caption, metrics);
  return metrics;
}

function vocabularyAliases(lines: string[]) {
  return lines.flatMap((line) => {
    const parts = line.split('|').map((x) => x.trim()).filter(Boolean);
    return parts.slice(1).map((alias) => ({ canonical: parts[0], alias }));
  });
}

interface ReviewFinding {
  issue: ReviewIssue;
  legacyKeys: Set<string>;
}

const severityRank: Record<ReviewSeverity, number> = { error: 0, warning: 1, info: 2 };
const durationLabel = (ms: number) => (ms / 1000).toFixed(1);
const secondsLabel = (ms: number) => `${durationLabel(ms)}s`;

function addReason(target: Map<string, ReviewFinding>, captionId: string, severity: ReviewSeverity, legacyKey: string, reason: ReviewReason) {
  const existing = target.get(captionId);
  if (!existing) {
    target.set(captionId, { issue: { captionId, severity, reasons: [reason] }, legacyKeys: new Set([legacyKey]) });
    return;
  }
  // Duplicate caption IDs can share a label while reporting different measurements.
  if (!existing.legacyKeys.has(legacyKey)) {
    existing.legacyKeys.add(legacyKey);
    existing.issue.reasons.push(reason);
  }
  if (severityRank[severity] < severityRank[existing.issue.severity]) existing.issue.severity = severity;
}

export function analyzeCaptions(
  captions: CaptionSegment[],
  vocabularyLines: string[],
  settings: QaProfileSettings = QA_PROFILES['khmer-tiktok-comfortable'],
  mediaDurationMs?: number,
): ReviewIssue[] {
  const issues = new Map<string, ReviewFinding>();
  const firstIndex = new Map<string, number>();
  const aliases = vocabularyAliases(vocabularyLines);
  const counts = new Map<string, number>();

  captions.forEach((caption, index) => {
    // Keep findIndex's first-occurrence ordering even for duplicate IDs.
    if (!firstIndex.has(caption.id)) firstIndex.set(caption.id, index);
    const text = caption.text.trim();
    const durationMs = caption.endMs - caption.startMs;
    const durationSeconds = Math.max(0.05, durationMs / 1000);
    const metrics = textMetrics(caption, counts);
    const cps = metrics.compactLength / durationSeconds;
    const longestLine = metrics.longestLine;

    if (!text) addReason(issues, caption.id, 'error', 'Empty caption', {
      code: 'empty', label: 'No text', hint: 'Type the words, or delete this caption.',
      params: {},
    });
    if (caption.timingQuality === 'low' || caption.timingSource === 'interpolated') {
      addReason(issues, caption.id, 'error', 'Weak/interpolated timing', {
        code: 'timing-estimated', label: 'Timing may be off', hint: 'Play it and check that the caption matches the voice.',
        params: {},
      });
    } else if (!caption.approved && (caption.timingQuality === 'medium' || caption.timingSource === 'stt-split')) {
      addReason(issues, caption.id, 'warning', 'Timing deserves a quick listen', {
        code: 'timing-listen', label: 'Listen to check timing', hint: 'The timing is probably right. Play it once to confirm.',
        params: {},
      });
    }
    if (durationMs < settings.minDurationMs) addReason(issues, caption.id, 'warning', `Shorter than ${settings.minDurationMs} ms`, {
      code: 'too-short', label: 'Very short', hint: `Shown for ${secondsLabel(durationMs)} (minimum: ${secondsLabel(settings.minDurationMs)}). Consider making it longer.`,
      params: { duration: durationLabel(durationMs), min: durationLabel(settings.minDurationMs) },
    });
    if (durationMs > settings.maxDurationMs) addReason(issues, caption.id, 'warning', `Longer than ${(settings.maxDurationMs / 1000).toFixed(1)} seconds`, {
      code: 'too-long', label: 'Shown too long', hint: `Shown for ${secondsLabel(durationMs)} (maximum: ${secondsLabel(settings.maxDurationMs)}). Consider splitting it.`,
      params: { duration: durationLabel(durationMs), max: durationLabel(settings.maxDurationMs) },
    });
    if (cps > settings.maxCps) addReason(issues, caption.id, 'warning', `Fast reading speed (${Math.round(cps)} chars/s; target ≤ ${settings.maxCps})`, {
      code: 'fast-reading', label: 'Too fast to read', hint: `About ${Math.round(cps)} characters per second (target: ${settings.maxCps} or fewer). Viewers may not finish reading it.`,
      params: { cps: Math.round(cps), max: settings.maxCps },
    });
    if (longestLine > settings.maxCharsPerLine) addReason(issues, caption.id, 'warning', `Line is ${longestLine} characters; target ≤ ${settings.maxCharsPerLine}`, {
      code: 'long-line', label: 'Long line', hint: `This line has ${longestLine} characters (target: ${settings.maxCharsPerLine} or fewer).`,
      params: { length: longestLine, max: settings.maxCharsPerLine },
    });
    if (metrics.lineCount > settings.maxLines) addReason(issues, caption.id, 'warning', `${metrics.lineCount} lines; target ≤ ${settings.maxLines}`, {
      code: 'too-many-lines', label: 'Too many lines', hint: `${metrics.lineCount} lines (target: ${settings.maxLines} or fewer).`,
      params: { count: metrics.lineCount, max: settings.maxLines },
    });
    if (hasKhmer(text) && hasLatin(text) && !caption.approved) addReason(issues, caption.id, 'info', 'Khmer + English entity check', {
      code: 'mixed-language', label: 'Check English words', hint: 'Khmer and English are mixed. Check that names and English words are spelled right.',
      params: {},
    });
    if (!caption.approved && /\b(?:GPT|AI|API|LLM|[A-Z]{2,}|[A-Za-z]+[- ]?\d|\d+(?:\.\d+)+)\b/.test(text)) {
      addReason(issues, caption.id, 'info', 'Name, acronym or version number', {
        code: 'name-or-number', label: 'Check names and numbers', hint: 'Contains a name, brand or number. Check that it is exact.',
        params: {},
      });
    }
    if (/\s{2,}/.test(text)) addReason(issues, caption.id, 'warning', 'Repeated spaces', {
      code: 'extra-spaces', label: 'Extra spaces', hint: 'Remove extra spaces.',
      params: {},
    });

    for (const { canonical, alias } of aliases) {
      if (alias && text.includes(alias) && alias !== canonical) {
        addReason(issues, caption.id, 'error', `Alias “${alias}” should probably display as “${canonical}”`, {
          code: 'key-term-alias', label: `Use “${canonical}” for “${alias}”`, hint: `Your key terms say “${alias}” should be written “${canonical}”.`,
          params: { canonical, alias },
        });
      }
    }

    const previous = captions[index - 1];
    if (previous && caption.startMs < previous.endMs) addReason(issues, caption.id, 'error', 'Overlaps the previous caption', {
      code: 'overlap', label: 'Overlaps previous', hint: 'It starts before the previous caption ends.',
      params: {},
    });
    if (previous) {
      const gap = caption.startMs - previous.endMs;
      if (gap >= 0 && gap < settings.minGapMs) addReason(issues, caption.id, 'info', `Gap is ${gap} ms; QA target is ${settings.minGapMs} ms`, {
        code: 'small-gap', label: 'Tiny gap', hint: `Starts only ${gap} ms after the previous caption (target: at least ${settings.minGapMs} ms).`,
        params: { gap, min: settings.minGapMs },
      });
      if (previous.text.trim() === text && text) addReason(issues, caption.id, 'warning', 'Duplicates the previous caption', {
        code: 'duplicate', label: 'Same as previous', hint: 'Matches the previous caption. Delete one or merge them.',
        params: {},
      });
    }
    if (caption.startMs < 0) addReason(issues, caption.id, 'error', 'Starts before the media', {
      code: 'starts-before-media', label: 'Starts before the video', hint: 'Move the start to 00:00.000 or later.',
      params: {},
    });
    if (mediaDurationMs && caption.endMs > mediaDurationMs + 20) addReason(issues, caption.id, 'error', 'Ends after the media', {
      code: 'ends-after-media', label: 'Ends after the video', hint: 'Move the end earlier so it stays inside the video.',
      params: {},
    });
  });

  return [...issues.values()].map(({ issue }) => issue).sort((a, b) => {
    const severity = severityRank[a.severity] - severityRank[b.severity];
    if (severity) return severity;
    return (firstIndex.get(a.captionId) ?? -1) - (firstIndex.get(b.captionId) ?? -1);
  });
}

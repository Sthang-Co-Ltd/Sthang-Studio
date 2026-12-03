import type { CaptionProject } from './index.js';
import { createCaptionData, serializeCaptionFile, type CaptionFileFormat } from './caption-interchange.js';
import { isVideoProject, normalizeCaptionAppearance } from './caption-settings.js';
import { compileHighlightPlan, hasWordTimingEvidence, hydrateCaptionWordTimings, resolveCaptionWordTiming } from './word-timing.js';

export type ExportEvidenceFormat = CaptionFileFormat | 'video' | 'caption-layer';
export interface ExportEvidence {
  version: 1;
  format: ExportEvidenceFormat;
  fingerprint: string;
  preparedAt: string;
}

export const EXPORT_HISTORY_WITH_TIMELINE = 'application/vnd.sthang.export-history+json';
export interface CaptionHandoffTimeline {
  projectId: string;
  media: Pick<CaptionProject['media'], 'filename' | 'size' | 'mimeType'>;
  durationMs?: number;
}

/** Only a project with a recorded bound can extend it to the probed video end. */
export function captionFileDurationMs(project: CaptionProject, videoDurationMs?: number): number | undefined {
  const positiveMs = (ms: unknown) => typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : 0;
  const recorded = Math.max(positiveMs(project.transcript?.timing?.audioDurationMs),
    positiveMs('durationMs' in project.media ? project.media.durationMs : undefined));
  if (!recorded) return undefined;
  return isVideoProject(project) ? Math.max(recorded, positiveMs(videoDurationMs)) : recorded;
}

/** Omit the duration to use the project's recorded bound. A resolved null means the serializer has no bound. */
export function exportContentBasis(project: CaptionProject, format: ExportEvidenceFormat, durationMs: number | null = captionFileDurationMs(project) ?? null): string {
  const hydrated = hydrateCaptionWordTimings(project);
  const appearance = normalizeCaptionAppearance(project.captionAppearance);
  const input = { captions: hydrated.captions, appearance, durationMs: durationMs ?? undefined };
  let content: unknown;
  if (['srt', 'vtt', 'ttml', 'word-srt', 'word-vtt', 'data'].includes(format)) {
    content = serializeCaptionFile(input, format as Exclude<CaptionFileFormat, 'ass' | 'bundle'>).text;
  } else if (format === 'bundle') {
    // Bundles contain Studio data as well as ordinary caption files.
    content = createCaptionData(input);
  } else {
    content = { appearance, captions: hydrated.captions.map((caption) => {
      if (appearance.highlightMode === 'word' && hasWordTimingEvidence(caption.wordTiming)) {
        return { text: caption.text, startMs: caption.startMs, endMs: caption.endMs,
          wordPaint: compileHighlightPlan(caption, 'measured-and-manual').spans };
      }
      const timing = appearance.highlightMode === 'word' ? resolveCaptionWordTiming(caption) : null;
      return { text: caption.text, startMs: caption.startMs, endMs: caption.endMs,
        ...(timing ? { wordPaint: timing.state === 'ready'
          ? timing.words.map(({ startOffset, endOffset, startMs, endMs }) => ({ startOffset, endOffset, startMs, endMs })) : null } : {}),
      };
    }) };
  }
  return JSON.stringify({ version: 1, format, media: { filename: project.media.filename, size: project.media.size, mimeType: project.media.mimeType }, content });
}

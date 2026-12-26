import { applyCaptionLook, matchingCaptionLook, type CaptionAppearance, type CaptionLookId, type VideoResolutionPreset } from '@kcs/shared';
import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n';
import { decodePreviewBatch } from '../native-preview-cache';
import { previewRequestError, readCaptionPreviewResponse } from '../native-preview-response';

interface Props {
  projectId: string;
  video: HTMLVideoElement;
  text: string;
  appearance: CaptionAppearance;
  candidate: CaptionLookId;
  resolution: VideoResolutionPreset;
  fontRevision: number;
  side: 'current' | 'candidate';
  name: string;
}

type Failure = 'appearance.looks.previewFailed' | 'appearance.looks.previewOverflow' | 'appearance.looks.previewFont';
type Still = { appearance: CaptionAppearance; png: string | null; failure?: Failure };

// Use a single settled cue on the paused source frame, even if the playhead
// is in a gap. These timings and pixels belong only to this comparison.
async function renderStill(projectId: string, text: string, appearance: CaptionAppearance,
  resolution: VideoResolutionPreset, signal: AbortSignal) {
  const cue = { text, startMs: 0, endMs: 1000 };
  const sample = { ...cue, atMs: 500, key: '0' };
  const response = await fetch(`/api/video-export/${encodeURIComponent(projectId)}/preview`, {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ appearance, resolution, captions: [cue], timesMs: [sample.atMs], paint: 'resting' }),
  });
  const result = await readCaptionPreviewResponse(response, 'media.caption.renderFailedStatus');
  const decoded = await decodePreviewBatch(result, [sample], { keyOf: state => state.key, needsFocus: () => false },
    { appearance, resolution, mode: 'resting' }, signal);
  return 'frames' in decoded ? decoded.frames.get(sample.key)?.png ?? null : null;
}

export function LookComparisonStage({ projectId, video, text, appearance, candidate, resolution, fontRevision, side, name }: Props) {
  const { t } = useI18n();
  const host = video.closest<HTMLElement>('.media-stage');
  const header = host?.parentElement?.querySelector('.editor-preview-label');
  // A new sample, font library or output size invalidates both sides. Changing
  // just the candidate preserves the already decoded current appearance.
  const current = useMemo(() => ({ ...appearance, motionPreset: 'none' as const, highlightMode: 'off' as const }),
    [appearance, text, projectId, resolution, fontRevision]);
  const proposed = useMemo(() => matchingCaptionLook(current) === candidate ? current : applyCaptionLook(current, candidate),
    [current, candidate]);
  const [stills, setStills] = useState<Still[]>([]);
  const selected = side === 'current' ? current : proposed;
  const frame = stills.find(item => item.appearance === selected);
  // Warm the other side only after the visible one. A held comparison can
  // then switch instantly without starting work for each keyboard repeat.
  const other = side === 'current' ? proposed : current;
  const target = !frame ? selected : stills.some(item => item.appearance === other) ? null : other;
  const counterpart = target === current ? proposed : current;
  useEffect(() => {
    if (!target || !host || !text.trim()) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 12_000);
    let disposed = false;
    let retry: number | undefined;
    const remember = (png: string | null, failure?: Failure) => {
      if (disposed) return;
      window.clearTimeout(timeout);
      setStills(previous => [{ appearance: target, png, failure }, ...previous.filter(item => item.appearance === counterpart)]);
    };
    async function render(recipe: CaptionAppearance, retries: number) {
      try {
        remember(await renderStill(projectId, text, recipe, resolution, controller.signal));
      } catch (reason) {
        if (disposed) return;
        const error = previewRequestError(reason, 'appearance.looks.previewFailed');
        if (error.retryable && retries > 0 && !controller.signal.aborted) {
          retry = window.setTimeout(() => void render(recipe, retries - 1), 250);
        } else remember(null, error.code === 'CAPTION_OVERFLOW' ? 'appearance.looks.previewOverflow'
          : error.code === 'font-unavailable' ? 'appearance.looks.previewFont' : 'appearance.looks.previewFailed');
      }
    }
    void render(target, 2);
    return () => {
      disposed = true;
      window.clearTimeout(retry);
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [host, target, counterpart, projectId, text, resolution]);
  if (!host) return null;
  return <>
    {header && createPortal(<span className="look-comparison-badge" role="status">
      <strong>{t('appearance.looks.previewOnly')}</strong><span> · {name}</span>
    </span>, header)}
    {createPortal(<div className="look-comparison-stage" data-side={side} aria-busy={Boolean(text.trim()) && !frame}>
      {!text.trim() ? <span role="status">{t('appearance.looks.emptyCaption')}</span>
        : frame?.png ? <img key={side} alt={text} draggable={false} src={`data:image/png;base64,${frame.png}`}/>
        : <span role="status">{t(frame ? frame.failure ?? 'appearance.looks.previewFailed' : 'media.caption.preparing')}</span>}
    </div>, host)}
  </>;
}

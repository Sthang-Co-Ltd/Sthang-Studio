import { Router } from 'express';
import { isExportJobType, isVideoProject, normalizeCaptionAppearance } from '@kcs/shared';
import type { CaptionProject, VideoExportFontCapability } from '@kcs/shared';
import { captionHandoffRevision, resolveCaptionFileDurationMs, type ExpectedMedia } from '../services/caption-handoff.js';
import { CaptionFontUnavailableError, fontCapabilities, requireCaptionFont } from '../services/caption-renderer.js';
import { jobAdmission, JobAdmissionError } from '../services/job-admission.js';
import { jobStore } from '../services/job-store.js';
import { store } from '../services/store.js';
import { createVideoExportCaptionSnapshot, hasComplexAssFilter, validateStyledCaptionTiming } from '../services/video-export.js';

const activeExportMessage = 'An export is already active for this project. Cancel it or let it finish before starting another.';
const staleMediaMessage = 'The source changed while preparing the caption layer. Open Export again.';
const staleRevisionMessage = 'The saved captions or appearance changed. Open Export again to review the current version.';

function expectedMedia(value: unknown): ExpectedMedia | null {
  const media = value as Partial<ExpectedMedia> | null | undefined;
  return media && typeof media.filename === 'string' && media.filename.length > 0 && media.filename.length <= 512
    && typeof media.size === 'number' && Number.isSafeInteger(media.size) && media.size >= 0
    ? { filename: media.filename, size: media.size } : null;
}

function mediaMatches(project: CaptionProject, expected: ExpectedMedia) {
  return project.media.filename === expected.filename && project.media.size === expected.size;
}

async function exportRevision(project: CaptionProject) {
  return captionHandoffRevision(project, await resolveCaptionFileDurationMs(project));
}

// Probes can be injected by the route tests without a particular FFmpeg or font installation.
export function createCaptionLayerRouter({ probeShaping = hasComplexAssFilter, listFonts = fontCapabilities }: {
  probeShaping?: () => Promise<boolean>;
  listFonts?: () => Promise<VideoExportFontCapability[]>;
} = {}) {
  const router = Router();
  router.post('/:projectId/jobs', async (req, res) => {
    const { projectId } = req.params;
    const expected = expectedMedia(req.body?.expectedMedia);
    const revision = req.body?.expectedRevision;
    if (!expected || typeof revision !== 'string' || !/^[a-f0-9]{64}$/i.test(revision)) {
      return res.status(428).json({ error: 'Caption layer export requires the saved media and caption revision. Open Export and try again.' });
    }
    const reviewedRevision = revision.toLowerCase();
    try {
      await jobAdmission.runForProject(projectId, async () => {
        const project = await store.get(projectId);
        if (!project) return res.status(404).json({ error: 'Project not found.' });
        if (!isVideoProject(project)) return res.status(400).json({ error: 'Caption layer export requires a video project.' });
        if (!project.captions.some((caption) => caption.text.trim())) {
          return res.status(400).json({ error: 'Generate or add captions before exporting a caption layer.' });
        }
        if (!mediaMatches(project, expected)) return res.status(409).json({ error: staleMediaMessage });
        if ((await jobStore.list(projectId)).some((job) => isExportJobType(job.type) && ['queued', 'running'].includes(job.status))) {
          return res.status(409).json({ error: activeExportMessage });
        }
        if (await exportRevision(project) !== reviewedRevision) return res.status(409).json({ error: staleRevisionMessage });
        if (!(await probeShaping())) {
          return res.status(503).json({ error: 'Local caption rendering is unavailable. Run System check before exporting a caption layer.' });
        }
        const fonts = await listFonts();
        const accepted = await store.withProjectWrite(projectId, async (saved) => {
          if (!saved) return { status: 'missing' as const };
          if (!mediaMatches(saved, expected)) return { status: 'media-changed' as const };
          if (await exportRevision(saved) !== reviewedRevision) return { status: 'revision-changed' as const };
          const exportAppearance = normalizeCaptionAppearance(saved.captionAppearance);
          requireCaptionFont(fonts, exportAppearance);
          const exportCaptions = createVideoExportCaptionSnapshot(saved);
          validateStyledCaptionTiming(exportCaptions);
          const creation = await jobStore.createWithDisposition('export-caption-layer', projectId, {
            exportAppearance, exportCaptions,
            exportMediaFilename: saved.media.filename, exportMediaSize: saved.media.size,
          });
          return { status: 'admission' as const, creation };
        });
        if (accepted.status === 'missing') return res.status(404).json({ error: 'Project not found.' });
        if (accepted.status === 'media-changed') return res.status(409).json({ error: staleMediaMessage });
        if (accepted.status === 'revision-changed') return res.status(409).json({ error: staleRevisionMessage });
        if (!accepted.creation.created) return res.status(409).json({ error: activeExportMessage });
        res.status(202).json(accepted.creation.job);
      });
    } catch (error) {
      if (error instanceof JobAdmissionError) return res.status(409).json({ error: error.message });
      if (error instanceof CaptionFontUnavailableError) return res.status(400).json({ error: error.message, code: error.code });
      res.status(400).json({ error: error instanceof Error && !('syscall' in error) ? error.message : 'Could not start caption layer export.' });
    }
  });
  return router;
}

export default createCaptionLayerRouter();

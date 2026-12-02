import { Router, type Response } from 'express';
import { jobAdmission, JobAdmissionError } from '../services/job-admission.js';
import { jobStore, JobHistoryUnavailableError, JobPersistenceError } from '../services/job-store.js';
import { store } from '../services/store.js';
import { isCaptionGenerationModel } from '../services/generation-settings.js';
import { StaleProjectRevisionError } from '../services/project-processing.js';

const router = Router();

class JobMediaPreconditionError extends Error {
  constructor(message: string, readonly httpStatus: number) { super(message); }
}

async function createForMedia(type: Parameters<typeof jobStore.create>[0], projectId: string,
  payload: Parameters<typeof jobStore.create>[2], expected: unknown) {
  return jobAdmission.runForProject(projectId, async () => {
    const basis = expected as { filename?: unknown; size?: unknown } | undefined;
    if (!basis || typeof basis.filename !== 'string' || typeof basis.size !== 'number' || !Number.isFinite(basis.size)) {
      throw new JobMediaPreconditionError('This request needs the source media version. Reload the project before starting work.', 428);
    }
    const current = await store.getMedia(projectId);
    if (!current) throw new JobMediaPreconditionError('Project not found', 404);
    if (current.media.filename !== basis.filename || current.media.size !== basis.size) {
      throw new JobMediaPreconditionError('This request belongs to an older source. Reload the project before starting work.', 409);
    }
    return jobStore.createWithDisposition(type, projectId, payload);
  });
}
function jobErrorStatus(error: unknown) {
  return error instanceof JobHistoryUnavailableError || error instanceof JobPersistenceError ? 503
    : error instanceof JobAdmissionError || error instanceof StaleProjectRevisionError ? 409 : error instanceof JobMediaPreconditionError ? error.httpStatus : 400;
}

function unavailableHistory(res: Response, error: JobHistoryUnavailableError) {
  return res.status(503).json({ error: error.message, code: 'JOB_HISTORY_UNAVAILABLE' });
}

function requestedGenerationModel(value: unknown) {
  if (value === undefined) return undefined;
  if (!isCaptionGenerationModel(value)) throw new JobMediaPreconditionError('Choose Automatic, Gemini 3.8 Flash, Gemini 4 Hydrogen, or Gemini 3.6 Flash.', 400);
  return value;
}

router.get('/', async (req, res) => {
  try { res.json(await jobStore.list(typeof req.query.projectId === 'string' ? req.query.projectId : undefined)); }
  catch (error) {
    if (error instanceof JobHistoryUnavailableError) return unavailableHistory(res, error);
    throw error;
  }
});

router.get('/events', async (req, res) => {
  await store.initialize();
  // Do not establish an apparently healthy empty SSE cache after a failed load.
  // The ordinary GET/Retry path can reload a repaired history before reconnect.
  if (!jobStore.historyIsAvailable()) return unavailableHistory(res, new JobHistoryUnavailableError());
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  let closed = false;
  const send = (snapshot: Awaited<ReturnType<typeof jobStore.list>>) => {
    if (closed || res.writableEnded) return;
    res.write(`event: jobs\ndata: ${JSON.stringify(snapshot)}\n\n`);
  };
  const unsubscribe = jobStore.subscribe(send);
  const heartbeat = setInterval(() => {
    if (!closed && !res.writableEnded) res.write(': keepalive\n\n');
  }, 20_000);

  req.on('close', () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
    if (!res.writableEnded) res.end();
  });
});

router.get('/:id', async (req, res) => {
  try {
  const job = await jobStore.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
  } catch (error) {
    if (error instanceof JobHistoryUnavailableError) return unavailableHistory(res, error);
    throw error;
  }
});

router.post('/transcribe', async (req, res) => {
  try {
    const projectId = String(req.body?.projectId || '');
    const { job, created } = await createForMedia('transcribe', projectId, {
      transcriptionContext: req.body?.transcriptionContext,
      generationModel: requestedGenerationModel(req.body?.generationModel),
      force: req.body?.force === true,
    }, req.body?.expectedMedia);
    res.status(202).json({ ...job, created });
  } catch (error) {
    res.status(jobErrorStatus(error)).json({ error: error instanceof Error ? error.message : 'Could not create job' });
  }
});

router.post('/rebuild-timing', async (req, res) => {
  try {
    const revision = req.body?.expectedUpdatedAt;
    if (typeof revision !== 'string' || !revision) return res.status(428).json({ error: 'Reload the saved captions before rebuilding timing.' });
    const { job, created } = await createForMedia('transcribe', String(req.body?.projectId || ''),
      { rebuildTimingRevision: revision }, req.body?.expectedMedia);
    res.status(202).json({ ...job, created });
  } catch (error) {
    res.status(jobErrorStatus(error)).json({ error: error instanceof Error ? error.message : 'Could not queue local timing' });
  }
});

router.post('/regenerate-range', async (req, res) => {
  try {
    const projectId = String(req.body?.projectId || '');
    const { job, created } = await createForMedia('regenerate-range', projectId, {
      startMs: Number(req.body?.startMs),
      endMs: Number(req.body?.endMs),
      generationModel: requestedGenerationModel(req.body?.generationModel),
      transcriptionContext: req.body?.transcriptionContext,
    }, req.body?.expectedMedia);
    res.status(202).json({ ...job, created });
  } catch (error) {
    res.status(jobErrorStatus(error)).json({ error: error instanceof Error ? error.message : 'Could not create job' });
  }
});

router.post('/refine-proposal', async (req, res) => {
  try {
    const projectId = String(req.body?.projectId || '');
    const proposalId = String(req.body?.proposalId || '');
    if (!proposalId) return res.status(400).json({ error: 'proposalId is required' });
    const { job, created } = await createForMedia('refine-proposal', projectId, {
      proposalId,
      generationModel: requestedGenerationModel(req.body?.generationModel),
      strategy: req.body?.strategy,
      accuracyHint: typeof req.body?.accuracyHint === 'string' ? req.body.accuracyHint : undefined,
      editedText: typeof req.body?.editedText === 'string' ? req.body.editedText : undefined,
      useProposalAsBaseline: req.body?.useProposalAsBaseline === true,
    }, req.body?.expectedMedia);
    res.status(202).json({ ...job, created });
  } catch (error) {
    res.status(jobErrorStatus(error)).json({ error: error instanceof Error ? error.message : 'Could not create refinement job' });
  }
});

router.post('/:id/resume', async (req, res) => {
  try { res.json(await jobStore.resume(req.params.id)); }
  catch (error) { res.status(jobErrorStatus(error)).json({ error: error instanceof Error ? error.message : 'Resume failed' }); }
});

router.post('/:id/cancel', async (req, res) => {
  try {
    const job = await jobStore.cancel(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.json(job);
  }
  catch (error) { res.status(jobErrorStatus(error)).json({ error: error instanceof Error ? error.message : 'Cancel failed' }); }
});

export default router;

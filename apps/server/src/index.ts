import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { config, localTimingConfigured } from './config.js';
import projects from './routes/projects.js';
import projectBin from './routes/project-bin.js';
import profile from './routes/profile.js';
import system from './routes/system.js';
import jobs from './routes/jobs.js';
import updates from './routes/updates.js';
import contribution from './routes/contribution.js';
import videoExport from './routes/video-export.js';
import captionLayer from './routes/caption-layer.js';
import captionHandoff from './routes/caption-handoff.js';
import mediaPreviewRouter from './routes/media-preview.js';
import { ACTIVATION_HEADER, WEB_IDENTITY_PATH } from '../../../scripts/web-runtime-identity.mjs';
import { APP_VERSION } from './version.js';
import { proposalStore } from './services/proposal-store.js';
import { publicLlmSettings, resolveGeminiSettings } from './services/llm-settings.js';
import { prewarmLocalTiming } from './services/local-timing.js';
import { contributionStore } from './services/contribution-store.js';
import { captureAnalytics } from './services/analytics.js';
import { startProjectBinSweep } from './services/project-purge.js';
import { jobStore } from './services/job-store.js';

const app = express();
app.disable('x-powered-by');
let jobStartup: Promise<void>;
app.use(async (req, res, next) => {
  const host = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?$/iu.exec(req.headers.host || '');
  if (!host || Number(host[1] || 0) > 65535) return res.status(400).json({ error: 'A loopback Host is required.' });
  await jobStartup;
  next();
});
const packagedWebRoot = process.env.STHANG_STUDIO_WEB_ROOT
  ? path.resolve(process.env.STHANG_STUDIO_WEB_ROOT)
  : '';

if (packagedWebRoot) {
  const productionCsp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join('; ');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy', productionCsp);
    next();
  });
}

app.use(['/media', '/uploads', '/exports', '/api/media-preview'], (_req, res, next) => {
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});

const allowedBrowserOrigins = new Set([
  config.webOrigin,
  'http://localhost:5188',
  'http://127.0.0.1:5188',
  'http://[::1]:5188',
  `http://localhost:${config.port}`,
  `http://127.0.0.1:${config.port}`,
  `http://[::1]:${config.port}`,
]);
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedBrowserOrigins.has(origin)) {
      callback(null, true);
      return;
    }
    callback(new Error('Origin not allowed by CORS.'));
  },
}));
app.use(express.json({ limit: '8mb' }));
const mediaFiles = {
  index: false as const,
  dotfiles: 'deny' as const,
  setHeaders(res: ServerResponse, file: string) {
    // Only recognized audio/video formats need inline playback.
    if (!/\.(?:mp4|m4v|mov|webm|mkv|avi|mpg|mpeg|ogv|3gp|wav|mp3|m4a|aac|flac|ogg|oga|opus)$/iu.test(file)) {
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', 'attachment');
    }
  },
};
app.use('/media', express.static(config.uploadDir, mediaFiles));
app.use('/exports', express.static(config.exportDir, mediaFiles));
app.use(['/media', '/uploads', '/exports'], (_req, res) => res.sendStatus(404));
app.use('/api/projects', projects);
app.use('/api/project-bin', projectBin);
app.use('/api/profile', profile);
app.use('/api/system', system);
app.use('/api/jobs', jobs);
app.use('/api/updates', updates);
app.use('/api/contribution', contribution);
app.use('/api/video-export', videoExport);
app.use('/api/caption-layer', captionLayer);
app.use('/api/caption-handoff', captionHandoff);
app.use('/api/media-preview', mediaPreviewRouter);
// Per-launch identity binds activation probes to this process. The frontend
// body remains the independently built artifact, never an API-generated version.
app.use((req, res, next) => {
  if (req.path === '/api/health' || req.path === WEB_IDENTITY_PATH) {
    res.setHeader('Cache-Control', 'no-store');
    const activationId = process.env.STHANG_STUDIO_ACTIVATION_ID;
    if (activationId) res.setHeader(ACTIVATION_HEADER, activationId);
  }
  next();
});
app.get('/api/health', async (_req, res) => {
  try {
    const llm = await publicLlmSettings();
    res.json({
      ok: true,
      engineVersion: APP_VERSION,
      geminiModel: llm.model,
      geminiFallbackModel: llm.fallbackModel || null,
      geminiMaxRetries: config.geminiMaxRetries,
      geminiNativeVocabularyBias: config.geminiNativeVocabularyBias,
      llm,
      features: {
        correctionInbox: true,
        riskReview: true,
        selectiveRegeneration: true,
        stageCache: true,
        profileTransfer: true,
        systemDoctor: true,
        professionalWaveform: true,
        captionLocks: true,
        regenerationDiff: true,
        findReplace: true,
        qaProfiles: true,
        projectHistory: true,
        persistentJobs: true,
        inAppAiSettings: true,
        secureWindowsKeyStorage: true,
        minimalScrollbars: true,
        signedUpdateArchitecture: true,
        khmerCaptionContribution: true,
        optionalProductAnalytics: true,
        captionedVideoExport: true,
      },
      cloudConfiguration: {
        contributionConfigured: Boolean(config.contributionEndpoint),
        analyticsConfigured: Boolean(config.analyticsEndpoint),
      },
      timing: {
        provider: 'local',
        configured: localTimingConfigured(),
        engine: 'kfa-local',
        model: 'wav2vec2-km-base-1500',
        fallbackEngine: config.localWhisperFallbackEnabled ? 'faster-whisper-local' : null,
        fallbackModel: config.localWhisperFallbackEnabled ? config.localWhisperModel : null,
        device: 'cpu',
        language: 'km',
        paidApi: false,
      },
    });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Health check failed' });
  }
});

if (packagedWebRoot) {
  const indexFile = path.join(packagedWebRoot, 'index.html');
  if (!fs.existsSync(indexFile)) {
    throw new Error(`Packaged web runtime is incomplete: ${indexFile}`);
  }
  app.use(express.static(packagedWebRoot, { index: false, dotfiles: 'deny' }));
  app.use((req, res, next) => {
    if (!['GET', 'HEAD'].includes(req.method)) return next();
    if (/^\/(?:api|media|uploads|exports)(?:\/|$)/iu.test(req.path)) return next();
    res.sendFile('index.html', { root: packagedWebRoot, dotfiles: 'deny' });
  });
}

app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (res.headersSent) { res.destroy(); return; }
  const status = (err as { status?: number } | null)?.status;
  const code = typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 500 ? status : 500;
  // Parser errors can carry the entire request body and quote it in their message.
  console.warn(`[http] Request failed (HTTP ${code}).`);
  res.status(code).json({ error: code === 500 ? 'Unexpected server error' : 'The request could not be accepted.' });
});

const listener = app.listen(config.port, '127.0.0.1');
listener.once('error', (error: NodeJS.ErrnoException) => {
  console.error(error.code === 'EADDRINUSE' ? '[startup] Studio port is already in use (EADDRINUSE).' : '[startup] Studio could not open its local port.');
  process.exitCode = 1;
});
listener.once('listening', async () => {
  jobStartup = jobStore.start();
  await jobStartup;
  void proposalStore.cleanup();
  startProjectBinSweep();
  void captureAnalytics('studio_started');
  // Retry queued contribution work once at startup. No continuous polling is introduced.
  windowlessDelay(() => contributionStore.syncPending(), 1500);
  void resolveGeminiSettings().then((llm) => {
    console.log(`Sthang Studio API v${APP_VERSION} -> http://localhost:${config.port}`);
    console.log(`Gemini: ${llm.configured ? `configured via ${llm.keySource}` : 'not configured — open Settings → AI connection'}`);
    console.log(`Gemini text model: ${llm.model}`);
    console.log(`Gemini resilience: ${config.geminiMaxRetries} retries/model · fallback ${llm.fallbackModel || 'disabled'}`);
    if (llm.fallbackModel) {
      console.log(`Gemini transcription rescue: ${config.geminiTranscriptionRescueEnabled ? config.geminiTranscriptionRescueModel || 'disabled' : 'disabled (experimental opt-in)'}`);
    }
  }).catch((error) => console.warn('[AI settings] Startup status unavailable:', error instanceof Error ? error.message : error));
  if (localTimingConfigured()) {
    void prewarmLocalTiming().then((ready) => {
      if (ready) console.log('Local timing worker: warm and ready');
    });
  }
  console.log('Correction memory: automatic edit capture + approval inbox');
  console.log(`Khmer contribution: ${config.contributionEndpoint ? 'endpoint configured; still opt-in only' : 'offline/fail-closed until endpoint configuration'}`);
  console.log(`Product analytics: ${config.analyticsEndpoint ? 'endpoint configured; still opt-in only' : 'off until public configuration is provisioned'}`);
  console.log('Stage cache: normalized audio + Gemini/timing stages');
  console.log('Professional review: waveform + locks + diff approval + history');
  console.log('Background jobs: persistent queue with retry/resume');
  console.log('Captioned video: local FFmpeg render path with capability checks and verified MP4 output');
  console.log('Timing primary: KFA Khmer forced alignment (local CPU/ONNX)');
  console.log(`Timing fallback: ${config.localWhisperFallbackEnabled ? `local faster-whisper ${config.localWhisperModel}` : 'disabled'}`);
  console.log('Paid cloud timing: OFF / not wired into automatic fallback');
});

function windowlessDelay(operation: () => Promise<unknown>, delayMs: number) {
  const timer = setTimeout(() => { void operation().catch(() => {}); }, delayMs);
  timer.unref?.();
}

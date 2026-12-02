import { deleteTerminalAudio } from './retention.mjs';

const WORKER_VERSION = '1';
const MAX_REQUEST_BYTES = 1_650_000;
const MAX_AUDIO_BYTES = 1_200_000;
const MAX_TEXT = 1000;
const ID_RE = /^[A-Za-z0-9_-]{8,80}$/;
const CANDIDATE_RE = /^[a-f0-9]{32}$/;
const SUBMISSION_FIELDS = new Set([
  'schemaVersion', 'contributorId', 'candidateId', 'captionStartMs', 'captionEndMs',
  'clipStartMs', 'clipEndMs', 'originalText', 'correctedText', 'sourceTimingSource',
  'sourceTextModel', 'sourceEngineVersion', 'appVersion', 'audioBase64', 'audioSha256', 'audioDurationMs',
]);

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, max-age=0',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function hex(bytes) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256(value) {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  return hex(await crypto.subtle.digest('SHA-256', bytes));
}

function base64Bytes(value) {
  if (typeof value !== 'string' || value.length < 56 || value.length > 1_650_000) throw new Error('audioBase64 is invalid');
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function pcmDurationMs(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (bytes.length < 44 || bytes.length > MAX_AUDIO_BYTES || tag(0) !== 'RIFF' || tag(8) !== 'WAVE'
      || view.getUint32(4, true) !== bytes.length - 8) throw new Error('audio must be a bounded WAV');

  let hasFormat = false;
  let dataSize;
  for (let offset = 12; offset < bytes.length;) {
    const start = offset + 8;
    if (start > bytes.length) throw new Error('invalid WAV chunk header');
    const size = view.getUint32(offset + 4, true);
    const next = start + size + (size % 2);
    if (next > bytes.length) throw new Error('invalid WAV chunk length');
    if (tag(offset) === 'fmt ') {
      if (hasFormat || !(size === 16 || (size === 18 && view.getUint16(start + 16, true) === 0))
          || view.getUint16(start, true) !== 1 || view.getUint16(start + 2, true) !== 1
          || view.getUint32(start + 4, true) !== 16000 || view.getUint32(start + 8, true) !== 32000
          || view.getUint16(start + 12, true) !== 2 || view.getUint16(start + 14, true) !== 16) {
        throw new Error('audio must be mono 16 kHz 16-bit PCM WAV');
      }
      hasFormat = true;
    } else if (tag(offset) === 'data') {
      if (!hasFormat || dataSize !== undefined || size % 2) throw new Error('invalid PCM data chunk');
      dataSize = size;
    }
    offset = next;
  }
  // Each millisecond is 16 two-byte frames. Enforce the limit before rounding.
  if (!(dataSize >= 250 * 32 && dataSize <= 16000 * 32)) throw new Error('audio duration out of range');
  return Math.round(dataSize / 32);
}

function compact(value) {
  return String(value || '').normalize('NFC').trim().replace(/\s+/g, ' ');
}

function hasKhmer(value) {
  return /[\u1780-\u17FF]/u.test(value);
}

export async function validateSubmission(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('body must be an object');
  if (Object.keys(raw).some((key) => !SUBMISSION_FIELDS.has(key))) throw new Error('forbidden contribution field');
  if (raw.schemaVersion !== 1) throw new Error('unsupported schemaVersion');
  const contributorId = String(raw.contributorId || '');
  const candidateId = String(raw.candidateId || '');
  if (!ID_RE.test(contributorId)) throw new Error('invalid contributorId');
  if (!CANDIDATE_RE.test(candidateId)) throw new Error('invalid candidateId');

  const captionStartMs = Math.round(Number(raw.captionStartMs));
  const captionEndMs = Math.round(Number(raw.captionEndMs));
  const clipStartMs = Math.round(Number(raw.clipStartMs));
  const clipEndMs = Math.round(Number(raw.clipEndMs));
  if (![captionStartMs, captionEndMs, clipStartMs, clipEndMs].every(Number.isFinite)) throw new Error('invalid timing');
  if (captionStartMs < 0 || captionEndMs <= captionStartMs || captionEndMs - captionStartMs > 15_000) throw new Error('caption timing out of range');
  if (clipStartMs < 0 || clipEndMs <= clipStartMs || clipEndMs - clipStartMs > 16_000) throw new Error('clip timing out of range');
  if (clipStartMs > captionStartMs || clipEndMs < captionEndMs) throw new Error('clip must contain caption range');

  const originalText = compact(raw.originalText);
  const correctedText = compact(raw.correctedText);
  if (!originalText || !correctedText || originalText.length > MAX_TEXT || correctedText.length > MAX_TEXT) throw new Error('caption text out of range');
  if (originalText === correctedText) throw new Error('correction must change text');
  if (!hasKhmer(`${originalText}${correctedText}`)) throw new Error('sample must contain Khmer script');

  const sourceTimingSource = String(raw.sourceTimingSource || '');
  if (!['stt', 'stt-split', 'interpolated'].includes(sourceTimingSource)) throw new Error('source timing is not generated evidence');
  const sourceTextModel = String(raw.sourceTextModel || '').slice(0, 120);
  const sourceEngineVersion = String(raw.sourceEngineVersion || '').slice(0, 80);
  const appVersion = String(raw.appVersion || '').slice(0, 40);
  if (!appVersion) throw new Error('appVersion is required');

  const audio = base64Bytes(raw.audioBase64);
  const audioDurationMs = pcmDurationMs(audio);
  if (raw.audioDurationMs !== audioDurationMs) throw new Error('declared audio duration does not match PCM data');
  const audioSha256 = String(raw.audioSha256 || '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(audioSha256) || await sha256(audio) !== audioSha256) throw new Error('audio hash mismatch');

  return {
    contributorId,
    candidateId,
    captionStartMs,
    captionEndMs,
    clipStartMs,
    clipEndMs,
    originalText,
    correctedText,
    sourceTimingSource,
    sourceTextModel,
    sourceEngineVersion,
    appVersion,
    audio,
    audioSha256,
    audioDurationMs,
  };
}

async function readBoundedJson(request) {
  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > MAX_REQUEST_BYTES) throw new Error('request too large');
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > MAX_REQUEST_BYTES) throw new Error('request too large');
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function contributorTokenHash(request) {
  const token = request.headers.get('X-Sthang-Contributor-Token') || '';
  if (token.length < 32 || token.length > 200) return null;
  return sha256(token);
}

async function requireContributor(env, request, contributorId) {
  const tokenHash = await contributorTokenHash(request);
  if (!tokenHash) return { error: json({ error: 'Contributor authorization required' }, 401) };
  const row = await env.DB.prepare('SELECT token_hash FROM contributors WHERE id = ?').bind(contributorId).first();
  if (!row || row.token_hash !== tokenHash) return { error: json({ error: 'Contributor authorization failed' }, 403) };
  return { tokenHash };
}

async function claimContributor(env, contributorId, tokenHash, now) {
  const result = await env.DB.prepare(
    `INSERT INTO contributors (id, token_hash, created_at, last_seen_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET last_seen_at = excluded.last_seen_at
     WHERE contributors.token_hash = excluded.token_hash AND contributors.withdrawn_at IS NULL`,
  ).bind(contributorId, tokenHash, now, now).run();
  return result.meta.changes === 1;
}

function readSample(env, candidateId) {
  return env.DB.prepare(
    'SELECT contributor_id, receipt_id, status, rejection_reason, audio_sha256 FROM samples WHERE candidate_id = ?',
  ).bind(candidateId).first();
}

function uploadPending(row) {
  return row.status === 'submitted' && row.rejection_reason === 'upload-pending';
}

function receipt(row, httpStatus = 200) {
  if (row.status === 'withdrawn') return json({ error: 'Contributor is withdrawn' }, 403);
  return json({ receiptId: row.receipt_id, status: row.status }, httpStatus);
}

async function finishUpload(env, sample, reservation, objectKey) {
  // Capture the R2 reservation *before* rechecking D1. Each creation needs
  // distinct bytes: R2 ETags depend on content, so a delayed duplicate that
  // recreates a removed marker must never revive a previous writer's ETag.
  const marker = await env.CORPUS.put(objectKey, crypto.randomUUID(), {
    onlyIf: { etagDoesNotMatch: '*' },
    customMetadata: { uploadReservation: reservation.receipt_id },
  });
  const existing = marker || await env.CORPUS.head(objectKey);
  const row = await readSample(env, sample.candidateId);
  if (!uploadPending(row)) {
    if (marker && ['withdrawn', 'rejected'].includes(row.status)) {
      await deleteTerminalAudio(env, [{ candidate_id: sample.candidateId, object_key: objectKey }]);
    }
    return receipt(row);
  }

  const isMarker = existing?.customMetadata?.uploadReservation === reservation.receipt_id;
  const stored = isMarker && await env.CORPUS.put(objectKey, sample.audio, {
    onlyIf: { etagMatches: existing.etag },
    httpMetadata: { contentType: 'audio/wav' },
    customMetadata: {
      receiptId: reservation.receipt_id, candidateId: sample.candidateId,
      audioSha256: sample.audioSha256, appVersion: sample.appVersion,
    },
  });
  if (!stored) {
    // Another attempt may have written this reservation's audio before its D1 commit.
    const audio = existing && !isMarker ? existing : await env.CORPUS.head(objectKey);
    if (audio?.size !== sample.audio.byteLength || audio.customMetadata?.receiptId !== reservation.receipt_id
        || audio.customMetadata?.audioSha256 !== sample.audioSha256) {
      const current = await readSample(env, sample.candidateId);
      if (['withdrawn', 'rejected'].includes(current.status)) {
        await deleteTerminalAudio(env, [{ candidate_id: sample.candidateId, object_key: objectKey }]);
        return receipt(current);
      }
      return json({ error: 'Upload did not complete' }, 409);
    }
  }
  const committed = await env.DB.prepare(
    `UPDATE samples SET rejection_reason = NULL WHERE candidate_id = ? AND receipt_id = ?
     AND status = 'submitted' AND rejection_reason = 'upload-pending'`,
  ).bind(sample.candidateId, reservation.receipt_id).run();
  if (committed.meta.changes) return receipt(reservation, 201);
  return receipt(await readSample(env, sample.candidateId));
}

async function acceptContribution(request, env) {
  const tokenHash = await contributorTokenHash(request);
  if (!tokenHash) return json({ error: 'Contributor authorization required' }, 401);
  let sample;
  try {
    sample = await validateSubmission(await readBoundedJson(request));
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : 'Invalid contribution' }, 400);
  }

  const now = new Date().toISOString();
  if (!await claimContributor(env, sample.contributorId, tokenHash, now)) {
    return json({ error: 'Contributor authorization failed' }, 403);
  }

  const since = new Date(Date.now() - 86_400_000).toISOString();
  const receiptId = crypto.randomUUID();
  const objectKey = `contributors/${sample.contributorId}/${sample.candidateId}.wav`;
  await env.DB.prepare(
    `INSERT INTO samples (
        candidate_id, contributor_id, receipt_id, status, original_text, corrected_text,
        caption_start_ms, caption_end_ms, clip_start_ms, clip_end_ms,
        source_timing_source, source_text_model, source_engine_version, app_version,
        audio_sha256, audio_duration_ms, object_key, created_at, updated_at, rejection_reason
      ) SELECT ?, id, ?, 'submitted', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'upload-pending'
        FROM contributors WHERE id = ? AND token_hash = ? AND withdrawn_at IS NULL
        AND (SELECT COUNT(*) FROM samples WHERE contributor_id = contributors.id AND created_at >= ?) < 500
        ON CONFLICT(candidate_id) DO NOTHING`,
  ).bind(
    sample.candidateId, receiptId, sample.originalText, sample.correctedText,
    sample.captionStartMs, sample.captionEndMs, sample.clipStartMs, sample.clipEndMs,
    sample.sourceTimingSource, sample.sourceTextModel, sample.sourceEngineVersion, sample.appVersion,
    sample.audioSha256, sample.audioDurationMs, objectKey, now, now, sample.contributorId, tokenHash, since,
  ).run();
  const row = await readSample(env, sample.candidateId);
  if (!row) {
    const contributor = await env.DB.prepare('SELECT withdrawn_at FROM contributors WHERE id = ?').bind(sample.contributorId).first();
    if (contributor.withdrawn_at) return json({ error: 'Contributor is withdrawn' }, 403);
    return json({ error: 'Daily contribution limit reached' }, 429);
  }
  if (row.contributor_id !== sample.contributorId) return json({ error: 'Candidate id is already registered' }, 409);
  if (!uploadPending(row)) return receipt(row);
  if (row.audio_sha256 !== sample.audioSha256) return json({ error: 'Different audio is already reserved' }, 409);
  return finishUpload(env, sample, row, objectKey);
}

async function contributionStatus(request, env, contributorId) {
  const auth = await requireContributor(env, request, contributorId);
  if (auth.error) return auth.error;
  const rows = await env.DB.prepare(
    `SELECT candidate_id, receipt_id, status, verified_at, rejected_at, rejection_reason, audio_duration_ms
     FROM samples WHERE contributor_id = ? AND NOT (status = 'submitted' AND rejection_reason IS 'upload-pending')
     ORDER BY created_at DESC LIMIT 5000`,
  ).bind(contributorId).all();
  return json({
    samples: (rows.results || []).map((row) => ({
      candidateId: row.candidate_id,
      receiptId: row.receipt_id,
      status: row.status,
      verifiedAt: row.verified_at || undefined,
      rejectedAt: row.rejected_at || undefined,
      rejectionReason: row.rejection_reason || undefined,
      audioDurationMs: Number(row.audio_duration_ms || 0),
    })),
  });
}

async function deleteContributorObjects(env, contributorId) {
  const prefix = `contributors/${contributorId}/`;
  let cursor;
  let removed = 0;
  do {
    const page = await env.CORPUS.list({ prefix, cursor, limit: 1000 });
    const keys = page.objects.map((object) => object.key);
    if (keys.length) {
      await env.CORPUS.delete(keys);
      removed += keys.length;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return removed;
}

async function withdrawContributor(request, env, contributorId) {
  const tokenHash = await contributorTokenHash(request);
  if (!tokenHash) return json({ error: 'Contributor authorization required' }, 401);
  const now = new Date().toISOString();
  // An installation can have a local identity before its first upload starts.
  // Tombstone that ID atomically with the scrub: a late matching upload cannot
  // register it, and an existing identity can only be changed by its own token.
  const [claim] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO contributors (id, token_hash, created_at, last_seen_at, withdrawn_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET withdrawn_at = COALESCE(contributors.withdrawn_at, excluded.withdrawn_at),
         last_seen_at = excluded.last_seen_at WHERE contributors.token_hash = excluded.token_hash`,
    ).bind(contributorId, tokenHash, now, now, now),
    env.DB.prepare(
      `UPDATE samples SET status = 'withdrawn', updated_at = ?, original_text = '', corrected_text = '', rejection_reason = NULL
       WHERE contributor_id = ? AND EXISTS (SELECT 1 FROM contributors WHERE id = ? AND token_hash = ?)`,
    ).bind(now, contributorId, contributorId, tokenHash),
  ]);
  if (!claim.meta.changes) return json({ error: 'Contributor authorization failed' }, 403);
  let removed;
  try {
    removed = await deleteContributorObjects(env, contributorId);
  } catch {
    return json({ error: 'Withdrawal recorded. Audio cleanup is pending.' }, 503);
  }
  await env.DB.prepare(
    "UPDATE samples SET object_key = 'deleted/' || candidate_id WHERE contributor_id = ? AND status = 'withdrawn' AND object_key NOT LIKE 'deleted/%'",
  ).bind(contributorId).run();
  return json({ withdrawn: true, removed });
}

async function adminStatus(request, env, candidateId) {
  const expected = String(env.CONTRIBUTION_ADMIN_TOKEN || '');
  const supplied = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!expected || !supplied || await sha256(expected) !== await sha256(supplied)) return json({ error: 'Not authorized' }, 403);
  let body;
  try { body = await readBoundedJson(request); } catch { return json({ error: 'Invalid status request' }, 400); }
  const status = String(body.status || '');
  if (!['verified', 'rejected'].includes(status)) return json({ error: 'Status must be verified or rejected' }, 400);
  const sample = await env.DB.prepare('SELECT candidate_id, object_key FROM samples WHERE candidate_id = ?').bind(candidateId).first();
  if (!sample) return json({ error: 'Sample not found' }, 404);
  const reason = status === 'rejected' ? compact(body.reason).slice(0, 160) : '';
  const now = new Date().toISOString();
  const result = await env.DB.prepare(
    `UPDATE samples SET status = ?, updated_at = ?, verified_at = ?, rejected_at = ?, rejection_reason = ?,
       original_text = CASE WHEN ? = 'rejected' THEN '' ELSE original_text END,
       corrected_text = CASE WHEN ? = 'rejected' THEN '' ELSE corrected_text END
     WHERE candidate_id = ? AND ((status = 'submitted' AND rejection_reason IS NULL) OR status = 'verified'
       OR (status = 'rejected' AND ? = 'rejected'))`,
  ).bind(
    status, now, status === 'verified' ? now : null, status === 'rejected' ? now : null, reason || null,
    status, status, candidateId, status,
  ).run();
  if (!result.meta.changes) return json({ error: 'Sample cannot transition to this status' }, 409);
  if (status === 'rejected' && !sample.object_key.startsWith('deleted/')) {
    try {
      await deleteTerminalAudio(env, [sample]);
    } catch {
      return json({ error: 'Rejection recorded. Audio cleanup is pending.' }, 503);
    }
  }
  return json({ candidateId, status });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/health') return json({ ok: true, service: 'sthang-studio-contribution', version: WORKER_VERSION });
    if (request.method === 'POST' && url.pathname === '/v1/contributions') return acceptContribution(request, env);

    const statusMatch = url.pathname.match(/^\/v1\/contributors\/([A-Za-z0-9_-]{8,80})\/status$/);
    if (request.method === 'GET' && statusMatch) return contributionStatus(request, env, statusMatch[1]);
    const withdrawMatch = url.pathname.match(/^\/v1\/contributors\/([A-Za-z0-9_-]{8,80})\/withdraw$/);
    if (request.method === 'POST' && withdrawMatch) return withdrawContributor(request, env, withdrawMatch[1]);
    const adminMatch = url.pathname.match(/^\/v1\/admin\/samples\/([a-f0-9]{32})\/status$/);
    if (request.method === 'POST' && adminMatch) return adminStatus(request, env, adminMatch[1]);
    return json({ error: 'Not found' }, 404);
  },
};

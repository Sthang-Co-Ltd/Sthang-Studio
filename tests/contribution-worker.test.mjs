import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import worker, { validateSubmission } from '../infra/contribution-worker/src/index.mjs';
import { cleanupExpiredSubmitted } from '../infra/contribution-worker/src/retention.mjs';

function waveBytes(frames = 1560 * 16) {
  const bytes = Buffer.alloc(44 + frames * 2);
  bytes.write('RIFF', 0, 'ascii');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVE', 8, 'ascii');
  bytes.write('fmt ', 12, 'ascii');
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24);
  bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36, 'ascii');
  bytes.writeUInt32LE(frames * 2, 40);
  return bytes;
}

function validPayload(overrides = {}) {
  const audio = waveBytes();
  return {
    schemaVersion: 1,
    contributorId: 'contributor_12345678',
    candidateId: 'a'.repeat(32),
    captionStartMs: 1000,
    captionEndMs: 2200,
    clipStartMs: 820,
    clipEndMs: 2380,
    originalText: 'ខុស',
    correctedText: 'ត្រូវ',
    sourceTimingSource: 'stt',
    sourceTextModel: 'model-a',
    sourceEngineVersion: '0.8.0',
    appVersion: '0.8.0',
    audioDurationMs: 1560,
    audioSha256: crypto.createHash('sha256').update(audio).digest('hex'),
    audioBase64: audio.toString('base64'),
    ...overrides,
  };
}

test('contribution worker accepts only bounded generated-caption correction evidence', async () => {
  const sample = await validateSubmission(validPayload());
  assert.equal(sample.originalText, 'ខុស');
  assert.equal(sample.correctedText, 'ត្រូវ');
  assert.equal(sample.sourceTimingSource, 'stt');
  assert.equal(sample.audio.length, 44 + 1560 * 32);
});

test('contribution worker rejects manual caption evidence and unchanged text', async () => {
  await assert.rejects(() => validateSubmission(validPayload({ sourceTimingSource: 'manual' })), /generated evidence/);
  await assert.rejects(() => validateSubmission(validPayload({ correctedText: 'ខុស' })), /must change text/);
});

test('contribution worker rejects tampered audio and clips that do not contain the caption', async () => {
  await assert.rejects(() => validateSubmission(validPayload({ audioSha256: 'b'.repeat(64) })), /audio hash mismatch/);
  await assert.rejects(() => validateSubmission(validPayload({ clipStartMs: 1200 })), /contain caption range/);
});

test('contribution worker fails closed if private project fields enter the upload payload', async () => {
  await assert.rejects(() => validateSubmission(validPayload({ projectTitle: 'private client job' })), /forbidden contribution field/);
  await assert.rejects(() => validateSubmission(validPayload({ apiKey: 'secret' })), /forbidden contribution field/);
  await assert.rejects(() => validateSubmission(validPayload({ extra: true })), /forbidden contribution field/);
});

function withAudio(audio, audioDurationMs) {
  return validPayload({
    audioDurationMs,
    audioSha256: crypto.hash('sha256', audio),
    audioBase64: audio.toString('base64'),
  });
}

test('PCM duration is measured from complete mono 16 kHz frames, before rounding to milliseconds', async () => {
  for (const ms of [250, 16000]) await validateSubmission(withAudio(waveBytes(ms * 16), ms));
  for (const [frames, declared] of [[16 * 250 - 1, 250], [16 * 16000 + 1, 16000], [16 * 1560, 1559]]) {
    await assert.rejects(validateSubmission(withAudio(waveBytes(frames), declared)), /duration/);
  }
  for (const offset of [4, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
    const audio = waveBytes();
    audio[offset] ^= 1;
    await assert.rejects(validateSubmission(withAudio(audio, 1560)));
  }
});

test('WAV chunk walker accepts padded ancillary chunks and rejects ambiguous or truncated PCM', async () => {
  const pcm = waveBytes();
  const extra = Buffer.from([74, 85, 78, 75, 1, 0, 0, 0, 1, 0]); // odd-size JUNK plus pad
  function riff(...chunks) {
    const bytes = Buffer.concat([pcm.subarray(0, 12), ...chunks]);
    bytes.writeUInt32LE(bytes.length - 8, 4);
    return bytes;
  }
  const fmt = pcm.subarray(12, 36);
  const data = pcm.subarray(36);
  await validateSubmission(withAudio(riff(fmt, extra, data), 1560));
  const oddData = Buffer.from(data);
  oddData.writeUInt32LE(data.length - 9, 4);
  for (const bad of [riff(data, fmt), riff(fmt, fmt, data), riff(fmt, data, data), riff(fmt, oddData),
    riff(fmt, data.subarray(0, -2)), riff(fmt, data, extra.subarray(0, -1))]) {
    await assert.rejects(validateSubmission(withAudio(bad, 1560)));
  }
});

// Execute the Worker's own statements against the production schema. Test hooks
// pause at storage boundaries so each competing operation has a defined order.
function contributionService(t) {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../infra/contribution-worker/schema.sql', import.meta.url), 'utf8'));
  t.after(() => sql.close());
  const DB = {
    prepare(query) {
      return { bind(...args) {
        const statement = sql.prepare(query);
        return {
          run: () => ({ meta: statement.run(...args) }),
          all: () => ({ results: statement.all(...args) }),
          first: () => statement.get(...args),
        };
      } };
    },
    batch(statements) {
      sql.exec('BEGIN');
      try {
        const result = statements.map((statement) => statement.run());
        sql.exec('COMMIT');
        return result;
      } catch (error) { sql.exec('ROLLBACK'); throw error; }
    },
  };
  const objects = new Map();
  const CORPUS = {
    put(key, bytes, options) {
      const previous = objects.get(key);
      if ((options.onlyIf.etagDoesNotMatch === '*' && previous)
          || (options.onlyIf.etagMatches && options.onlyIf.etagMatches !== previous?.etag)) return null;
      const object = { key, size: bytes.length, etag: crypto.hash('md5', bytes), customMetadata: options.customMetadata };
      objects.set(key, object);
      return object;
    },
    head: (key) => objects.get(key),
    list: ({ prefix }) => ({ objects: [...objects.values()].filter((obj) => obj.key.startsWith(prefix)) }),
    delete(keys) { for (const key of [keys].flat()) objects.delete(key); },
  };
  const env = { DB, CORPUS, CONTRIBUTION_ADMIN_TOKEN: crypto.randomUUID() };
  const sample = validPayload();
  const contributorToken = crypto.randomUUID();
  function fetch(path, body, headers) {
    return worker.fetch(new Request('https://test.invalid' + path, {
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers,
    }), env);
  }
  const auth = { 'X-Sthang-Contributor-Token': contributorToken };
  return {
    env, sql, objects, sample, fetch, contributorToken,
    row: () => sql.prepare('SELECT * FROM samples WHERE candidate_id = ?').get(sample.candidateId),
    upload: (overrides) => fetch('/v1/contributions', { ...sample, ...overrides }, auth),
    statuses: () => fetch('/v1/contributors/' + sample.contributorId + '/status', undefined, auth),
    withdraw: (headers = auth) => fetch('/v1/contributors/' + sample.contributorId + '/withdraw', {}, headers),
    review: (status) => fetch('/v1/admin/samples/' + sample.candidateId + '/status', { status },
      { Authorization: 'Bearer ' + env.CONTRIBUTION_ADMIN_TOKEN }),
  };
}

test('withdrawal before any upload is idempotent and prevents late enrollment', async (t) => {
  const s = contributionService(t);
  assert.equal((await s.withdraw({})).status, 401);
  assert.equal(s.sql.prepare('SELECT COUNT(*) AS count FROM contributors').get().count, 0);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await s.withdraw();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { withdrawn: true, removed: 0 });
  }
  assert.equal((await s.withdraw({ 'X-Sthang-Contributor-Token': crypto.randomUUID() })).status, 403);
  assert.equal((await s.upload()).status, 403);
  assert.equal(s.row(), undefined);
  assert.equal(s.objects.size, 0);
});

test('the upgraded desktop re-enrolls an acknowledged legacy withdrawal against the Worker', async (t) => {
  const s = contributionService(t);
  assert.equal((await s.upload()).status, 201);
  assert.equal((await (await s.withdraw()).json()).withdrawn, true);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-legacy-withdrawal-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { register } = await import('tsx/esm/api');
  const loader = register({ namespace: 'legacy-withdrawal' });
  t.after(() => loader.unregister());
  const { config } = await loader.import('../apps/server/src/config.ts', import.meta.url);
  config.contributionStateFile = path.join(root, 'state.json');
  config.profileFile = path.join(root, 'profile.json');
  const { contributionStore } = await loader.import('../apps/server/src/services/contribution-store.ts', import.meta.url);
  const setConsent = (consent) => fs.writeFile(config.profileFile, JSON.stringify({
    version: 1, preferences: { khmerContributionConsent: consent },
  }));
  const readState = async () => JSON.parse(await fs.readFile(config.contributionStateFile, 'utf8'));
  // Older desktops kept both credentials and the minimized receipt after the Worker acknowledged deletion.
  await fs.writeFile(config.contributionStateFile, JSON.stringify({
    version: 1, active: false, withdrawalPending: false,
    contributorId: s.sample.contributorId, withdrawalToken: s.contributorToken,
    candidates: [{ id: s.sample.candidateId, projectId: 'legacy', receiptId: s.row().receipt_id, status: 'withdrawn' }],
  }));
  await setConsent('granted');
  await contributionStore.syncConsent();
  const enrolled = await readState();
  assert.equal(enrolled.active, true);
  assert.ok(enrolled.contributorId && enrolled.contributorId !== s.sample.contributorId);
  assert.ok(enrolled.withdrawalToken && enrolled.withdrawalToken !== s.contributorToken);
  assert.equal((await s.upload()).status, 403);
  assert.equal((await s.fetch('/v1/contributions', {
    ...s.sample, candidateId: 'b'.repeat(32), contributorId: enrolled.contributorId,
  }, { 'X-Sthang-Contributor-Token': enrolled.withdrawalToken })).status, 201);

  // An ordinary consent toggle must keep the credentials for the new remote sample,
  // even if its upload acknowledgement was lost and only the old receipt remains locally.
  await setConsent('declined');
  await contributionStore.syncConsent();
  // An older desktop rewrites known top-level fields and retains the receipt entries.
  const paused = await readState();
  await fs.writeFile(config.contributionStateFile, JSON.stringify({
    version: 1, active: false, withdrawalPending: false, candidates: paused.candidates,
    contributorId: paused.contributorId, withdrawalToken: paused.withdrawalToken, joinedAt: paused.joinedAt,
  }));
  await setConsent('granted');
  await contributionStore.syncConsent();
  const resumed = await readState();
  assert.ok(resumed.contributorId === enrolled.contributorId);
  assert.ok(resumed.withdrawalToken === enrolled.withdrawalToken);
  assert.equal(s.row().status, 'withdrawn');
  assert.equal(s.objects.size, 1);

  // Drop the first successful deletion response after the Worker has removed the
  // new sample. Only an authenticated retry may retire the desktop credentials.
  config.contributionEndpoint = 'https://test.invalid';
  const acknowledgements = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, config.contributionEndpoint + '/v1/contributors/' + enrolled.contributorId + '/withdraw');
    assert.ok(new Headers(init.headers).get('X-Sthang-Contributor-Token') === enrolled.withdrawalToken);
    const response = await worker.fetch(new Request(url, init), s.env);
    acknowledgements.push(response.status);
    if (acknowledgements.length === 1) throw new Error('Lost acknowledgement');
    return response;
  });
  await setConsent('declined');
  await contributionStore.requestWithdrawal();
  await contributionStore.syncPending();
  assert.equal(s.objects.size, 0);
  await setConsent('granted');
  await contributionStore.syncConsent();
  const pending = await readState();
  assert.equal(pending.withdrawalPending, true);
  assert.equal(pending.active, false);
  assert.ok(pending.contributorId === enrolled.contributorId);
  assert.ok(pending.withdrawalToken === enrolled.withdrawalToken);
  await contributionStore.syncPending();
  const retired = await readState();
  assert.deepEqual(acknowledgements, [200, 200]);
  assert.equal(retired.withdrawalPending, false);
  assert.ok(retired.contributorId === undefined && retired.withdrawalToken === undefined);
});

test('wrong withdrawal token does not alter matched contribution data', async (t) => {
  const s = contributionService(t);
  assert.equal((await s.upload()).status, 201);
  assert.equal((await s.withdraw({ 'X-Sthang-Contributor-Token': crypto.randomUUID() })).status, 403);
  assert.equal(s.row().status, 'submitted');
  assert.equal(s.row().original_text, s.sample.originalText);
  assert.equal(s.objects.size, 1);
  assert.equal((await s.withdraw()).status, 200);
  assert.equal(s.row().status, 'withdrawn');
  assert.equal(s.objects.size, 0);
  assert.equal((await s.upload()).status, 403);
  assert.equal((await s.upload({ contributorId: crypto.randomUUID(), candidateId: 'b'.repeat(32) })).status, 201);
});

test('a duplicate during the reserved R2 upload keeps one receipt and the winning audio', async (t) => {
  const s = contributionService(t);
  const put = s.env.CORPUS.put;
  let duplicate;
  s.env.CORPUS.put = async (...args) => {
    if (args[2].onlyIf.etagMatches) {
      s.env.CORPUS.put = put;
      assert.deepEqual((await (await s.statuses()).json()).samples, []);
      assert.equal((await s.review('verified')).status, 409);
      duplicate = await s.upload();
    }
    return put(...args);
  };
  const first = await s.upload();
  assert.deepEqual([first.status, duplicate.status].sort(), [200, 201]);
  assert.deepEqual(await first.json(), await duplicate.json());
  assert.equal(s.objects.get(s.row().object_key).size, waveBytes().length);
  assert.equal((await s.review('verified')).status, 200);
});

test('withdrawal cancels both a late marker and a private write that already passed the D1 check', async (t) => {
  for (const duringPrivateWrite of [false, true]) {
    const s = contributionService(t);
    const put = s.env.CORPUS.put;
    s.env.CORPUS.put = async (...args) => {
      if (Boolean(args[2].onlyIf.etagMatches) === duringPrivateWrite) {
        s.env.CORPUS.put = put;
        assert.equal((await s.withdraw()).status, 200);
        assert.equal((await s.upload({ candidateId: 'b'.repeat(32) })).status, 403);
      }
      return put(...args);
    };
    assert.ok([403, 409].includes((await s.upload()).status));
    assert.equal(s.row().status, 'withdrawn');
    assert.equal(s.row().original_text, '');
    assert.equal(s.objects.size, 0);
    assert.equal((await s.review('verified')).status, 409);
  }
});

test('withdrawal between contributor claim and sample reservation admits no upload', async (t) => {
  const s = contributionService(t);
  const prepare = s.env.DB.prepare;
  s.env.DB.prepare = (query) => {
    const statement = prepare(query);
    if (!query.startsWith('INSERT INTO samples')) return statement;
    return { bind(...args) {
      const reservation = statement.bind(...args);
      return { async run() {
        assert.equal((await s.withdraw()).status, 200);
        return reservation.run();
      } };
    } };
  };
  assert.equal((await s.upload()).status, 403);
  assert.equal(s.row(), undefined);
  assert.equal(s.objects.size, 0);
});

test('an interrupted R2 success can be committed by an exact retry without replacing the audio', async (t) => {
  const s = contributionService(t);
  const put = s.env.CORPUS.put;
  let audioWrites = 0;
  s.env.CORPUS.put = (...args) => {
    const result = put(...args);
    if (args[2].onlyIf.etagMatches) {
      audioWrites++;
      throw new Error('request interrupted after audio write');
    }
    return result;
  };
  await assert.rejects(s.upload(), /interrupted/);
  assert.deepEqual((await (await s.statuses()).json()).samples, []);
  const different = waveBytes();
  different[44]++;
  assert.equal((await s.upload(withAudio(different, 1560))).status, 409);
  assert.equal((await s.upload()).status, 201);
  assert.equal((await s.review('verified')).status, 200);
  assert.equal(audioWrites, 1);
});

test('a pre-withdrawal audio write cannot use a replacement reservation left by an interrupted duplicate', async (t) => {
  const s = contributionService(t);
  const put = s.env.CORPUS.put;
  const secondMarker = Promise.withResolvers();
  const withdrawn = Promise.withResolvers();
  let markers = 0;
  s.env.CORPUS.put = async (...args) => {
    if (args[2].onlyIf.etagDoesNotMatch) {
      if (++markers === 2) {
        secondMarker.resolve();
        await withdrawn.promise;
        put(...args);
        throw new Error('request interrupted after R2 reservation');
      }
    } else {
      const duplicate = s.upload();
      await secondMarker.promise;
      assert.equal((await s.withdraw()).status, 200);
      withdrawn.resolve();
      await assert.rejects(duplicate, /interrupted/);
    }
    return put(...args);
  };
  const response = await s.upload();
  assert.ok([403, 409].includes(response.status));
  assert.equal(s.row().status, 'withdrawn');
  assert.equal(s.objects.size, 0);
});

test('failed terminal cleanup remains sweepable for rejection and withdrawal, including legacy rows', async (t) => {
  for (const action of ['reject', 'withdraw']) {
    const s = contributionService(t);
    assert.equal((await s.upload()).status, 201);
    const remove = s.env.CORPUS.delete;
    s.env.CORPUS.delete = () => { throw new Error('temporary storage failure'); };
    assert.equal((await (action === 'reject' ? s.review('rejected') : s.withdraw())).status, 503);
    assert.equal(s.row().corrected_text, '');
    assert.ok(s.objects.has(s.row().object_key));
    assert.equal((await s.review('verified')).status, 409);
    await assert.rejects(cleanupExpiredSubmitted(s.env), /temporary/);
    s.env.CORPUS.delete = remove;
    assert.equal(await cleanupExpiredSubmitted(s.env), 1);
    assert.equal(await cleanupExpiredSubmitted(s.env), 0);
    assert.equal(s.objects.size, 0);
    assert.equal((await (action === 'reject' ? s.review('rejected') : s.withdraw())).status, 200);
  }
});

test('retention deletes only rows whose conditional expiry beats QA approval', async (t) => {
  const s = contributionService(t);
  const old = '2020-01-01T00:00:00.000Z';
  await s.upload();
  await s.upload({ candidateId: 'b'.repeat(32) });
  s.sql.prepare('UPDATE samples SET created_at = ?').run(old);
  const batch = s.env.DB.batch;
  s.env.DB.batch = async (statements) => {
    s.env.DB.batch = batch;
    assert.equal((await s.review('verified')).status, 200);
    return batch(statements);
  };
  assert.equal(await cleanupExpiredSubmitted(s.env), 1);
  assert.equal(s.objects.size, 1);
  assert.equal(s.row().status, 'verified');
  assert.ok(s.objects.has(s.row().object_key));
  const expired = s.sql.prepare("SELECT * FROM samples WHERE status='rejected'").get();
  assert.equal(expired.rejection_reason, 'expired-unverified');
  assert.equal(expired.original_text, '');
});

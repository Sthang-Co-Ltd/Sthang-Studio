import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import test from 'node:test';
import analytics from '../infra/analytics-worker/src/index.mjs';
import signer, {
  STUDIO_REPOSITORY, STUDIO_REPOSITORY_ID, STUDIO_SIGNING_ACTOR_ID, STUDIO_SIGNING_ACTOR_LOGIN,
} from '../infra/ota-signer/src/index.mjs';

test('the analytics HTTP route rejects free text before any processor call and forwards only accepted properties', async (t) => {
  const forwarded = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const { event, properties } = JSON.parse(init.body);
    forwarded.push({ event, properties });
    return new Response(null, { status: 202 });
  });
  const base = { app_version: '0.90.0', platform: 'darwin' };
  const installationId = randomUUID();
  const send = (properties) => analytics.fetch(new Request('https://test.invalid/v1/events', {
    method: 'POST', body: JSON.stringify({ schemaVersion: 1, event: 'export_completed', installationId, properties }),
  }), { ANALYTICS_PROJECT_KEY: randomUUID() });
  for (const key of ['app_version', 'platform', 'job_type', 'caption_count_bucket', 'duration_bucket',
    'timing_ms_bucket', 'approval_count_bucket', 'warning_count_bucket', 'result']) {
    assert.equal((await send({ ...base, [key]: 'unrecognized value' })).status, 400);
  }
  assert.equal(forwarded.length, 0);
  const properties = { ...base, duration_bucket: '<=60', result: 'captioned-video' };
  assert.equal((await send(properties)).status, 202);
  assert.deepEqual(forwarded, [{ event: 'export_completed',
    properties: { ...properties, $process_person_profile: false, $geoip_disable: true } }]);
});

test('delivery-only history and concurrent deliveries cannot repeat an owner operation', async (t) => {
  const operation = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let executions = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    executions++;
    entered.resolve();
    return operation.promise;
  });
  const legacyKey = 'audit/webhook/' + randomUUID() + '.json';
  const store = new Map([[legacyKey, { key: legacyKey, uploaded: new Date('2026-01-01T00:00:00Z') }]]);
  let listings = 0;
  const env = {
    STUDIO_GITHUB_WEBHOOK_SECRET: randomUUID(),
    STUDIO_UPDATES: {
      get: (key) => store.get(key),
      list: ({ prefix }) => {
        listings++;
        return { objects: [...store.values()].filter((object) => object.key.startsWith(prefix)) };
      },
      put(key, bytes, options) {
        if (options?.onlyIf?.etagDoesNotMatch === '*' && store.has(key)) return null;
        const object = { key, uploaded: new Date(), arrayBuffer: () => bytes, json: () => JSON.parse(bytes) };
        store.set(key, object);
        return object;
      },
    },
  };
  const owner = { id: STUDIO_SIGNING_ACTOR_ID, login: STUDIO_SIGNING_ACTOR_LOGIN };
  const payload = {
    action: 'created', repository: { full_name: STUDIO_REPOSITORY, id: STUDIO_REPOSITORY_ID },
    issue: { state: 'open', title: 'release: local fixture', number: 31 }, sender: owner,
    comment: { id: 345, body: '/studio-ota-promote-macos', author_association: 'OWNER', user: owner,
      created_at: '2026-01-01T00:00:00Z' },
  };
  const deliver = (id) => {
    const bytes = JSON.stringify(payload);
    const signature = createHmac('sha256', env.STUDIO_GITHUB_WEBHOOK_SECRET).update(bytes).digest('hex');
    return signer.fetch(new Request('https://test.invalid/github/webhook', {
      method: 'POST', body: bytes, headers: {
        'x-github-event': 'issue_comment', 'x-github-delivery': id, 'x-hub-signature-256': 'sha256=' + signature,
      },
    }), env);
  };
  assert.equal((await deliver(randomUUID())).status, 409);
  assert.equal(executions, 0);
  payload.comment.id++;
  payload.comment.created_at = '2026-01-02T00:00:00Z';
  const first = deliver(randomUUID());
  await entered.promise;
  assert.deepEqual(await (await deliver(randomUUID())).json(), { ok: true, duplicate: true });
  operation.resolve(new Response(null, { status: 503 }));
  assert.equal((await first).status, 502);
  assert.deepEqual(await (await deliver(randomUUID())).json(), { ok: true, duplicate: true });
  assert.equal(executions, 1);
  assert.equal(listings, 1);
});

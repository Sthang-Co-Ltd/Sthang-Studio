import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkpointHash, verifyInstalledState, verifyUploadedMedia } from '../scripts/ci/installed-state.mjs';
import { inputsFromLog } from '../maintainers/release/github.mjs';
import {
  draftNames, identity, outward, platforms, recoveryNames, repository,
} from '../maintainers/release/model.mjs';
import { parseReleaseArgs, runRelease } from '../maintainers/release/orchestrate.mjs';
import { prepareRelease } from '../maintainers/release/prepare.mjs';
import { createRunner } from '../maintainers/release/runner.mjs';
import { signDocument, sha256 } from '../scripts/update-protocol.mjs';
import { keys, trust, macTrust, unsignedManifest, unsignedMacManifest } from './fixtures/update-protocol.mjs';
import { STUDIO_SIGNING_ACTOR_ID, STUDIO_SIGNING_ACTOR_LOGIN } from '../infra/ota-signer/src/signer-core.mjs';

const version = '1.2.3';
const tag = `v${version}`;
const commit = '1'.repeat(40);
const otherCommit = '2'.repeat(40);
const epoch = Date.parse('2026-12-01T00:00:00Z');
const defined = platforms(version);
const [win, mac] = defined;
const operator = { id: STUDIO_SIGNING_ACTOR_ID, login: STUDIO_SIGNING_ACTOR_LOGIN };
const json = (value) => Buffer.from(JSON.stringify(value));
const commandResult = (value, code = 0) => ({
  bytes: Buffer.isBuffer(value) ? value : typeof value === 'string' ? Buffer.from(value) : json(value),
  code,
});

async function applyJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, json(value));
}

test('native acceptance fails closed before a missing or corrupted history snapshot can pass on its index', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-checkpoint-test-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = { id: 'sample', media: { filename: 'synthetic.wav', size: 96044 } };
  const upload = path.join(root, 'uploads', project.media.filename);
  await assert.rejects(verifyUploadedMedia(root, project), { code: 'ENOENT' });
  await fs.mkdir(path.dirname(upload), { recursive: true });
  await fs.writeFile(upload, Buffer.alloc(project.media.size));
  await assert.rejects(verifyUploadedMedia(root, project), /changed source media/);
  const history = [{ id: 'original', source: 'text-edit', captionCount: 2 }];
  const file = path.join(root, 'data', 'history', project.id, 'original.json');
  const captions = [
    { id: 'fixture-one', startMs: 100, endMs: 1400, text: 'សួស្តី' },
    { id: 'fixture-two', startMs: 1600, endMs: 2800, text: 'Cambodi', approved: false, timingLocked: false, textLocked: false },
  ];
  const snapshot = { ...project, captions, transcriptionContext: { description: 'Synthetic studio timing check', vocabulary: ['កម្ពុជា'] } };
  const payload = { ...history[0], projectId: project.id, snapshot };
  await assert.rejects(checkpointHash(root, project, history), { code: 'ENOENT' });
  await applyJson(file, payload);
  assert.equal(await checkpointHash(root, project, history), sha256(json(payload)));
  for (const change of [{ text: 'Cambodia' }, { approved: true }, { timingLocked: true }, { textLocked: true }]) {
    await applyJson(file, { ...payload, snapshot: { ...snapshot, captions: [captions[0], { ...captions[1], ...change }] } });
    await assert.rejects(checkpointHash(root, project, history), /pre-edit checkpoint/);
  }
  await assert.rejects(checkpointHash(root, project, [{ ...history[0], id: '../outside' }]), /caption history/);
  // This root is never an eligible installation, including on a hosted runner.
  await assert.rejects(verifyInstalledState({ mode: 'seed', version, stateRoot: root, receipt: path.join(root, 'receipt.json') }),
    /isolated native runner|installation root/);
});

const provenanceStep = 'Record release dispatch inputs';
const checkoutStep = (platform) => platform.suffix ? 'Check out read-only workflow source'
  : 'Check out reviewed native-acceptance harness read-only';

function logStep(platform, step, lines) {
  const job = platform.suffix ? 'Native macOS 15 arm64 recovery, OTA and rollback'
    : 'Real Windows bootstrap and fixture-signed OTA rollback';
  return lines.map((line) => `${job}\t${step}\t2026-12-01T00:01:00.0000000Z ${line}`).join('\n');
}

function logGroup(platform, inputs, step = provenanceStep) {
  const command = step === checkoutStep(platform) ? 'actions/checkout@v4' : 'printf candidate_commit=%s';
  const lines = [`##[group]Run ${command}`, '\x1b[36;1menv:\x1b[0m', '  CI: true',
    '  STUDIO_CANDIDATE_COMMIT: ' + inputs.candidate_commit,
    '  STUDIO_RECOVERY_SHA256: ' + inputs.recovery_sha256,
    '  STUDIO_OTA_SHA256: ' + inputs.ota_sha256];
  if (platform.suffix) lines.push('  STUDIO_CANDIDATE_TAG: ' + inputs.candidate_tag);
  return logStep(platform, step, [...lines, '##[endgroup]']);
}

function inputLog(platform, inputs, historical = false) {
  const setup = logStep(platform, 'Set up job', ['##[group]Operating System', 'Hosted runner', '##[endgroup]']);
  const checkout = historical ? logGroup(platform, inputs, checkoutStep(platform))
    : logStep(platform, checkoutStep(platform), ['##[group]Run actions/checkout@v4', '##[endgroup]']);
  return [setup, ...(historical ? [] : [logGroup(platform, inputs)]), checkout].join('\n');
}

async function fixture(t, { built = true, released = false } = {}) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-release-test-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const root = path.join(folder, 'source');
  const workDir = path.join(folder, 'release');
  const dir = path.join(workDir, tag);
  await fs.mkdir(root);
  await applyJson(path.join(root, 'package.json'), { devDependencies: { wrangler: '4.143.0' } });
  await applyJson(path.join(root, 'package-lock.json'), { packages: { 'node_modules/wrangler': { version: '4.143.0' } } });
  await applyJson(path.join(root, 'node_modules/wrangler/package.json'), { version: '4.143.0' });
  const state = {
    root, workDir, dir, main: commit, localCommit: commit, sourceVersion: version, now: epoch + 60_000,
    issue: null, release: null, tagCommit: null, comments: [], mutations: [], runCalls: 0,
    staged: new Map(), runs: new Map(defined.map(({ workflow }) => [workflow, []])), attempts: new Map(),
    signer: new Map(), public: new Map(), manifests: new Map(), files: new Map(), trusts: new Map(),
  };
  const pair = keys();
  for (const platform of defined) {
    const root = platform.suffix ? macTrust(pair.publicKeyHex) : trust(pair.publicKeyHex);
    state.trusts.set(platform.trust, root);
    for (const name of [platform.recovery, platform.ota]) {
      const bytes = Buffer.from('test artifact ' + name);
      state.files.set(name, bytes);
      state.files.set(name + '.sha256', Buffer.from(`${sha256(bytes)}  ${name}\r\n`));
    }
    const manifest = (platform.suffix ? unsignedMacManifest : unsignedManifest)({
      version, package: {
        url: `https://updates.sthang.app/studio/${platform.route}/${tag}/${platform.ota}`,
        sha256: sha256(state.files.get(platform.ota)), sizeBytes: state.files.get(platform.ota).length, unpackedSizeBytes: 100,
      },
      ...(platform.suffix ? { source: { ...unsignedMacManifest().source, commit } } : {}),
    });
    state.files.set(platform.manifest, json(manifest));
    state.manifests.set(platform.name, manifest);
  }
  const artifacts = Object.fromEntries([...state.files].map(([name, bytes]) => [name, identity(bytes)]));
  const expected = (platform) => ({
    candidate_commit: commit, recovery_sha256: artifacts[platform.recovery].sha256,
    ota_sha256: artifacts[platform.ota].sha256, ...(platform.suffix ? { candidate_tag: tag } : {}),
  });
  state.mockDraft = () => {
    state.release = {
      id: 3, tag_name: tag, draft: true, prerelease: true, target_commitish: commit,
      body: '**Sthang Studio 1.2.3 - Public Beta**\n\n### Improvements\n\nNative recovery for Windows and Apple Silicon.\n',
      assets: [...state.files].map(([name, bytes], index) => ({
        id: index + 1, name, size: bytes.length, digest: 'sha256:' + sha256(bytes),
        state: 'uploaded', updated_at: new Date(epoch + 10_000).toISOString(),
      })),
    };
  };
  state.mockPublication = () => {
    state.release.draft = false;
    state.tagCommit = commit;
    state.release.published_at = new Date(state.now).toISOString();
    const kept = defined.flatMap(recoveryNames);
    state.release.assets = state.release.assets.filter((asset) => kept.includes(asset.name));
    for (const asset of state.release.assets) {
      state.public.set(`https://github.com/${repository}/releases/download/${tag}/${asset.name}`, state.files.get(asset.name));
    }
  };
  state.mockRun = (platform, overrides = {}, inputs = expected(platform)) => {
    const runs = state.runs.get(platform.workflow);
    const value = {
      id: platform.suffix ? 200 + runs.length : 100 + runs.length, event: 'workflow_dispatch', head_branch: 'main',
      head_sha: commit, path: `.github/workflows/${platform.workflow}`, run_attempt: 1,
      status: 'completed', conclusion: 'success', created_at: new Date(state.now - 1000).toISOString(),
      updated_at: new Date(state.now - 500).toISOString(),
      log: inputLog(platform, inputs ?? expected(platform), inputs === null), ...overrides,
    };
    runs.push(value);
    state.attempts.set(`${value.id}/${value.run_attempt}`, { ...value });
    return value.id;
  };
  state.mockAttempt = (platform, overrides) => {
    const run = state.runs.get(platform.workflow).at(-1);
    run.run_attempt += 1;
    state.attempts.set(`${run.id}/${run.run_attempt}`, { ...run, ...overrides });
  };
  state.mockIssue = () => { state.issue = { number: 145, title: `release: Sthang Studio ${version} Windows and Apple Silicon OTA`, state: 'open' }; };
  state.mockSigned = (platform, { bytes = state.files.get(platform.ota), invalid = false } = {}) => {
    const base = `https://updates.sthang.app/studio/${platform.route}/${tag}`;
    const root = state.trusts.get(platform.trust);
    const unsigned = state.manifests.get(platform.name);
    const manifest = signDocument({ ...unsigned, package: { ...unsigned.package, sha256: sha256(bytes), sizeBytes: bytes.length } },
      pair.privateKey, root.keyId);
    if (invalid) manifest.package.unpackedSizeBytes += 1;
    const manifestBytes = json(manifest);
    const manifestSha256 = sha256(manifestBytes);
    const packageSha256 = sha256(bytes);
    const packageSizeBytes = bytes.length;
    const issueNumber = state.issue.number;
    state.public.set(base + '/release.json', manifestBytes);
    state.public.set(base + '/' + platform.ota, bytes);
    state.public.set(base + '/release-attestation.json', json(signDocument({
      schemaVersion: 1, operation: 'release-attestation', version, platform: platform.name,
      product: 'sthang-studio', channel: 'preview', source: { repository, commit, issueNumber },
      manifestSha256, packageSha256, packageSizeBytes,
    }, pair.privateKey, root.keyId)));
    state.signer.set(platform.name, {
      schemaVersion: 1, operation: 'release-signed', product: 'sthang-studio', sourceCommit: commit,
      version, issueNumber, manifestSha256, packageSha256, packageSizeBytes,
    });
  };
  state.mockPointer = (platform, pointerVersion = version) => {
    const root = state.trusts.get(platform.trust);
    const signer = state.signer.get(platform.name);
    const value = json(signDocument({
      schemaVersion: 1, product: 'sthang-studio', platform: platform.name, channel: 'preview',
      version: pointerVersion, manifestSha256: signer.manifestSha256,
      manifestUrl: `https://updates.sthang.app/studio/${platform.route}/v${pointerVersion}/release.json`,
    }, pair.privateKey, root.keyId));
    state.public.set(root.endpoint, value);
    signer.operation = 'latest-promoted';
    signer.latestSha256 = sha256(value);
  };
  state.mockStaging = async () => {
    for (const platform of defined) {
      state.staged.set(platform.name, state.files.get(platform.ota));
      await applyJson(path.join(dir, `stage-${platform.name}.json`),
        { version, commit, package: artifacts[platform.ota] });
    }
  };
  state.mockAcceptedDraft = () => { state.mockDraft(); for (const platform of defined) state.mockRun(platform); };
  state.mockFullRelease = () => {
    state.mockAcceptedDraft();
    state.mockIssue();
    for (const platform of defined) {
      state.mockSigned(platform);
      state.mockPointer(platform);
    }
    state.mockPublication();
  };
  if (built) {
    await fs.mkdir(dir, { recursive: true });
    for (const [name, bytes] of state.files) await fs.writeFile(path.join(dir, name), bytes);
    await applyJson(path.join(dir, 'build.json'), {
      schemaVersion: 1, version, commit, builtAt: new Date(epoch).toISOString(), artifacts,
    });
  }
  if (released) state.mockFullRelease();

  function git(args) {
    if (args[0] === 'worktree') return `worktree ${root}\0\0`;
    if (args[0] === '-C') return commandResult('', 128);
    if (args[0] === 'remote') return `https://github.com/${repository}.git`;
    if (args[0] === 'ls-remote') return args.slice(2).flatMap((ref) => {
      if (ref === 'refs/heads/main') return `${state.main}\t${ref}`;
      if (state.tagCommit && ref === 'refs/tags/' + tag) return `${state.tagCommit}\t${ref}`;
      return [];
    }).join('\n');
    if (args[0] === 'rev-parse') return args[1] === 'HEAD' ? state.localCommit : commandResult('', 1);
    if (args[0] === 'status') return '';
    if (args[1]?.endsWith(':package.json')) return { version: state.sourceVersion };
    if (args[1]?.includes(':release-notes/')) return 'Fixture release notes.\n';
    if (args[1]?.startsWith(`${commit}:config/`)) return state.trusts.get(args[1].slice(commit.length + 1));
    assert.fail('Unexpected fake git command');
  }

  async function gh(args) {
    const endpoint = args.findLast((arg) => arg.startsWith('repos/'))?.split(repository + '/')[1];
    if (args[0] === 'release' && args[1] === 'create') {
      state.mutations.push('draft');
      assert.equal(args[args.indexOf('--target') + 1], commit);
      state.mockDraft();
      state.release.body = await fs.readFile(args[args.indexOf('--notes-file') + 1], 'utf8');
      return '';
    }
    if (args[0] === 'run') {
      const run = state.attempts.get(`${args[2]}/${args[args.indexOf('--attempt') + 1]}`);
      assert.ok(run);
      return run.log ?? '';
    }
    if (args.at(-1) === 'user') return operator;
    if (endpoint?.startsWith('releases?')) return [state.release ? [state.release] : []];
    if (endpoint === 'releases/3') {
      if (args.includes('PATCH')) {
        const body = args.find((arg) => arg.startsWith('body='));
        assert.equal(args[args.indexOf(body) - 1], '-f');
        for (const field of ['draft=false', 'prerelease=true']) assert.equal(args[args.indexOf(field) - 1], '-F');
        state.mutations.push('publish');
        state.mockPublication();
        state.release.body = body.slice(5);
        state.afterPublish?.();
      }
      return state.release;
    }
    if (endpoint === 'releases/3/assets?per_page=100') {
      if (state.release.draft) state.beforePublish?.();
      return [state.release.assets];
    }
    if (endpoint?.startsWith('releases/assets/')) {
      const id = Number(endpoint.split('/').at(-1));
      const asset = state.release.assets.find((item) => item.id === id);
      if (args.includes('DELETE')) {
        state.mutations.push('delete ' + asset.name);
        state.release.assets = state.release.assets.filter((item) => item.id !== id);
        return '';
      }
      return state.files.get(asset.name);
    }
    if (endpoint?.startsWith('issues?')) return [state.issue ? [state.issue] : []];
    if (endpoint === 'issues') {
      state.mutations.push('issue');
      state.mockIssue();
      return state.issue;
    }
    if (endpoint?.startsWith('issues/145/comments')) {
      if (!args.includes('POST')) return [state.comments];
      const arg = args.find((item) => item.startsWith('body='));
      assert.equal(args[args.indexOf(arg) - 1], '-f');
      const body = arg.slice(5);
      const platform = body.endsWith('-macos') ? mac : win;
      state.mutations.push(body);
      state.comments.push({ body, user: operator });
      if (body.startsWith('/studio-ota-sign') && !state.signerPending) {
        state.mockSigned(platform, { bytes: state.wrongSignedBytes, invalid: state.invalidSignature });
        if (state.wrongSignerStatus) state.signer.get(platform.name).sourceCommit = otherCommit;
      } else if (body.startsWith('/studio-ota-promote')) {
        state.mockPointer(platform);
      }
      return '';
    }
    const workflow = defined.find(({ workflow }) => endpoint?.includes(`actions/workflows/${workflow}/`));
    if (workflow && endpoint.endsWith('/dispatches')) {
      state.mutations.push('dispatch ' + workflow.name);
      const inputs = Object.fromEntries(args.filter((arg) => arg.startsWith('inputs[')).map((arg) => {
        const [, key, value] = /^inputs\[([^\]]+)\]=(.*)$/.exec(arg);
        return [key, value];
      }));
      assert.deepEqual(inputs, expected(workflow));
      const dispatchedAt = new Date(state.now).toISOString();
      state.now += 1000;
      return { workflow_run_id: state.mockRun(workflow, { created_at: dispatchedAt, updated_at: dispatchedAt,
        ...state.dispatchOverride }, state.dispatchInputs ?? inputs) };
    }
    if (workflow) return [{ workflow_runs: state.runs.get(workflow.workflow) }];
    if (endpoint?.includes('/attempts/')) {
      const [, id, attempt] = /actions\/runs\/(\d+)\/attempts\/(\d+)/.exec(endpoint);
      return state.attempts.get(`${id}/${attempt}`);
    }
    if (endpoint?.startsWith('actions/runs/')) {
      return [...state.runs.values()].flat().find(({ id }) => id === Number(endpoint.split('/').at(-1)));
    }
    assert.fail('Unexpected fake GitHub command');
  }

  state.runner = {
    now: () => state.now,
    wait: async (ms) => { state.now += ms; },
    async fetch(url) {
      let bytes = state.public.get(url);
      if (url.startsWith('https://signer.sthang.app/')) {
        const signer = state.signer.get(url.includes('/macos-arm64/') ? mac.name : win.name);
        bytes = signer && json(signer);
      }
      return bytes ? new Response(bytes) : new Response(null, { status: 404 });
    },
    async run(program, args, options) {
      state.runCalls += 1;
      if (program === 'git') {
        const result = git(args);
        return result?.code !== undefined ? result : commandResult(result);
      }
      if (program === 'gh') return commandResult(await gh(args));
      if (program === 'powershell') {
        const platform = defined.find((candidate) => args.includes(candidate.stageScript));
        assert.equal(args[args.indexOf('-ExpectedSha256') + 1], artifacts[platform.ota].sha256);
        state.mutations.push('stage ' + platform.name);
        state.staged.set(platform.name, state.files.get(platform.ota));
      } else if (program === 'wrangler') {
        const platform = args[3].includes('/macos-arm64/') ? mac : win;
        if (!state.readbackFailure) {
          await fs.writeFile(args[args.indexOf('--file') + 1],
            state.badReadback === platform.name ? Buffer.from('unexpected stage') : state.staged.get(platform.name));
        }
      } else if (program === 'npm') {
        const command = args[1] ?? args[0];
        state.mutations.push(command);
        if (command.startsWith('package:')) {
          const output = path.join(options.cwd, 'release-artifacts');
          await fs.mkdir(output, { recursive: true });
          for (const [name, bytes] of state.files) await fs.writeFile(path.join(output, name), bytes);
          // The fake worktree is owned by the fixture; remove it when fake Git removes it.
        }
      } else assert.fail('Unexpected fake release process');
      return commandResult('');
    },
  };
  const run = state.runner.run;
  state.runner.run = async (program, args, options) => {
    if (program === 'git' && args[0] === 'worktree' && args[1] === 'remove') {
      await fs.rm(args.at(-1), { recursive: true, force: true });
    }
    return run(program, args, options);
  };
  state.go = (step, { yes = true } = {}) => runRelease({ step, version, workDir, yes },
    { root, runner: state.runner, limits: { acceptance: 20, actionsPoll: 10, signer: 20, signerPoll: 10 } });
  state.expected = expected;
  return state;
}

test('requires --yes before any runner or state interaction', async (t) => {
  const f = await fixture(t);
  for (const step of Object.keys(outward)) await assert.rejects(f.go(step, { yes: false }), /Supply --yes/);
  assert.equal(f.runCalls, 0);
  assert.deepEqual(f.mutations, []);
  assert.throws(() => parseReleaseArgs(['status', '--version', '01.2.3'], f.workDir), /X.Y.Z/);
});

test('historical status binds to the tag and acting steps stop when main moves', async (t) => {
  const f = await fixture(t, { released: true });
  f.main = otherCommit;
  const status = await f.go('status');
  assert.equal(status.ok, true);
  assert.match(status.lines[0], /bound to tag/);
  for (const step of ['build', ...Object.keys(outward)]) await assert.rejects(f.go(step), /origin\/main moved/);
  assert.deepEqual(f.mutations, []);
});

test('rejects a tag on the wrong commit and a package version mismatch', async (t) => {
  const f = await fixture(t);
  f.tagCommit = otherCommit;
  await assert.rejects(f.go('draft'), /tag points to a different commit/);
  f.tagCommit = null;
  f.sourceVersion = '1.2.4';
  await assert.rejects(f.go('build'), /version does not match/);
});

test('rejects extra, missing, and hash-mismatched draft assets', async (t) => {
  const f = await fixture(t);
  f.mockDraft();
  const good = structuredClone(f.release.assets);
  f.release.assets.push({ ...good[0], name: 'extra.zip' });
  await assert.rejects(f.go('draft'), /extra or duplicate asset/);
  f.release.assets = good.slice(1);
  await assert.rejects(f.go('accept'), /missing .*\.zip/);
  f.release.assets = good;
  f.release.assets[0].digest = 'sha256:' + '0'.repeat(64);
  await assert.rejects(f.go('draft'), /asset SHA-256 mismatch/);
});

test('rejects failure, old runs, wrong commit, wrong hash, and mismatched dispatch inputs', async (t) => {
  const f = await fixture(t);
  f.mockDraft();
  f.mockRun(win, { created_at: new Date(epoch).toISOString() });
  f.mockRun(win, { head_sha: otherCommit });
  f.mockRun(win, {}, { ...f.expected(win), recovery_sha256: 'f'.repeat(64) });
  f.mockRun(mac);
  await assert.rejects(f.go('stage'), /windows-x64 acceptance missing/);
  f.mockRun(win, { conclusion: 'failure' });
  await assert.rejects(f.go('stage'), /windows-x64 acceptance failed/);
  f.runs.get(win.workflow).pop();
  f.dispatchInputs = { ...f.expected(win), ota_sha256: 'f'.repeat(64) };
  await assert.rejects(f.go('accept'), /acceptance different/);
  assert.deepEqual(f.mutations, ['dispatch windows-x64']);
});

test('checks the creation time and original attempt for the returned dispatch ID', async (t) => {
  const f = await fixture(t);
  f.mockDraft();
  f.mockRun(mac);
  f.dispatchOverride = { created_at: new Date(epoch).toISOString() };
  await assert.rejects(f.go('accept'), /dispatch time/);
  f.dispatchOverride = { run_attempt: 2 };
  await assert.rejects(f.go('accept'), /run or attempt does not bind/);
});

test('uses the newest matching run by creation time, including unsuccessful runs', async (t) => {
  const f = await fixture(t);
  f.mockAcceptedDraft();
  f.mockRun(win, { created_at: new Date(f.now - 2000).toISOString() });
  f.mockRun(win, { created_at: new Date(f.now - 800).toISOString(), conclusion: 'failure' });
  f.mockRun(win, { created_at: new Date(f.now - 700).toISOString() }, { ...f.expected(win), ota_sha256: 'f'.repeat(64) });
  await assert.rejects(f.go('stage'), /windows-x64 acceptance failed \(run 102\)/);
  f.mockRun(win, { created_at: new Date(f.now - 600).toISOString(), status: 'in_progress', conclusion: null });
  await assert.rejects(f.go('stage'), /windows-x64 acceptance pending \(run 104\)/);
  f.mockRun(win, { created_at: new Date(f.now - 550).toISOString(), conclusion: 'cancelled' });
  await assert.rejects(f.go('stage'), /windows-x64 acceptance failed \(run 105\)/);
  assert.deepEqual(f.mutations, []);
});

test('a failed rerun blocks even when the run record and the first attempt show success', async (t) => {
  const f = await fixture(t);
  f.mockAcceptedDraft();
  f.mockAttempt(win, { conclusion: 'failure' });
  await assert.rejects(f.go('sign'), /windows-x64 acceptance failed \(run 100, attempt 2\)/);
  assert.deepEqual(f.mutations, []);
});

test('the latest attempt must have finished before the acting step and publication', async (t) => {
  const f = await fixture(t, { released: true });
  f.mockAttempt(win, { updated_at: new Date(f.now + 1000).toISOString() });
  await assert.rejects(f.go('promote'), /completion before verification is unproven/);
  f.now += 2000;
  for (const step of ['stage', 'sign', 'publish', 'promote']) {
    await assert.rejects(f.go(step), /attempt did not complete before publication/);
  }
  // Even a newly dispatched matching run cannot displace prepublication evidence.
  f.mockRun(win);
  const status = await f.go('status');
  assert.equal(status.ok, false);
  assert.match(status.lines.find((line) => line.startsWith('accept:')), /run 101.*did not complete before publication/);
  assert.deepEqual(f.mutations, []);
});

test('GitHub step log byte-order marks preserve the first group and all evidence checks', async (t) => {
  const f = await fixture(t);
  for (const platform of defined) {
    const expected = f.expected(platform);
    const withMarkers = (log) => log.replace(/\t(2026-\S+ ##\[group\])/g, '\t\uFEFF$1');
    const log = withMarkers(inputLog(platform, expected));
    assert.ok(log.includes(provenanceStep + '\t\uFEFF2026-'));
    assert.deepEqual(inputsFromLog(log, platform), { state: 'verified', inputs: expected });
    const historical = withMarkers(inputLog(platform, expected, true));
    assert.equal(inputsFromLog(historical, platform).state, 'unverifiable');
    const duplicate = withMarkers(logGroup(platform, expected));
    assert.equal(inputsFromLog(historical + '\n' + duplicate, platform).state, 'failed');
    assert.equal(inputsFromLog(log + '\n' + duplicate, platform).state, 'failed');
    assert.equal(inputsFromLog(log.replace(/.*STUDIO_RECOVERY_SHA256:.*/, ''), platform).state, 'failed');
    assert.equal(inputsFromLog(log.replace('STUDIO_OTA_SHA256: ', 'STUDIO_OTA_SHA256: \uFEFF'), platform).state, 'failed');
    const mismatch = { ...expected, ota_sha256: 'f'.repeat(64) };
    assert.deepEqual(inputsFromLog(withMarkers(inputLog(platform, mismatch)), platform), { state: 'verified', inputs: mismatch });
  }
});

test('reads only the first env block in the first pre-checkout provenance group', async (t) => {
  const f = await fixture(t);
  const missing = { state: 'unverifiable', reason: 'workflow predates the input-provenance step' };
  for (const platform of defined) {
    const expected = f.expected(platform);
    const log = inputLog(platform, expected);
    const historical = inputLog(platform, expected, true);
    const group = logGroup(platform, expected);
    const invalidGroup = logGroup(platform, { ...expected, ota_sha256: 'f'.repeat(64) });
    const printedByCandidate = logGroup(platform, expected, 'Verify exact assets and exercise native installer');
    assert.deepEqual(inputsFromLog(log, platform), { state: 'verified', inputs: expected });
    assert.deepEqual(inputsFromLog(historical, platform), missing);
    assert.deepEqual(inputsFromLog(historical + '\n' + printedByCandidate, platform), missing);
    assert.deepEqual(inputsFromLog(log + '\n' + printedByCandidate, platform), { state: 'verified', inputs: expected });
    assert.equal(inputsFromLog(historical + '\n' + group, platform).state, 'failed');
    assert.equal(inputsFromLog(log + '\n' + group, platform).state, 'failed');
    assert.equal(inputsFromLog(log.replace(/.*STUDIO_OTA_SHA256:.*/, ''), platform).state, 'failed');
    const secondEnv = invalidGroup.split('\n').slice(1, -1).join('\n');
    const withSecondEnv = log.replace(group, group.split('\n').slice(0, -1).join('\n') + '\n' + secondEnv + '\n' + group.split('\n').at(-1));
    assert.deepEqual(inputsFromLog(withSecondEnv, platform), { state: 'verified', inputs: expected });
  }
});

test('failed staging readback does not write a staging receipt', async (t) => {
  const f = await fixture(t);
  f.mockAcceptedDraft();
  f.readbackFailure = true;
  await assert.rejects(f.go('stage'), /private R2 readback is unavailable/);
  await assert.rejects(fs.stat(path.join(f.dir, `stage-${win.name}.json`)), { code: 'ENOENT' });
});

test('mismatched pre-sign R2 bytes block the exact command', async (t) => {
  const f = await fixture(t);
  f.mockAcceptedDraft();
  f.mockIssue();
  await f.mockStaging();
  f.badReadback = win.name;
  await assert.rejects(f.go('sign'), /R2 staging readback size or SHA-256 differs/);
  assert.deepEqual(f.mutations, []);
});

test('a signed package mismatch needs a new version and blocks either promotion', async (t) => {
  const f = await fixture(t);
  f.mockAcceptedDraft();
  f.mockIssue();
  await f.mockStaging();
  f.wrongSignedBytes = Buffer.from('different accepted-candidate bytes');
  await assert.rejects(f.go('sign'), /must not be promoted.*new version/);
  f.mockPublication();
  await assert.rejects(f.go('promote'), /must not be promoted.*new version/);
  assert.deepEqual(f.mutations, ['/studio-ota-sign']);
  const status = await f.go('status');
  assert.equal(status.ok, false);
  assert.doesNotMatch(status.lines.find((line) => line.startsWith('draft')), /superseded/);
  assert.doesNotMatch(status.lines.find((line) => line.startsWith('stage')), /superseded/);
});

test('signer pending times out and never repeats a posted command', async (t) => {
  const f = await fixture(t);
  f.mockAcceptedDraft();
  await f.mockStaging();
  f.signerPending = true;
  await assert.rejects(f.go('sign'), /signer timed out/);
  await assert.rejects(f.go('sign'), /signer timed out/);
  assert.deepEqual(f.mutations, ['issue', '/studio-ota-sign']);
});

test('wrong signer commit and invalid Ed25519 signature are hard blockers', async (t) => {
  const f = await fixture(t, { released: true });
  f.signer.get(mac.name).sourceCommit = otherCommit;
  await assert.rejects(f.go('promote'), /signer status does not bind/);
  f.mockSigned(mac, { invalid: true });
  await assert.rejects(f.go('promote'), /manifest or signature is invalid/);
  assert.deepEqual(f.mutations, []);
});

test('rejects a correctly signed pointer for another version', async (t) => {
  const f = await fixture(t, { released: true });
  f.mockPointer(win, '9.9.9');
  await assert.rejects(f.go('promote'), /latest pointer is for a different version/);
  assert.deepEqual(f.mutations, []);
});

test('published artifacts recover historical status with no build record', async (t) => {
  const f = await fixture(t, { built: false, released: true });
  f.main = otherCommit;
  f.localCommit = otherCommit;
  const result = await f.go('status');
  assert.equal(result.ok, true);
  assert.match(result.lines[1], /published recovery bytes and verified signed OTA packages/);
  assert.match(result.lines[2], /superseded by verified publish/);
  assert.ok(result.lines.includes('notes: published body differs from generated body'));
  f.mockSigned(win, { bytes: Buffer.from('signed but never accepted') });
  const different = await f.go('status');
  assert.equal(different.ok, false);
  assert.match(different.lines.find((line) => line.startsWith('accept')), /windows-x64 acceptance missing/);
});

test('historical acceptance is informational and acting steps require provenance', async (t) => {
  const f = await fixture(t, { released: true });
  for (const platform of defined) {
    const [run] = f.runs.get(platform.workflow);
    f.attempts.get(`${run.id}/1`).log = inputLog(platform, f.expected(platform), true);
  }
  const status = await f.go('status');
  assert.equal(status.ok, true);
  assert.match(status.lines.find((line) => line.startsWith('accept:')), /^accept: unverifiable for .*workflow predates the input-provenance step/);
  assert.match(status.lines.find((line) => line.startsWith('draft:')), /^draft: unverifiable/);
  assert.match(status.lines.find((line) => line.startsWith('stage:')), /^stage: windows-x64 superseded by verified sign, macos-arm64 superseded by verified sign$/);
  for (const step of ['accept', 'stage', 'sign', 'publish', 'promote']) await assert.rejects(f.go(step), /acceptance unverifiable/);
  assert.deepEqual(f.mutations, []);
});

test('a recovery asset replaced after byte verification blocks publication before the PATCH', async (t) => {
  const f = await fixture(t, { released: true });
  f.mockDraft();
  f.tagCommit = null;
  f.beforePublish = () => { f.release.assets.find((asset) => asset.name === win.recovery).id += 1000; };
  await assert.rejects(f.go('publish'), /recovery asset list changed during publication/);
  assert.equal(f.release.draft, true);
  assert.equal(f.mutations.length, 6);
  assert.ok(f.mutations.every((item) => item.startsWith('delete ')));
});

test('re-downloads recovery assets after publishing even if metadata is unchanged', async (t) => {
  const f = await fixture(t, { released: true });
  f.mockDraft();
  f.tagCommit = null;
  f.afterPublish = () => f.public.set(`https://github.com/${repository}/releases/download/${tag}/${win.recovery}`,
    Buffer.alloc(f.files.get(win.recovery).length, 1));
  await assert.rejects(f.go('publish'), /GitHub asset SHA-256 mismatch/);
  assert.equal(f.mutations.at(-1), 'publish');
});

test('every completed step verifies evidence and performs no further mutations', async (t) => {
  const f = await fixture(t, { built: false });
  for (const step of ['build', 'draft', 'accept', 'stage', 'sign', 'publish', 'promote']) {
    assert.equal((await f.go(step)).ok, true, step);
    const completed = [...f.mutations];
    assert.equal((await f.go(step)).ok, true, step);
    assert.deepEqual(f.mutations, completed, step);
  }
  assert.deepEqual(f.mutations.filter((item) => item.startsWith('/')), [
    '/studio-ota-sign', '/studio-ota-sign-macos', '/studio-ota-promote', '/studio-ota-promote-macos',
  ]);
  assert.deepEqual(f.release.assets.map(({ name }) => name).sort(), defined.flatMap(recoveryNames).sort());
  assert.equal(f.release.prerelease, true);
  assert.match(f.release.body, /Fixture release notes\.[\s\S]+Requirements and privacy[\s\S]+Recovery assets/);
  const completed = [...f.mutations];
  f.release.body = f.release.body.trimEnd();
  await assert.rejects(f.go('publish'), /Published prerelease body differs/);
  await assert.rejects(f.go('promote'), /Published prerelease body differs/);
  assert.deepEqual(f.mutations, completed);
});

async function prepFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-release-prep-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const old = '1.2.2';
  await fs.mkdir(path.join(root, 'release-notes'));
  await fs.writeFile(path.join(root, 'CHANGELOG.md'), '## 1.2.3\n\nNext release.\n## 1.2.2\n');
  const projects = ['apps/server', 'apps/web', 'packages/shared', 'packages/another'];
  const packageRoot = { version: old, workspaces: ['apps/*', 'packages/*'] };
  const packages = { '': packageRoot };
  for (const location of projects) {
    const name = location.split('/').at(-1);
    const pkg = { name, version: old, dependencies: { shared: old, external: old } };
    packages[location] = pkg;
    await applyJson(path.join(root, location, 'package.json'), pkg);
  }
  await applyJson(path.join(root, 'package.json'), packageRoot);
  await applyJson(path.join(root, 'package-lock.json'), { version: old, packages });
  await applyJson(path.join(root, '.sthang/product-manifest.json'),
    { proposal: { release: { sourceVersion: old, publicVersion: old } } });
  await applyJson(path.join(root, '.sthang/macos-release-build.json'), {});
  const commands = [];
  const gitRunner = createRunner();
  const git = (args, options = {}) => gitRunner.run('git', args, { cwd: root, label: 'Preparation fixture Git', ...options });
  await git(['init', '-b', 'prep']);
  await git(['add', '--all']);
  await git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=.git/no-hooks', 'commit', '-m', 'Fixture']);
  const runner = { async run(program, args, options) {
    if (program === 'git') return git(args, options);
    commands.push([program, ...args].join(' '));
  } };
  const notes = (target, body) => fs.writeFile(path.join(root, 'release-notes', `v${target}.txt`), body);
  return { root, old, projects, commands, runner, notes, git };
}

test('prepare refuses a tracked modification and a detached HEAD in a temporary repository', async (t) => {
  const f = await prepFixture(t);
  await f.notes(version, 'New release notes.');
  await fs.appendFile(path.join(f.root, 'CHANGELOG.md'), 'Tracked edit.\n');
  await assert.rejects(prepareRelease(f.root, version, f.runner), /requires a clean tracked tree/);
  await f.git(['checkout', '--', 'CHANGELOG.md']);
  await f.git(['checkout', '--detach', 'HEAD']);
  await assert.rejects(prepareRelease(f.root, version, f.runner), /requires checking out a branch/);
  assert.deepEqual(f.commands, []);
});

test('prepare requires notes, bounded notes, and a strictly increasing version', async (t) => {
  const f = await prepFixture(t);
  await assert.rejects(prepareRelease(f.root, version, f.runner), /Create release-notes/);
  for (const text of ['x'.repeat(241), 'x\n'.repeat(41), ('x'.repeat(220) + '\n').repeat(20)]) {
    await f.notes(version, text);
    await assert.rejects(prepareRelease(f.root, version, f.runner), /Release notes exceed/);
  }
  await f.notes(version, 'Invalid release notes: \u2014');
  await assert.rejects(prepareRelease(f.root, version, f.runner), /plain ASCII/);
  await f.notes(f.old, 'Notes for the same version.');
  await assert.rejects(prepareRelease(f.root, f.old, f.runner), /strictly greater/);
  assert.deepEqual(f.commands, []);
});

test('prepare bumps all workspace and lock versions and generates evidence last', async (t) => {
  const f = await prepFixture(t);
  await f.notes(version, 'New release notes.');
  const read = async (relative) => JSON.parse(await fs.readFile(path.join(f.root, relative), 'utf8'));
  await prepareRelease(f.root, version, f.runner);
  const lock = await read('package-lock.json');
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
  for (const location of f.projects) {
    const pkg = await read(location + '/package.json');
    assert.equal(pkg.version, version);
    assert.equal(pkg.dependencies.shared, version);
    assert.equal(pkg.dependencies.external, f.old);
    assert.deepEqual(pkg, lock.packages[location]);
  }
  assert.deepEqual((await read('.sthang/product-manifest.json')).proposal.release, {
    sourceVersion: version, publicVersion: f.old,
  });
  assert.deepEqual(f.commands, ['npm run build', 'npm run update:macos-build-evidence']);
});

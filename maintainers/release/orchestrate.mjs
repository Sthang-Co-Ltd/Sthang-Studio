import fs from 'node:fs/promises';
import path from 'node:path';
import {
  checkReleaseTarget, readBuild, readLocalArtifacts, verifyBuild, verifyAssets,
  acceptWindow, acceptanceInputs, acceptanceEvidence, acceptanceResult, eligibleRun,
  signedEvidence, signerStatus, pointerEvidence, stageReadback, stageRecorded,
} from './evidence.mjs';
import { createGitHub } from './github.mjs';
import {
  commitPattern, draftNames, parseJson, platforms, recoveryNames, repository,
  requireRelease, ReleaseError, stagingReceipt, validateNotes, writeRecord, versionPattern, outward,
} from './model.mjs';
import { STUDIO_SIGNING_ACTOR_ID, STUDIO_SIGNING_ACTOR_LOGIN } from '../../infra/ota-signer/src/signer-core.mjs';

const packageCommands = ['package:windows', 'package:ota', 'package:macos'];
const longCommand = 45 * 60_000;
const timing = { acceptance: 180 * 60_000, actionsPoll: 20_000, signer: 5 * 60_000, signerPoll: 5_000 };

function inside(parent, child) {
  const relative = path.relative(parent, child);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

async function existingAncestor(input) {
  try {
    return { directory: await fs.realpath(input), remainder: [] };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = path.dirname(input);
    requireRelease(parent !== input, 'The release work directory volume is unavailable.');
    const ancestor = await existingAncestor(parent);
    return { directory: ancestor.directory, remainder: [...ancestor.remainder, path.basename(input)] };
  }
}

async function resolvedPath(input) {
  const { directory, remainder } = await existingAncestor(input);
  return path.join(directory, ...remainder);
}

export function parseReleaseArgs(args, localAppData) {
  const [step, ...flags] = args;
  requireRelease(step === 'status' || step === 'build' || Object.hasOwn(outward, step),
    'Use release -- <status|build|draft|accept|stage|sign|publish|promote> --version X.Y.Z.');
  const settings = {};
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index];
    requireRelease(['--version', '--work-dir', '--yes'].includes(flag) && !Object.hasOwn(settings, flag),
      'Use each supported release option at most once.');
    if (flag === '--yes') settings[flag] = true;
    else {
      const value = flags[++index];
      requireRelease(value && !value.startsWith('--'), `Provide a value for ${flag}.`);
      settings[flag] = value;
    }
  }
  const version = settings['--version'];
  requireRelease(typeof version === 'string' && version.length <= 60 && versionPattern.test(version), 'Provide --version X.Y.Z.');
  const workDir = settings['--work-dir'] || (localAppData && path.join(localAppData, 'Sthang Studio Release Work'));
  requireRelease(workDir, 'Provide --work-dir outside the repository when LOCALAPPDATA is unavailable.');
  return { step, version, workDir: path.resolve(workDir), yes: settings['--yes'] === true };
}

function makeState(settings, runner, root, limits) {
  const state = {
    ...settings, runner, root, limits, startedAt: runner.now(), tag: `v${settings.version}`, platforms: platforms(settings.version),
    github: createGitHub(runner, root),
    git: async (args, label, cwd = root) => (await runner.run('git', args, { cwd, label, timeout: 120_000 })).bytes,
  };
  state.issueTitle = `release: Sthang Studio ${settings.version} Windows and Apple Silicon OTA`;
  return state;
}

async function requireExternalDirectory(state) {
  const data = (await state.git(['worktree', 'list', '--porcelain', '-z'], 'Git worktree locations')).toString('utf8');
  const worktrees = data.split('\0').filter((field) => field.startsWith('worktree ')).map((field) => field.slice(9));
  requireRelease(worktrees.length > 0, 'Git worktree locations are unavailable.');
  const requested = path.join(state.workDir, state.tag);
  state.dir = await resolvedPath(requested);
  requireRelease(state.dir === path.join(await resolvedPath(state.workDir), state.tag),
    'The version work directory must not be a symlink or junction.');
  for (const worktree of worktrees) {
    const checkout = await resolvedPath(worktree);
    requireRelease(!inside(checkout, state.dir) && !inside(state.dir, checkout), 'Use a work directory outside Studio checkouts.');
  }
  const { directory } = await existingAncestor(state.dir);
  requireRelease((await fs.stat(directory)).isDirectory(), 'The release work directory must be a directory.');
  const enclosing = await state.runner.run('git', ['-C', directory, 'rev-parse', '--show-toplevel'],
    { cwd: state.root, label: 'Work directory repository check', allowExit: [128] });
  requireRelease(enclosing.code !== 0, 'Use a work directory outside Git repositories.');
}

async function remoteRefs(state, refs) {
  const raw = (await state.git(['ls-remote', 'origin', ...refs], 'Authoritative GitHub refs')).toString('utf8').trim();
  const result = new Map();
  for (const line of raw ? raw.split(/\r?\n/) : []) {
    const [commit, ref, extra] = line.split('\t');
    requireRelease(!extra && refs.includes(ref) && commitPattern.test(commit) && !result.has(ref),
      'GitHub ref data is malformed.');
    result.set(ref, commit);
  }
  return result;
}

async function checkOrigin(state) {
  const raw = (await state.git(['remote', 'get-url', 'origin'], 'Git origin')).toString('utf8').trim().toLowerCase();
  const canonical = repository.toLowerCase();
  requireRelease(['https://github.com/', 'git@github.com:', 'ssh://git@github.com/'].some((prefix) =>
    raw === prefix + canonical || raw === prefix + canonical + '.git'), 'Git origin must be the Sthang Studio GitHub repository.');
}

async function assertCurrent(state, { clean = false } = {}) {
  const main = 'refs/heads/main';
  const tag = `refs/tags/${state.tag}`;
  const refs = await remoteRefs(state, [main, tag, `${tag}^{}`]);
  requireRelease(refs.has(main), 'GitHub origin/main is unavailable.');
  requireRelease(state.commit === refs.get(main), 'origin/main moved or differs from this build. Stop this release and qualify a new build.');
  state.tagCommit = refs.get(`${tag}^{}`) ?? refs.get(tag);
  requireRelease(!state.tagCommit || state.tagCommit === state.commit, 'The release tag points to a different commit.');
  const localTag = await state.runner.run('git', ['rev-parse', '--verify', '-q', `${tag}^{commit}`],
    { cwd: state.root, label: 'Local release tag', allowExit: [1] });
  requireRelease(localTag.code === 1 || localTag.bytes.toString().trim() === state.commit,
    'The local release tag points to a different commit.');
  if (clean) {
    requireRelease((await state.git(['rev-parse', 'HEAD'], 'Checked-out commit')).toString().trim() === state.commit,
      'Check out the exact accepted release commit before running an acting step.');
    requireRelease(!(await state.git(['status', '--porcelain', '--untracked-files=all'], 'Release checkout cleanliness')).toString().trim(),
      'The release checkout must be clean.');
  }
}

async function setIdentity(state, record) {
  const tag = `refs/tags/${state.tag}`;
  if (state.step === 'status') {
    const refs = await remoteRefs(state, [tag, `${tag}^{}`]);
    state.tagCommit = refs.get(`${tag}^{}`) ?? refs.get(tag);
    const main = 'refs/heads/main';
    state.commit = state.tagCommit ?? record?.commit ?? (await remoteRefs(state, [main])).get(main);
    state.source = state.tagCommit ? 'tag' : record ? 'build record' : 'origin/main';
  } else {
    requireRelease(record || state.step === 'build', 'A verified local build record is required. Run build first.');
    state.commit = record?.commit ?? (await state.git(['rev-parse', 'HEAD'], 'Checked-out commit')).toString().trim();
    state.source = 'origin/main';
    await assertCurrent(state, { clean: true });
  }
  requireRelease(commitPattern.test(state.commit ?? ''), 'Release commit is unavailable.');
  const pkg = await state.runner.run('git', ['show', `${state.commit}:package.json`],
    { cwd: state.root, label: 'Release commit package.json', allowExit: [128] });
  const actual = pkg.code === 0 ? parseJson(pkg.bytes, 'Release commit package.json')?.version
    : await state.github.candidateVersion(state.commit);
  requireRelease(actual === state.version, 'Requested version does not match the release commit package.json.');
}

async function build(state) {
  requireRelease(!(await state.github.release(state.tag)), 'A GitHub release already exists. Recover its exact original build record.');
  await fs.mkdir(path.dirname(state.dir), { recursive: true });
  const existing = await fs.stat(state.dir).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  requireRelease(!existing, 'The version work directory already exists without a build record. Inspect it and use a fresh --work-dir.');
  const temporary = await fs.mkdtemp(path.join(path.dirname(state.dir), 'studio-build-'));
  const checkout = path.join(temporary, 'source');
  const artifactsDir = path.join(temporary, 'artifacts');
  let added = false;
  try {
    await state.git(['worktree', 'add', '--detach', checkout, state.commit], 'Clean detached release checkout');
    added = true;
    await state.runner.run('npm', ['ci', '--include=dev', '--no-audit', '--no-fund'],
      { cwd: checkout, label: 'Locked release dependencies', timeout: longCommand });
    for (const command of packageCommands) {
      await state.runner.run('npm', ['run', command], { cwd: checkout, label: command, timeout: longCommand });
    }
    await assertCurrent(state);
    await fs.mkdir(artifactsDir);
    for (const name of state.platforms.flatMap(draftNames)) {
      await fs.copyFile(path.join(checkout, 'release-artifacts', name), path.join(artifactsDir, name));
    }
    const artifacts = await readLocalArtifacts(state, artifactsDir);
    await writeRecord(path.join(artifactsDir, 'build.json'), {
      schemaVersion: 1, version: state.version, commit: state.commit, builtAt: new Date(state.runner.now()).toISOString(), artifacts,
    });
    await fs.rename(artifactsDir, state.dir);
  } finally {
    // Both cleanup targets are fixed children of the work directory we just created.
    if (added) await state.git(['worktree', 'remove', '--force', checkout], 'Temporary release checkout cleanup');
    await fs.rm(artifactsDir, { recursive: true, force: true });
    await fs.rmdir(temporary);
  }
  return 'build complete (four ZIPs and accompanying evidence recorded)';
}

async function releaseBody(state) {
  const raw = await state.git(['show', `${state.commit}:release-notes/${state.tag}.txt`], 'Committed release notes');
  const notes = validateNotes(raw);
  return `**Sthang Studio ${state.version} - Public Beta**

### What's new

${notes}

### Requirements and privacy

Windows 10 or 11 x64, or Apple Silicon macOS 12.3+, internet for initial setup and AI wording, and a Gemini Developer API key. The Mac installer provides a local Finder launcher.

Studio requests \`store: false\` for Gemini interactions. Audio goes through the Gemini Files API, where Google controls retention for up to 48 hours. Timing, editing, projects, caption previews, and exports stay local. Contributor and analytics transfers each require explicit opt-in.

### Recovery assets (each with a matching SHA-256 file)

${state.platforms.map(({ recovery }) => `- \`${recovery}\``).join('\n')}

In Studio, choose **Check for updates**, then **Download & verify** and **Install & restart**. Use the manual installer for recovery and stable-broker updates. Apple Silicon installations need the 0.85.6 or newer bootstrap for in-app updates.
`;
}

async function withReleaseNotes(state, body, action) {
  const temporary = await fs.mkdtemp(path.join(state.dir, 'notes-'));
  const file = path.join(temporary, 'release.md');
  try {
    await fs.writeFile(file, body, { flag: 'wx' });
    await assertCurrent(state);
    await action(file);
  } finally {
    await fs.rm(file, { force: true });
    await fs.rmdir(temporary);
  }
}

async function draft(state, release, artifacts) {
  if (!release) {
    requireRelease(!state.tagCommit, 'The release tag already exists without its GitHub prerelease.');
    await withReleaseNotes(state, await releaseBody(state), (file) =>
      state.github.createDraft(state.tag, state.commit, `Sthang Studio ${state.version} - Public Beta`, file,
        state.dir, state.platforms.flatMap(draftNames)));
    release = await state.github.release(state.tag);
    requireRelease(release?.draft, 'New GitHub draft could not be verified.');
  }
  await verifyAssets(state, release, artifacts);
  if (!release.draft) {
    const issue = await state.github.issue(state.issueTitle);
    for (const platform of state.platforms) requireRelease(await signedEvidence(state, platform, issue, artifacts[platform.ota]),
      `${platform.name} verified signed OTA evidence is required to supersede the draft.`);
  }
  return release.draft ? 'draft complete (exact candidate assets verified)' : 'draft superseded by verified publication';
}

function acceptanceMessage(platform, result) {
  const run = result.id ? ` (run ${result.id}${result.attempt > 1 ? `, attempt ${result.attempt}` : ''})` : '';
  return `${platform.name} acceptance ${result.state}${run}${result.reason ? `: ${result.reason}` : ''}`;
}

async function waitForRun(state, platform, artifacts, window, id, attempt) {
  const deadline = state.runner.now() + state.limits.acceptance;
  for (;;) {
    const run = await state.github.run(id);
    requireRelease(run?.id === id && run.run_attempt === attempt && eligibleRun(state, platform, run, window),
      `${platform.name} acceptance run or attempt does not bind the workflow, release commit, and dispatch time.`);
    if (run.status === 'completed') {
      const result = await acceptanceResult(state, platform, run, acceptanceInputs(state, platform, artifacts), window, state.runner.now());
      requireRelease(result.state === 'complete', `${acceptanceMessage(platform, result)}. Exact qualified inputs and success are required.`);
      return result;
    }
    requireRelease(state.runner.now() < deadline, `${platform.name} acceptance timed out (run ${id}).`);
    await state.runner.wait(state.limits.actionsPoll);
  }
}

async function acceptance(state, release, record, artifacts, dispatch) {
  const window = acceptWindow(release, record);
  const qualified = await Promise.all(state.platforms.map((platform) => acceptanceEvidence(state, platform, artifacts, window)));
  const unfinished = [];
  for (const [index, platform] of state.platforms.entries()) {
    const result = qualified[index];
    if (result.state === 'complete') continue;
    requireRelease(dispatch && release.draft && (result.state === 'missing' || result.state === 'pending'),
      `${acceptanceMessage(platform, result)}. Exact native acceptance evidence is required.`);
    unfinished.push({ index, platform, id: result.id, attempt: result.attempt ?? 1, window });
  }
  for (const run of unfinished) {
    if (run.id) continue;
    await assertCurrent(state);
    run.window = { ...window, since: Math.max(window.since, Math.floor(state.runner.now() / 1000) * 1000) };
    run.id = await state.github.dispatch(run.platform, acceptanceInputs(state, run.platform, artifacts));
  }
  await Promise.all(unfinished.map(async ({ index, platform, id, attempt, window: bound }) => {
    qualified[index] = await waitForRun(state, platform, artifacts, bound, id, attempt);
  }));
  await assertCurrent(state);
  return qualified.map((result, index) => acceptanceMessage(state.platforms[index], result)).join(', ');
}

async function stage(state, issue, artifacts, draftOpen) {
  const signed = await Promise.all(state.platforms.map((platform) => signedEvidence(state, platform, issue, artifacts[platform.ota])));
  for (const [index, platform] of state.platforms.entries()) {
    const expected = artifacts[platform.ota];
    if (signed[index]) continue;
    requireRelease(draftOpen, `${platform.name} published release is missing verified signed OTA evidence.`);
    if (!(await stageRecorded(state, platform, expected))) {
      await assertCurrent(state);
      await state.runner.run('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
        platform.stageScript, '-Package', path.join(state.dir, platform.ota), '-ExpectedSha256', expected.sha256,
        '-UnsignedManifest', path.join(state.dir, platform.manifest)],
      { cwd: state.root, label: `${platform.name} staging validation, upload and readback`, timeout: longCommand });
      await stageReadback(state, platform, expected);
      await writeRecord(stagingReceipt(state, platform), { version: state.version, commit: state.commit, package: expected });
    } else await stageReadback(state, platform, expected);
  }
  return 'stage complete (verified readback or matching signed evidence)';
}

async function waitForSigner(state, platform, issue, expected, promote) {
  const deadline = state.runner.now() + state.limits.signer;
  for (;;) {
    const status = await signerStatus(state, platform, issue);
    if (status) {
      requireRelease(['release-signed', 'latest-promoted'].includes(status.operation),
        `${platform.name} signer reported failure. Inspect the release issue before retrying.`);
      requireRelease(status.sourceCommit === state.commit && status.version === state.version,
        `${platform.name} signer status is for a different commit or version.`);
      const signed = await signedEvidence(state, platform, issue, expected);
      if (signed && (!promote || (status.operation === 'latest-promoted'
        && await pointerEvidence(state, platform, signed, { allowOlder: true })))) return signed;
    }
    requireRelease(state.runner.now() < deadline, `${platform.name} signer timed out. Its command may still be pending.`);
    await state.runner.wait(state.limits.signerPoll);
  }
}

async function signOrPromote(state, issue, artifacts, promote, release) {
  const signed = await Promise.all(state.platforms.map((platform) => signedEvidence(state, platform, issue, artifacts[platform.ota])));
  const pending = [];
  for (const [index, platform] of state.platforms.entries()) {
    const evidence = signed[index];
    if (promote) {
      requireRelease(evidence, `${platform.name} must have verified signed evidence before either pointer can be promoted.`);
      if (await pointerEvidence(state, platform, evidence, { allowOlder: true })) continue;
      requireRelease(evidence.status.operation !== 'latest-promoted',
        `${platform.name} signer reports promotion but its exact pointer is unavailable.`);
    } else {
      if (evidence) continue;
      requireRelease(release.draft, `${platform.name} published release is missing verified signed OTA evidence.`);
      requireRelease(await stageRecorded(state, platform, artifacts[platform.ota]),
        `${platform.name} requires a matching staging readback record.`);
    }
    pending.push(platform);
  }
  if (promote) checkPublishedBody(release, await releaseBody(state));
  if (!pending.length) return `${state.step} complete (verified existing evidence)`;

  const actor = await state.github.user();
  requireRelease(actor?.id === STUDIO_SIGNING_ACTOR_ID && actor.login === STUDIO_SIGNING_ACTOR_LOGIN,
    'GitHub CLI is not authenticated as the authorized Studio signing operator.');
  if (!issue) {
    await assertCurrent(state);
    issue = await state.github.createIssue(state.issueTitle, state.commit);
  }
  requireRelease(issue.state === 'open', 'The release issue is closed and an operation is still pending.');
  for (const platform of pending) {
    const command = `/studio-ota-${promote ? 'promote' : 'sign'}${platform.suffix}`;
    const expected = artifacts[platform.ota];
    const comments = await state.github.comments(issue);
    const posted = comments.some((item) => item.user?.id === actor.id && item.body === command);
    if (!posted) {
      requireRelease(!(await signerStatus(state, platform, issue)) || promote,
        `${platform.name} signer status is present without the exact signing command. Inspect the issue.`);
      await assertCurrent(state);
      if (!promote) await stageReadback(state, platform, expected);
      await state.github.comment(issue, command);
    }
    await waitForSigner(state, platform, issue, expected, promote);
    await assertCurrent(state);
  }
  return `${state.step} complete (both platforms verified)`;
}

function checkPublishedBody(release, body) {
  requireRelease(release.body === body, 'Published prerelease body differs from the committed notes and required recovery guidance.');
}

function checkRecoverySet(release, accepted, artifacts) {
  requireRelease(release.assets.length === accepted.size && new Set(release.assets.map((asset) => asset?.name)).size === accepted.size
    && release.assets.every((asset) => {
      const expected = accepted.get(asset?.name);
      return expected && asset.state === 'uploaded' && asset.id === expected.id && asset.size === expected.size
        && asset.digest === expected.digest && asset.digest === `sha256:${artifacts[asset.name].sha256}`;
    }), 'The exact recovery asset list changed during publication. Inspect GitHub before retrying.');
}

async function publish(state, release, artifacts, issue) {
  for (const platform of state.platforms) requireRelease(await signedEvidence(state, platform, issue, artifacts[platform.ota]),
    `${platform.name} signed evidence must verify before publication.`);
  const body = await releaseBody(state);
  if (release.draft) {
    const keep = state.platforms.flatMap(recoveryNames);
    const recovery = new Map(release.assets.filter((asset) => keep.includes(asset.name)).map((asset) => [asset.name, asset]));
    for (const asset of release.assets.filter((asset) => !recovery.has(asset.name))) {
      const current = await state.github.release(state.tag);
      requireRelease(current?.draft && current.id === release.id && current.target_commitish === state.commit,
        'The exact release changed during publication. Inspect GitHub before retrying.');
      requireRelease(current.assets.some((entry) => entry.id === asset.id && entry.name === asset.name
        && entry.size === asset.size && entry.digest === asset.digest), 'An OTA-only asset changed during publication.');
      await assertCurrent(state);
      await state.github.deleteAsset(asset.id);
    }
    await assertCurrent(state);
    const cleaned = await state.github.releaseById(release.id);
    requireRelease(cleaned.draft && cleaned.tag_name === state.tag, 'The exact draft changed during publication.');
    checkReleaseTarget(state, cleaned);
    checkRecoverySet(cleaned, recovery, artifacts);
    await state.github.publish(release.id, body);
    await assertCurrent(state);
    release = await state.github.releaseById(release.id);
    requireRelease(!release.draft && release.tag_name === state.tag, 'GitHub prerelease publication could not be verified.');
    checkRecoverySet(release, recovery, artifacts);
  }
  await verifyAssets(state, release, artifacts);
  checkPublishedBody(release, body);
  return 'publish complete (exact public recovery assets verified)';
}

async function inspect(action) {
  try {
    return { value: await action() };
  } catch (error) {
    if (!(error instanceof ReleaseError)) throw error;
    return { error: error.message };
  }
}

function statusAcceptance(state, results) {
  if (results.every((item) => item.state === 'unverifiable' && item.reason === results[0].reason)) {
    const runs = results.map((item, index) => `${state.platforms[index].name} (run ${item.id})`).join(' and ');
    const manual = state.version === '0.91.0' && results[0].id === 47296846024 && results[1].id === 47296846737
      ? '; manual acceptance is recorded in docs/V0.91-RELEASE.md' : '';
    return `unverifiable for ${runs}: ${results[0].reason}${manual}`;
  }
  return results.map((item, index) => acceptanceMessage(state.platforms[index], item)).join(', ');
}

async function status(state, record, release) {
  const local = record ? await inspect(() => verifyBuild(state, record)) : {};
  const candidateRelease = release ? await inspect(() => verifyAssets(state, release, local.value)) : {};
  const issue = await inspect(() => state.github.issue(state.issueTitle));
  const signed = await Promise.all(state.platforms.map((platform) =>
    inspect(() => signedEvidence(state, platform, issue.value, local.value?.[platform.ota] ?? record?.artifacts[platform.ota]))));
  const signedAll = signed.every((item) => item.value);
  const published = Boolean(release && !release.draft && candidateRelease.value);
  const assets = local.value ?? (published && signedAll && !record ? {
    ...candidateRelease.value,
    ...Object.fromEntries(state.platforms.map((platform, index) => [platform.ota, signed[index].value.pkg])),
  } : null);
  const build = local.value ? 'complete (work-dir record and bytes verified)'
    : assets ? 'complete (published recovery bytes and verified signed OTA packages)'
      : local.error ?? 'missing verified build evidence';
  const publish = published && assets ? 'complete (published prerelease and exact recovery assets)'
    : candidateRelease.error ?? 'missing verified publication evidence';
  const found = assets && candidateRelease.value
    ? await inspect(async () => {
      const window = acceptWindow(release, record);
      return Promise.all(state.platforms.map((platform) => acceptanceEvidence(state, platform, assets, window)));
    }) : {};
  const accept = found.value ? statusAcceptance(state, found.value)
    : found.error ?? 'missing verified artifact identities or release metadata';
  const acceptanceComplete = found.value?.every((item) => item.state === 'complete');
  const acceptanceAccountedFor = found.value?.every((item) => item.state === 'complete'
    || (item.state === 'unverifiable' && item.reason));

  const draft = published && assets && signedAll && acceptanceAccountedFor
    ? acceptanceComplete ? 'superseded by verified publish' : 'unverifiable (original draft hashes require native acceptance provenance)'
    : release?.draft && candidateRelease.value && assets ? 'complete (exact draft assets verified)'
      : candidateRelease.error ?? 'missing verified draft evidence';
  const stages = await Promise.all(state.platforms.map(async (platform, index) => {
    if (signed[index].value && assets?.[platform.ota]) {
      return 'superseded by verified sign';
    }
    if (!assets?.[platform.ota]) return signed[index].error ?? 'missing verified artifact identity';
    const result = await inspect(() => stageRecorded(state, platform, assets[platform.ota]));
    return result.value ? 'complete (recorded readback)' : result.error ?? signed[index].error ?? 'no work-dir staging readback';
  }));
  const pointers = await Promise.all(state.platforms.map((platform, index) => signed[index].value && assets?.[platform.ota]
    ? inspect(() => pointerEvidence(state, platform, signed[index].value)) : {}));
  const notes = release && !release.draft ? await inspect(() => releaseBody(state)) : {};
  const notesMessage = notes.value && notes.value !== release.body ? 'published body differs from generated body' : notes.error;
  const combined = (items) => items.map((item, index) => `${state.platforms[index].name} ${item}`).join(', ');
  return {
    ok: Boolean(assets && candidateRelease.value && published && acceptanceAccountedFor && signedAll
      && pointers.every((item) => item.value)),
    lines: [
      `Studio ${state.tag} at ${state.commit} (bound to ${state.source})`,
      `build: ${build}`,
      `draft: ${draft}`,
      `accept: ${accept}`,
      `stage: ${combined(stages)}`,
      `sign: ${combined(signed.map((item, index) => item.value && assets?.[state.platforms[index].ota]
        ? 'complete' : item.error ?? issue.error ?? 'missing verified signer or artifact evidence'))}`,
      `publish: ${publish}`,
      `promote: ${combined(pointers.map((item) => item.value ? 'complete' : item.error ?? 'missing verified pointer evidence'))}`,
      ...(notesMessage ? [`notes: ${notesMessage}`] : []),
    ],
  };
}

export async function runRelease(settings, { root, runner, limits = timing }) {
  const { step } = settings;
  if (Object.hasOwn(outward, step)) {
    requireRelease(settings.yes, `For v${settings.version}, ${step} would ${outward[step]}. Supply --yes to authorize this step.`);
  }
  const state = makeState(settings, runner, root, limits);
  await requireExternalDirectory(state);
  await checkOrigin(state);
  const record = await readBuild(state);
  await setIdentity(state, record);
  if (step === 'build') {
    if (!record) return { ok: true, lines: [await build(state)] };
    await verifyBuild(state, record);
    return { ok: true, lines: ['build complete (existing exact artifacts verified)'] };
  }
  const release = await state.github.release(state.tag);
  if (step === 'status') return status(state, record, release);
  const artifacts = await verifyBuild(state, record);
  if (step === 'draft') return { ok: true, lines: [await draft(state, release, artifacts)] };
  checkReleaseTarget(state, release);
  await verifyAssets(state, release, artifacts, { removingOta: step === 'publish' });
  const accepted = await acceptance(state, release, record, artifacts, step === 'accept');
  if (step === 'accept') return { ok: true, lines: [accepted] };
  const issue = await state.github.issue(state.issueTitle);
  if (step === 'stage') return { ok: true, lines: [await stage(state, issue, artifacts, release.draft)] };
  if (step === 'sign') return { ok: true, lines: [await signOrPromote(state, issue, artifacts, false, release)] };
  if (step === 'publish') return { ok: true, lines: [await publish(state, release, artifacts, issue)] };
  requireRelease(!release.draft, 'Publish the verified GitHub recovery prerelease before promotion.');
  return { ok: true, lines: [await signOrPromote(state, issue, artifacts, true, release)] };
}

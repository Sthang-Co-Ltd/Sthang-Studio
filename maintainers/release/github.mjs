import { repository, parseJson, requireRelease, ReleaseError, versionPattern } from './model.mjs';
import { HEX_64 } from '../../scripts/update-protocol.mjs';

const apiVersion = 'X-GitHub-Api-Version: 2026-03-10';
const repoEndpoint = `repos/${repository}`;
const validId = (id) => Number.isSafeInteger(id) && id > 0;
const present = (value) => value && typeof value === 'object';
const provenanceStep = 'Record release dispatch inputs';

function checkRelease(release) {
  requireRelease(validId(release?.id) && typeof release.draft === 'boolean'
    && release.prerelease === true && Array.isArray(release.assets),
  'The matching GitHub release must be a prerelease with valid metadata.');
  return release;
}

export function createGitHub(runner, cwd) {
  async function gh(args, label, timeout, directory = cwd) {
    return (await runner.run('gh', args, { cwd: directory, label, timeout })).bytes;
  }

  async function api(endpoint, label, args = []) {
    return parseJson(await gh(['api', '-H', apiVersion, ...args, endpoint], label), label);
  }

  async function list(endpoint, label) {
    const pages = await api(endpoint, label, ['--paginate', '--slurp']);
    requireRelease(Array.isArray(pages) && pages.every(Array.isArray), `${label} is malformed.`);
    return pages.flat();
  }

  return {
    async release(tag) {
      // Draft tags are unavailable from GET /releases/tags/{tag}.
      const releases = await list(`${repoEndpoint}/releases?per_page=100`, 'GitHub releases');
      const matches = releases.filter((release) => release?.tag_name === tag);
      requireRelease(matches.length <= 1, 'GitHub has duplicate releases for the requested tag.');
      return matches.length ? checkRelease(matches[0]) : null;
    },
    async releaseById(id) {
      requireRelease(validId(id), 'GitHub release ID is invalid.');
      const release = checkRelease(await api(`${repoEndpoint}/releases/${id}`, 'GitHub release by ID'));
      requireRelease(release.id === id, 'GitHub returned a different release ID.');
      const assets = await list(`${repoEndpoint}/releases/${id}/assets?per_page=100`, 'GitHub release assets by ID');
      return { ...release, assets };
    },
    async candidateVersion(commit) {
      const file = await api(`${repoEndpoint}/contents/package.json?ref=${commit}`, 'Committed package.json');
      requireRelease(file?.encoding === 'base64' && typeof file.content === 'string' && file.content.length < 100_000,
        'Committed package.json metadata is malformed.');
      return parseJson(Buffer.from(file.content, 'base64'), 'Committed package.json')?.version;
    },
    createDraft(tag, commit, title, notesPath, directory, files) {
      return gh(['release', 'create', tag, ...files, '--repo', repository, '--draft', '--prerelease',
        '--target', commit, '--title', title, '--notes-file', notesPath], 'Draft creation and asset upload', 600_000, directory);
    },
    draftAsset(asset) {
      requireRelease(validId(asset.id), 'GitHub asset ID is invalid.');
      return gh(['api', '-H', apiVersion, '-H', 'Accept: application/octet-stream',
        `${repoEndpoint}/releases/assets/${asset.id}`], 'Draft asset download');
    },
    deleteAsset(id) {
      requireRelease(validId(id), 'GitHub asset ID is invalid.');
      return gh(['api', '--method', 'DELETE', '-H', apiVersion, `${repoEndpoint}/releases/assets/${id}`],
        'OTA-only draft asset removal');
    },
    publish(id, body) {
      requireRelease(validId(id), 'GitHub release ID is invalid.');
      return api(`${repoEndpoint}/releases/${id}`, 'GitHub prerelease publication',
        ['--method', 'PATCH', '-F', 'draft=false', '-F', 'prerelease=true', '-f', `body=${body}`]);
    },
    async runs(platform, since) {
      const created = encodeURIComponent(`>=${new Date(since).toISOString()}`);
      const endpoint = `${repoEndpoint}/actions/workflows/${platform.workflow}/runs?event=workflow_dispatch&created=${created}&per_page=100`;
      const pages = await api(endpoint, 'Acceptance workflow runs', ['--paginate', '--slurp']);
      requireRelease(Array.isArray(pages) && pages.every((page) => Array.isArray(page?.workflow_runs)),
        'Acceptance workflow run listing is malformed.');
      return pages.flatMap((page) => page.workflow_runs);
    },
    run(id) {
      requireRelease(validId(id), 'Acceptance run ID is invalid.');
      return api(`${repoEndpoint}/actions/runs/${id}`, 'Acceptance run');
    },
    runAttempt(id, attempt) {
      requireRelease(validId(id) && validId(attempt), 'Acceptance run or attempt ID is invalid.');
      return api(`${repoEndpoint}/actions/runs/${id}/attempts/${attempt}`, 'Acceptance run attempt');
    },
    async dispatch(platform, inputs) {
      const fields = Object.entries(inputs).flatMap(([name, value]) => ['-f', `inputs[${name}]=${value}`]);
      const run = await api(`${repoEndpoint}/actions/workflows/${platform.workflow}/dispatches`,
        'Acceptance dispatch', ['--method', 'POST', '-f', 'ref=main', ...fields]);
      requireRelease(validId(run?.workflow_run_id), 'GitHub did not return an acceptance run ID. Inspect Actions before retrying.');
      return run.workflow_run_id;
    },
    async runInputs(run, platform) {
      requireRelease(validId(run?.id) && validId(run?.run_attempt), 'Acceptance log run or attempt ID is invalid.');
      try {
        const raw = await gh(['run', 'view', String(run.id), '--repo', repository,
          '--attempt', String(run.run_attempt), '--log'], 'Acceptance job log');
        return inputsFromLog(raw.toString('utf8'), platform);
      } catch (error) {
        if (error instanceof ReleaseError) return { state: 'failed', reason: 'attempt log is unavailable' };
        throw error;
      }
    },
    async issue(title) {
      const issues = await list(`${repoEndpoint}/issues?state=all&per_page=100`, 'Release issue listing');
      const matches = issues.filter((item) => present(item) && item.title === title && !item.pull_request);
      requireRelease(matches.length <= 1, 'Multiple issues have the exact release title.');
      const [issue] = matches;
      requireRelease(!issue || validId(issue.number), 'Release issue number is malformed.');
      return issue;
    },
    async createIssue(title, commit) {
      const issue = await api(`${repoEndpoint}/issues`, 'Release issue creation',
        ['--method', 'POST', '-f', `title=${title}`, '-f', `body=Release commit: ${commit}`]);
      requireRelease(validId(issue?.number) && issue.title === title, 'GitHub did not confirm release issue creation.');
      return issue;
    },
    user() {
      return api('user', 'Authenticated GitHub operator');
    },
    comments(issue) {
      return list(`${repoEndpoint}/issues/${issue.number}/comments?per_page=100`, 'Release issue comments');
    },
    comment(issue, body) {
      // The command is GitHub form data. Never let a shell reinterpret its leading slash.
      return gh(['api', '--method', 'POST', '-H', apiVersion, `${repoEndpoint}/issues/${issue.number}/comments`,
        '-f', `body=${body}`], 'Release control comment');
    },
  };
}

const envFields = {
  STUDIO_CANDIDATE_COMMIT: 'candidate_commit',
  STUDIO_CANDIDATE_TAG: 'candidate_tag',
  STUDIO_RECOVERY_SHA256: 'recovery_sha256',
  STUDIO_OTA_SHA256: 'ota_sha256',
};

export function inputsFromLog(log, platform) {
  let firstStep;
  let group;
  let readingFields = false;
  const fields = new Map();
  const invalid = { state: 'failed', reason: 'invalid input-provenance step' };
  for (const line of log.split(/\r?\n/)) {
    // gh can preserve a UTF-8 BOM from each step log before its first timestamp.
    // Consume it only at that boundary, never in a job, step or evidence field.
    const entry = /^([^\t]+\t([^\t]+))\t\uFEFF?\S+ (.*)$/.exec(line);
    if (!entry) continue;
    const [, step, name, message] = entry;
    if (name !== 'Set up job') firstStep ??= step;
    if (name !== provenanceStep) { readingFields = false; continue; }
    const plain = message.replace(/\x1b\[[0-9;]*m/g, '');
    if (plain.startsWith('##[group]Run ')) {
      if (group || step !== firstStep) return invalid;
      group = { step, open: true, sawEnv: false };
      continue;
    }
    if (group?.step !== step || !group.open) continue;
    if (plain === '##[endgroup]') group.open = false;
    if (plain === 'env:' && !group.sawEnv) {
      group.sawEnv = readingFields = true;
      continue;
    }
    const field = /^ {2}([A-Z][A-Z0-9_]*): *(.*)$/.exec(plain);
    if (!readingFields || !field) {
      readingFields = false;
      continue;
    }
    const [, key, value] = field;
    if (Object.hasOwn(envFields, key)) {
      if (fields.has(key)) return invalid;
      fields.set(key, value);
    }
  }
  if (!group) return { state: 'unverifiable', reason: 'workflow predates the input-provenance step' };
  const required = Object.keys(envFields).filter((field) => field !== 'STUDIO_CANDIDATE_TAG' || platform.suffix);
  if (group.open || !required.every((field) => fields.has(field))) return invalid;
  const inputs = Object.fromEntries(required.map((field) => [envFields[field], fields.get(field)]));
  if (!/^[0-9a-f]{40}$/.test(inputs.candidate_commit) || !HEX_64.test(inputs.recovery_sha256)
    || !HEX_64.test(inputs.ota_sha256)
    || (platform.suffix && (!inputs.candidate_tag.startsWith('v') || !versionPattern.test(inputs.candidate_tag.slice(1))))) return invalid;
  return { state: 'verified', inputs };
}

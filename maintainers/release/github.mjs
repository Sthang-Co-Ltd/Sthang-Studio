import { repository, parseJson, requireRelease, ReleaseError, versionPattern } from './model.mjs';
import { HEX_64 } from '../../scripts/update-protocol.mjs';

const apiVersion = 'X-GitHub-Api-Version: 2026-03-10';
const repoEndpoint = `repos/${repository}`;
const validId = (id) => Number.isSafeInteger(id) && id > 0;
const present = (value) => value && typeof value === 'object';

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
      const [release] = matches;
      if (!release) return null;
      requireRelease(validId(release.id) && typeof release.draft === 'boolean'
        && release.prerelease === true && Array.isArray(release.assets),
      'The matching GitHub release must be a prerelease with valid metadata.');
      return release;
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
    publish(tag, notesPath) {
      return gh(['release', 'edit', tag, '--repo', repository, '--draft=false', '--prerelease', '--notes-file', notesPath],
        'GitHub prerelease publication');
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
    async dispatch(platform, inputs) {
      const fields = Object.entries(inputs).flatMap(([name, value]) => ['-f', `inputs[${name}]=${value}`]);
      const run = await api(`${repoEndpoint}/actions/workflows/${platform.workflow}/dispatches`,
        'Acceptance dispatch', ['--method', 'POST', '-f', 'ref=main', ...fields]);
      requireRelease(validId(run?.workflow_run_id), 'GitHub did not return an acceptance run ID. Inspect Actions before retrying.');
      return run.workflow_run_id;
    },
    async runInputs(run, platform) {
      if (!validId(run?.id) || !validId(run?.run_attempt)) return null;
      try {
        const raw = await gh(['run', 'view', String(run.id), '--repo', repository,
          '--attempt', String(run.run_attempt), '--log'], 'Acceptance job log');
        return inputsFromLog(raw.toString('utf8'), platform);
      } catch (error) {
        if (error instanceof ReleaseError) return null;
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
  const blocks = [];
  let block;
  for (const line of log.split(/\r?\n/)) {
    const entry = /^([^\t]+\t[^\t]+)\t\S+ (.*)$/.exec(line);
    if (!entry) continue;
    const [, step, message] = entry;
    const plain = message.replace(/\x1b\[[0-9;]*m/g, '');
    if (plain === 'env:') {
      block = { step, fields: new Map() };
      blocks.push(block);
      continue;
    }
    const field = /^ {2}([A-Z][A-Z0-9_]*): *(.*)$/.exec(plain);
    if (!block || block.step !== step || !field) {
      block = null;
      continue;
    }
    const [, key, value] = field;
    if (Object.hasOwn(envFields, key)) {
      if (block.fields.has(key)) return null;
      block.fields.set(key, value);
    }
  }
  const required = Object.keys(envFields).filter((field) => field !== 'STUDIO_CANDIDATE_TAG' || platform.suffix);
  const evidence = blocks.filter(({ fields }) => required.some((field) => fields.has(field)));
  if (!evidence.length || evidence.some(({ fields }) => !required.every((field) => fields.has(field)))) return null;
  const fields = evidence[0].fields;
  if (evidence.some((item) => required.some((field) => item.fields.get(field) !== fields.get(field)))) return null;
  const inputs = Object.fromEntries(required.map((field) => [envFields[field], fields.get(field)]));
  if (!/^[0-9a-f]{40}$/.test(inputs.candidate_commit) || !HEX_64.test(inputs.recovery_sha256)
    || !HEX_64.test(inputs.ota_sha256)
    || (platform.suffix && (!inputs.candidate_tag.startsWith('v') || !versionPattern.test(inputs.candidate_tag.slice(1))))) return null;
  return inputs;
}

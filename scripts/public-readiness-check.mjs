import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { deriveProductReleaseIdentity } from './product-release-identity.mjs';

const root = process.cwd();
const currentFiles = execFileSync(
  'git',
  ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
  { cwd: root, encoding: 'utf8' },
)
  .split('\0')
  .filter(Boolean);

const errors = [];

function normalized(file) {
  return file.replaceAll('\\', '/');
}

function forbiddenPublicPath(file) {
  const p = normalized(file);
  const base = path.posix.basename(p);
  const segments = p.split('/');

  if (base === '.env') return true;
  if (base.startsWith('.env.') && base !== '.env.example') return true;
  if (/^(?:credentials.*|service-account.*)\.json$/i.test(base)) return true;
  if (segments.includes('node_modules') || segments.includes('.venv') || segments.includes('__pycache__')) return true;
  if (segments.some((part) => /^(?:\.timing-envs|\.timing-setup\.lock|\.timing-transaction\.json(?:\.tmp)?|\.venv\.(?:rollback|pending)-.*)$/.test(part))) return true;
  if (segments.includes('dist')) return true;
  if (/\.(?:pyc|pyo|pem|p12|pfx)$/i.test(base)) return true;
  if (/\.(?:key)$/i.test(base) && !/hotkey|keymap/i.test(base)) return true;

  return new Set([
    'data/projects.json',
    'data/profile.json',
    'data/jobs.json',
  ]).has(p)
    || p.startsWith('data/cache/')
    || p.startsWith('data/history/')
    || p.startsWith('data/proposals/')
    || p.startsWith('data/working/')
    || (p.startsWith('uploads/') && p !== 'uploads/.gitkeep')
    || (p.startsWith('exports/') && p !== 'exports/.gitkeep');
}

for (const file of currentFiles) {
  if (forbiddenPublicPath(file)) errors.push(`forbidden public path: ${file}`);
}

const secretPatterns = [
  ['Google API key', /AIza[0-9A-Za-z_-]{30,}/g],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g],
  ['GitHub fine-grained token', /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g],
  ['npm token', /\bnpm_[A-Za-z0-9]{30,}\b/g],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/g],
  ['Slack token', /\bxox[baprs]-[0-9A-Za-z-]{20,}\b/g],
  [
    'credential assignment',
    /(?:GEMINI_API_KEY|GOOGLE_API_KEY|OPENAI_API_KEY|AWS_SECRET_ACCESS_KEY|R2_SECRET_ACCESS_KEY)\s*=\s*(?!your_|example|placeholder|<)[^\s#"']{16,}/g,
  ],
];
const privateKeyEnvelopePattern = /-----BEGIN ((?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY)-----([\s\S]{1,16384}?)-----END \1-----/g;

function plausiblePrivateKeyBody(body) {
  const lines = body
    .replace(/\\r\\n|\\n|\\r/g, '\n')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .map((line) => {
      if (line === '+' || line === '-') return '';
      return /^[+-]/.test(line) ? line.slice(1) : line;
    })
    .filter(Boolean)
    .filter((line) => !/^Proc-Type:\s*4,ENCRYPTED$/i.test(line))
    .filter((line) => !/^DEK-Info:\s*[A-Z0-9-]+,[0-9A-F]+$/i.test(line));
  const payload = lines.join('');
  return payload.length >= 40 && /^[A-Za-z0-9+/]+={0,2}$/.test(payload);
}

function containsPrivateKeyBlock(text) {
  privateKeyEnvelopePattern.lastIndex = 0;
  let match;
  while ((match = privateKeyEnvelopePattern.exec(text)) !== null) {
    if (plausiblePrivateKeyBody(match[2])) return true;
  }
  return false;
}

function scan(label, text) {
  for (const [kind, pattern] of secretPatterns) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) errors.push(`${kind} pattern found in ${label}`);
  }
  if (containsPrivateKeyBlock(text)) errors.push(`private key block pattern found in ${label}`);
}

function readText(relativePath) {
  try {
    return fs.readFileSync(path.join(root, relativePath), 'utf8');
  } catch (error) {
    errors.push(`unable to read ${relativePath}: ${error instanceof Error ? error.message : String(error)}`);
    return '';
  }
}

function requireText(relativePath, text, checks) {
  for (const [label, pattern] of checks) {
    pattern.lastIndex = 0;
    if (!pattern.test(text)) errors.push(`${relativePath} is missing required public truth: ${label}`);
  }
}

const rootPackage = JSON.parse(readText('package.json'));
const productManifest = JSON.parse(readText('.sthang/product-manifest.json'));
let publicVersion = '';
try {
  publicVersion = deriveProductReleaseIdentity({
    sourceVersion: rootPackage.version,
    publicVersion: productManifest?.proposal?.release?.publicVersion,
  }).publicVersion;
} catch (error) {
  errors.push(`public release identity is invalid: ${error instanceof Error ? error.message : String(error)}`);
}
const readme = readText('README.md');
const privacy = readText('PRIVACY.md');
const packageReadme = readText('packaging/windows/Read Me.txt');
const geminiRuntime = readText('apps/server/src/services/gemini.ts');

for (const [relativePath, text] of [
  ['README.md', readme],
  ['PRIVACY.md', privacy],
  ['packaging/windows/Read Me.txt', packageReadme],
]) {
  for (const [label, pattern] of [
    ['private repository claim', /\b(?:repository is private|private repository|repository remains private)\b/i],
    ['no-public-download claim', /\b(?:no public download|not (?:yet )?available (?:to|for) (?:the )?public)\b/i],
    ['release-candidate claim', /\brelease[- ]candidate\b/i],
  ]) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) errors.push(`${relativePath} contains stale ${label}`);
  }
}

const readmeChecks = [
  ['interaction store control', /`store: false`/i],
  ['Gemini Files API upload', /Gemini Files API/i],
  ['no explicit remote-file deletion', /does not\s+explicitly\s+delete\s+(?:that\s+)?remote\s+file/i],
  ['provider retention of up to 48 hours', /up to 48 hours/i],
];
if (publicVersion) {
  readmeChecks.unshift(
    ['verified public Beta version', new RegExp(`\\b${publicVersion.replaceAll('.', '\\.') }\\b`)],
    ['matching GitHub Release tag', new RegExp(`/releases/tag/v${publicVersion.replaceAll('.', '\\.') }\\b`)],
  );
}
requireText('README.md', readme, readmeChecks);

requireText('PRIVACY.md', privacy, [
  ['interaction store control', /`store: false`/i],
  ['Gemini Files API upload', /Gemini Files API/i],
  ['no explicit remote-file deletion', /does not\s+explicitly\s+delete\s+(?:that\s+)?remote\s+file/i],
  ['provider retention of up to 48 hours', /up to 48 hours/i],
  ['Files API independence from interaction retention', /independent\s+of\s+interaction\s+zero-data-retention\s+controls/i],
  ['not a zero-data-footprint workflow', /does not make Studio's current Gemini flow\s+a zero-data-footprint workflow/i],
]);

requireText('packaging/windows/Read Me.txt', packageReadme, [
  ['interaction store control', /store:false/i],
  ['Gemini Files API upload', /Gemini Files API/i],
  ['no explicit remote-file deletion', /does not\s+explicitly\s+delete\s+(?:that\s+)?remote\s+file/i],
  ['provider retention of up to 48 hours', /up to 48 hours/i],
]);

if (!/ai\.files\.upload\s*\(/.test(geminiRuntime)) {
  errors.push('Gemini runtime no longer matches the disclosed Files API upload behavior');
}
if (/ai\.files\.delete\s*\(/.test(geminiRuntime)) {
  errors.push('Gemini runtime now deletes Files API uploads; update the disclosure and product manifest before release');
}
if (!/store:\s*false\b/.test(geminiRuntime)) {
  errors.push('Gemini runtime no longer matches the disclosed store:false interaction behavior');
}

for (const file of currentFiles) {
  const full = path.join(root, file);
  let stat;
  try {
    stat = fs.statSync(full);
  } catch {
    continue;
  }
  if (!stat.isFile() || stat.size > 2_000_000) continue;
  const buffer = fs.readFileSync(full);
  if (buffer.includes(0)) continue;
  scan(file, buffer.toString('utf8'));
}

async function streamGitStdout(args, onChunk) {
  await new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      try {
        onChunk(chunk);
      } catch (error) {
        child.kill();
        reject(error);
      }
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0 && !signal) resolve();
      else reject(new Error(stderr.trim() || `git exited with ${signal || code}`));
    });
  });
}

try {
  const gitOptions = {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  const shallow = execFileSync('git', ['rev-parse', '--is-shallow-repository'], gitOptions).trim();
  if (shallow !== 'false') {
    errors.push('Git history scanning requires a full clone; shallow or indeterminate history is not accepted');
  } else {
    const historyArgs = [
      'log', '--all', '--root', '-m', '--no-renames', '--format=',
      '--no-ext-diff', '--no-textconv', '--no-color', '--no-show-signature',
    ];
    let pathRemainder = '';
    const seenHistoricalPaths = new Set();
    await streamGitStdout([...historyArgs, '--name-only', '-z', '--'], (chunk) => {
      const parts = (pathRemainder + chunk).split('\0');
      pathRemainder = parts.pop() ?? '';
      for (const file of parts) {
        if (!file || seenHistoricalPaths.has(file)) continue;
        seenHistoricalPaths.add(file);
        if (forbiddenPublicPath(file)) errors.push(`forbidden public path in Git history: ${JSON.stringify(file)}`);
      }
    });
    if (pathRemainder && !seenHistoricalPaths.has(pathRemainder) && forbiddenPublicPath(pathRemainder)) {
      errors.push(`forbidden public path in Git history: ${JSON.stringify(pathRemainder)}`);
    }

    // Stream full patch history with a sliding overlap larger than the longest
    // multiline private-key envelope (16 KiB body + PEM headers) so growing
    // local histories never hit execFileSync maxBuffer while preserving exact
    // cross-chunk detection.
    const HISTORY_OVERLAP_CHARS = 24 * 1024;
    const HISTORY_FLUSH_CHARS = 256 * 1024;
    let historyWindow = '';
    await streamGitStdout([...historyArgs, '--patch', '--'], (chunk) => {
      historyWindow += chunk;
      if (historyWindow.length >= HISTORY_FLUSH_CHARS) {
        scan('Git history', historyWindow);
        historyWindow = historyWindow.slice(-HISTORY_OVERLAP_CHARS);
      }
    });
    if (historyWindow) scan('Git history', historyWindow);
  }
} catch {
  errors.push('unable to scan Git history: Git failed or the history exceeded the scan buffer; no successful scan is claimed');
}

if (errors.length) {
  console.error('Public-readiness check failed:');
  for (const error of [...new Set(errors)]) console.error(`- ${error}`);
  process.exit(1);
}

console.log(`Public-readiness check passed (${currentFiles.length} current files; current tree + locally available Git refs/history scanned).`);

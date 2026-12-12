import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep individual npm commands usable on their own. In CI the caller has just
// built shared, and Node isolates test files in separate child processes.
// Only batch commands with identical flags. Refuse new shell syntax so adding
// a prerequisite to a suite can never silently omit it from the CI path.
export function nodeSuiteCommands(scripts, names) {
  if (!names.length || new Set(names).size !== names.length) throw new Error('Expected unique Node suite names.');
  const commands = [];
  const seen = new Set();
  for (const name of names) {
    if (!/^test:[\w-]+$/.test(name) || !scripts[name]) throw new Error('Unknown Node suite: ' + name);
    for (const part of scripts[name].split(' && ')) {
      if (part === 'npm run build --workspace @kcs/shared') continue;
      if (part === 'npm run test:timing-cache' && scripts['test:timing-cache'] === 'node scripts/test-timing-cache.mjs') {
        commands.push(['scripts/test-timing-cache.mjs']);
        continue;
      }
      const match = /^node ((?:--import tsx |--experimental-vm-modules )?--test) (.+)$/.exec(part);
      if (!match) throw new Error('Unsupported CI command in ' + name);
      const flags = match[1].split(' ');
      const previous = commands.at(-1);
      const files = match[2].split(' ');
      for (const file of files) {
        if (!/^tests\/[\w./-]+\.(?:mjs|mts|ts)$/.test(file) || seen.has(file)) {
          throw new Error('Invalid or duplicate test file in ' + name);
        }
        seen.add(file);
      }
      if (previous && flags.every((flag, i) => previous[i] === flag)) previous.push(...files);
      else commands.push([...flags, ...files]);
    }
  }
  return commands;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { scripts } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const concurrency = Math.max(1, Math.min(4, availableParallelism() - 1));
  for (const args of nodeSuiteCommands(scripts, process.argv.slice(2))) {
    const test = args.indexOf('--test');
    if (test !== -1) args.splice(test + 1, 0, '--test-concurrency=' + concurrency);
    const child = spawnSync(process.execPath, args, { stdio: 'inherit', windowsHide: true });
    if (child.error) throw child.error;
    if (child.status !== 0) process.exit(child.status ?? 1);
  }
}

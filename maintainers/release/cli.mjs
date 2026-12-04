import { fileURLToPath } from 'node:url';
import { ReleaseError, requireRelease } from './model.mjs';
import { parseReleaseArgs, runRelease } from './orchestrate.mjs';
import { prepareRelease } from './prepare.mjs';
import { createRunner } from './runner.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const runner = createRunner();

try {
  const args = process.argv.slice(2);
  if (args[0] === 'prepare') {
    requireRelease(args.length === 2, 'Use release:prepare -- X.Y.Z.');
    await prepareRelease(root, args[1], runner);
  } else {
    const settings = parseReleaseArgs(args, process.env.LOCALAPPDATA);
    const result = await runRelease(settings, { root, runner });
    for (const line of result.lines) console.log(line);
    if (!result.ok) process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof ReleaseError ? error.message : 'Studio release operation failed. Inspect the local checkout and operator tooling.');
  process.exitCode = 1;
}

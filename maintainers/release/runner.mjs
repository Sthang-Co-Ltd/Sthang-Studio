import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { MAX_PACKAGE_BYTES } from '../../scripts/update-protocol.mjs';
import { ReleaseError, requireRelease } from './model.mjs';

const exec = promisify(execFile);

export function createRunner() {
  return {
    async run(program, args, { cwd, label, timeout = 60_000, allowExit = [] }) {
      const npm = program === 'npm';
      const wrangler = program === 'wrangler';
      const binary = npm || wrangler || program === 'node' ? process.execPath : program;
      if (npm) requireRelease(process.env.npm_execpath, 'Invoke Studio release tools through npm run.');
      const prefix = npm ? [process.env.npm_execpath] : wrangler ? ['node_modules/wrangler/bin/wrangler.js'] : [];
      try {
        const result = await exec(binary, [...prefix, ...args], {
          cwd, encoding: 'buffer', windowsHide: true, timeout, maxBuffer: MAX_PACKAGE_BYTES,
          env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GIT_TERMINAL_PROMPT: '0' },
        });
        return { bytes: result.stdout, code: 0 };
      } catch (error) {
        if (allowExit.includes(error.code)) return { bytes: error.stdout, code: error.code };
        const detail = error.killed ? 'timed out' : 'failed';
        throw new ReleaseError(`${label} ${detail}.`);
      }
    },
    fetch(url, { redirects }) {
      return fetch(url, { redirect: redirects ? 'follow' : 'error', cache: 'no-store', signal: AbortSignal.timeout(60_000) });
    },
    now: Date.now,
    wait,
  };
}

export async function fetchBytes(runner, url, label, { optional = false, redirects = false, max = 128 * 1024 } = {}) {
  try {
    const response = await runner.fetch(url, { redirects });
    if (optional && response.status === 404) return null;
    requireRelease(response.ok && response.body, `${label} is unavailable.`);
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      requireRelease(size <= max, `${label} exceeds its byte limit.`);
      chunks.push(chunk);
    }
    requireRelease(size > 0, `${label} is empty.`);
    return Buffer.concat(chunks, size);
  } catch (error) {
    if (error instanceof ReleaseError) throw error;
    throw new ReleaseError(`${label} could not be downloaded.`);
  }
}

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
// The launcher imports this module directly with Node, before tsx is loaded.
import { requireHarnessConfig } from './harness-config.mts';

const timeout = 180_000;
const spec = 'tests/browser/media-preview-native.spec.mts';

async function generate(file: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  const child = spawn(env.FFMPEG_PATH || 'ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-n', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=25:d=180',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=180',
    '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'pools=2:frame-threads=2:log-level=error',
    '-threads', '2', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', file,
  ], { timeout, env, stdio: 'ignore', windowsHide: true });
  // Wait for close on cancellation, including on Windows where a live file
  // handle could otherwise prevent cleanup of the unfinished MP4.
  const stop = () => { child.kill(); };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (code !== 0) throw new Error('Synthetic preview encoding failed.');
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

// Overlap only the synthetic input with other files in this launch. There is
// no persistent cache, and no Studio preview or project state in this directory.
export function startLongPreviewSource(args: string[], env: NodeJS.ProcessEnv) {
  delete env.STHANG_BROWSER_LONG_INPUT;
  if (!args.includes(spec) || args.includes('--list') || !args.some(arg => arg !== spec && arg.endsWith('.spec.mts'))) return;
  const { runRoot } = requireHarnessConfig(env);
  const partial = path.join(runRoot, 'long-input.partial.mp4');
  const ready = path.join(runRoot, 'long-input.mp4');
  const failed = path.join(runRoot, 'long-input.failed');
  const controller = new AbortController();
  env.STHANG_BROWSER_LONG_INPUT = '1';
  const task = generate(partial, env, controller.signal)
    .then(() => fs.rename(partial, ready))
    .catch(async () => {
      if (!controller.signal.aborted) await fs.writeFile(failed, '', { flag: 'wx' });
    }).catch(() => false);
  return async () => {
    controller.abort();
    const outcome = await task;
    for (const file of [partial, ready, failed]) await fs.rm(file, { force: true });
    if (outcome === false) throw new Error('Could not signal synthetic preview preparation failure.');
  };
}

async function probe(file: string) {
  return fs.lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

export async function createLongPreviewSource(destination: string, env = process.env) {
  if (env.STHANG_BROWSER_LONG_INPUT !== '1') return generate(destination, env);
  const { runRoot } = requireHarnessConfig(env);
  const ready = path.join(runRoot, 'long-input.mp4');
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const source = await probe(ready);
    if (source) {
      if (!source.isFile() || !source.size) throw new Error('Invalid synthetic preview input.');
      return fs.copyFile(ready, destination, fs.constants.COPYFILE_EXCL);
    }
    if (await probe(path.join(runRoot, 'long-input.failed'))) break;
    await delay(100);
  }
  throw new Error('The isolated synthetic preview input could not be prepared.');
}

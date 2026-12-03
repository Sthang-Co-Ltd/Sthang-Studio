import { spawn } from 'node:child_process';
import type { CaptionPreviewFrame } from '@kcs/shared';
import { config } from '../config.js';
import { parsePreviewBboxes } from './caption-preview-bbox.js';
import type { NativePreviewFrame } from './preview-frame-cache.js';
import { previewFilter, previewTimeFilter } from './preview-filter.js';
import { PreviewPngReader } from './preview-png-reader.js';

/** stdout and stderr are independent pipes. Associate each PNG with explicitly
 * numbered branch-end markers before handing it to the validation gate. */
export function streamNativePreviewFrames(times: number[], width: number, height: number, directory: string,
  fonts: string, focus: boolean, alphaMode: boolean, signal: AbortSignal, receive: (index: number, frame: NativePreviewFrame) => void) {
  signal.throwIfAborted();
  const source = `trim=end_frame=${times.length},${previewTimeFilter(times)}`;
  const filter = previewFilter(source, directory, fonts, focus, alphaMode, true);
  const invalid = () => new Error('The local caption renderer returned an incomplete or unexpected frame.');
  return new Promise<void>((resolve, reject) => {
    const child = spawn(config.ffmpegPath, [
      '-hide_banner', '-loglevel', 'info', '-nostats', '-nostdin',
      '-f', 'lavfi', '-i', `color=black:s=${width}x${height}:r=1,format=rgba`,
      '-filter_complex_threads', '1', '-filter_complex', filter,
      '-map', '[png]', '-frames:v', String(times.length), '-fps_mode', 'passthrough', '-c:v', 'png', '-threads', '1',
      '-flush_packets', '1', '-f', 'image2pipe', 'pipe:1',
    ], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const reader = new PreviewPngReader();
    const pngs: Array<Buffer | undefined> = [];
    const boxes: Record<'caption' | 'focus', CaptionPreviewFrame['bounds'][]> = { caption: [], focus: [] };
    let next = 0;
    let tail = '';
    let bboxLog = '';
    let failure: Error | undefined;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const stop = (error: Error) => {
      if (failure) return;
      failure = error;
      child.kill();
      escalation = setTimeout(() => child.kill('SIGKILL'), 1000);
      escalation.unref();
    };
    const aborted = () => stop(new Error('Caption preview cancelled.'));
    const watchdog = setTimeout(() => stop(new Error('Caption preview timed out.')), width * height > 2_500_000 ? 10_000 : 5000);
    const flush = () => {
      while (!failure && !signal.aborted && pngs[next] && next < boxes.caption.length && (!focus || next < boxes.focus.length)) {
        receive(next, { png: pngs[next]!, bounds: boxes.caption[next], ...(focus ? { focusBounds: boxes.focus[next] } : {}) });
        pngs[next++] = undefined;
        watchdog.refresh();
      }
    };
    const line = (value: string) => {
      if (/\[bbox@|^\s*(?:x1:|n:\d+)/.test(value)) {
        bboxLog += value + '\n';
        if (bboxLog.length > 256_000) throw invalid();
      }
      for (const end of value.matchAll(/\[showinfo@(caption|focus)_end\s+@\s+[^\]]+\]\s+n:\s*(\d+)\b/g)) {
        const kind = end[1] as keyof typeof boxes;
        const index = Number(end[2]);
        if (index !== boxes[kind].length || index >= times.length || (kind === 'focus' && !focus)) throw invalid();
        const box = parsePreviewBboxes(bboxLog, width, height).find((row) => row[1] === kind && Number(row[2]) === index);
        boxes[kind].push(box && Number(box[7]) > 0 && Number(box[8]) > 0
          ? { x: Number(box[3]), y: Number(box[5]), width: Number(box[7]), height: Number(box[8]) } : null);
      }
    };
    child.stdout.on('data', (chunk: Buffer) => {
      if (failure) return;
      try {
        for (const png of reader.pushMany(chunk)) {
          if (pngs.length >= times.length || png.toString('ascii', 12, 16) !== 'IHDR' ||
            png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height) throw invalid();
          pngs.push(png);
        }
        flush();
      } catch { stop(invalid()); }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (failure) return;
      try {
        const lines = (tail + chunk.toString()).split(/\r\n|\r|\n/);
        tail = lines.pop()!;
        if (tail.length > 16_384) throw invalid();
        for (const value of lines) line(value);
        flush();
      } catch { stop(invalid()); }
    });
    child.once('error', () => stop(new Error('The local caption renderer could not start. Run System check.')));
    child.once('close', (code) => {
      clearTimeout(watchdog);
      clearTimeout(escalation);
      signal.removeEventListener('abort', aborted);
      if (failure || code !== 0 || next !== times.length || reader.incomplete) reject(failure || invalid());
      else resolve();
    });
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted();
  });
}

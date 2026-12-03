import path from 'node:path';
import { spawn } from 'node:child_process';
import { config } from '../config.js';
import { buildAssCaptionFilter } from './caption-renderer.js';

const alphaModeSupportCache = new Map<string, boolean>();

/** Probe whether the installed FFmpeg runtime exposes setparams=alpha_mode=premultiplied.
 * When supported, setting alpha_mode to premultiplied allows unpremultiply to handle
 * the premultiplied ink stream without warnings. On runtimes where setparams does not
 * expose alpha_mode, unpremultiply runs directly without requiring that metadata parameter.
 */
export async function probeSetparamsAlphaMode(ffmpegPath: string = config.ffmpegPath): Promise<boolean> {
  const cached = alphaModeSupportCache.get(ffmpegPath);
  if (cached !== undefined) return cached;
  const supported = await new Promise<boolean>((resolve) => {
    const child = spawn(ffmpegPath, [
      '-hide_banner', '-nostdin',
      '-f', 'lavfi', '-i', 'color=c=black:s=16x16:r=1',
      '-frames:v', '1',
      '-vf', 'setparams=alpha_mode=premultiplied',
      '-f', 'null', '-',
    ], { shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); resolve(false); }, 5000);
    child.on('error', () => { clearTimeout(timer); resolve(false); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(!timedOut && code === 0);
    });
  }).catch(() => false);
  alphaModeSupportCache.set(ffmpegPath, supported);
  return supported;
}

export function resetSetparamsAlphaModeCache() {
  alphaModeSupportCache.clear();
}

export function previewTimeFilter(times: number[]) {
  const pts = times.reduceRight((rest, time, index) => index === times.length - 1 ? String(time) : `if(eq(N,${index}),${time},${rest})`, '0');
  return `settb=1/1000,setpts='${pts}'`;
}

/** Render on black and white to recover coverage without double-applying style
 * opacity. All preview transports share the same native compositing recipe. */
export function previewFilter(source: string, directory: string, fonts: string, focus: boolean, alphaMode: boolean, pipe: boolean) {
  const ass = buildAssCaptionFilter(path.join(directory, 'captions.ass'), fonts);
  const split = focus ? 'split=3[black][whitebase][focusbase]' : 'split[black][whitebase]';
  const bounds = (kind: 'caption' | 'focus') => `bbox@${kind}=min_val=1` + (pipe
    ? `,showinfo@${kind}_end=checksum=0,nullsink` : kind === 'caption' ? '[minmax]' : '[focusBounds]');
  const focusFilter = focus ? `;[focusbase]${buildAssCaptionFilter(path.join(directory, 'focus.ass'), fonts)},format=gray,${bounds('focus')}` : '';
  const alpha = alphaMode ? 'setparams=alpha_mode=premultiplied,' : '';
  return `[0:v]${source},${split};[black]${ass},split[ink][subtract];[whitebase]lutrgb=r=255:g=255:b=255,${ass}[white];[white][subtract]blend=all_mode=subtract,format=gbrp,extractplanes=r,lut=y=255-val,split[alpha][mask];[ink][alpha]alphamerge,${alpha}unpremultiply=inplace=1,format=rgba[png];[mask]${bounds('caption')}${focusFilter}`;
}

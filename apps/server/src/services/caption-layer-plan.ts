import { captionLayerFrameCount, type CaptionLayerFrameRate } from '@kcs/shared';

export interface CaptionLayerRun {
  slotIndex: number;
  count: number;
}

export interface CaptionLayerPlan {
  header: string;
  uniquePaints: string[];
  runs: CaptionLayerRun[];
  frameCount: number;
}

const dialogue = /^Dialogue: (\d+),(\d+:[0-5]\d:[0-5]\d\.\d\d),(\d+:[0-5]\d:[0-5]\d\.\d\d),(.*)$/;
const maxUniqueStates = 200_000;

function assMilliseconds(timestamp: string) {
  const [hours, minutes, seconds, centiseconds] = timestamp.split(/[:.]/).map(BigInt);
  return hours * 3600000n + minutes * 60000n + seconds * 1000n + centiseconds * 10n;
}

export function planCaptionLayerTimeline(assDocument: string, duration: Parameters<typeof captionLayerFrameCount>[0], rate: CaptionLayerFrameRate): CaptionLayerPlan {
  if (![rate.num, rate.den].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new Error('The caption layer requires a positive rational frame rate.');
  }
  const frameCount = captionLayerFrameCount(duration, rate);
  if (!Number.isSafeInteger(frameCount)) throw new Error('The caption layer timeline is too long.');

  const events = /^\[Events\][ \t]*\r?$/m.exec(assDocument);
  if (!events) throw new Error('The compiled ASS document is missing its Events section.');
  const firstDialogue = /^Dialogue:/m.exec(assDocument.slice(events.index + events[0].length));
  const headerEnd = firstDialogue ? events.index + events[0].length + firstDialogue.index : assDocument.length;
  const header = assDocument.slice(0, headerEnd);

  const numerator = BigInt(rate.num);
  const frameStep = BigInt(rate.den) * 1000n;
  // The first n with n * frameStep >= t * numerator is ceil(t * numerator / frameStep).
  // Applying this to both endpoints preserves the half-open clock without visiting every frame.
  const firstFrameAt = (time: string) => Math.min(frameCount, Number(
    (assMilliseconds(time) * numerator + frameStep - 1n) / frameStep,
  ));
  const changes: Array<{ frame: number; order: number; paint?: string }> = [];
  for (const line of assDocument.slice(headerEnd).split(/\r?\n/)) {
    if (!line.startsWith('Dialogue:')) continue;
    const event = dialogue.exec(line);
    if (!event) throw new Error('The compiled ASS document contains invalid dialogue timing.');
    const [, layer, start, end, rest] = event;
    const atFrame = firstFrameAt(start);
    const endFrame = firstFrameAt(end);
    if (atFrame >= endFrame) continue;
    const order = changes.length;
    changes.push({ frame: atFrame, order, paint: `${layer}|${rest}` }, { frame: endFrame, order });
  }
  changes.sort((a, b) => a.frame - b.frame);

  const uniquePaints = [''];
  const slots = new Map<string, number>([['', 0]]);
  const runs: CaptionLayerRun[] = [];
  const active = new Map<number, string>();
  let blankUsed = false;
  let frame = 0;
  let change = 0;
  while (frame < frameCount) {
    while (change < changes.length && changes[change].frame === frame) {
      const { order, paint } = changes[change++];
      if (paint === undefined) active.delete(order);
      else active.set(order, paint);
    }
    const paint = [...active].sort(([a], [b]) => a - b).map(([, line]) => line).join('\n');
    let slotIndex = slots.get(paint);
    if (slotIndex === undefined) {
      slotIndex = uniquePaints.length;
      slots.set(paint, slotIndex);
      uniquePaints.push(paint);
    }
    if (slotIndex === 0) blankUsed = true;
    if (uniquePaints.length - Number(!blankUsed) > maxUniqueStates) {
      throw new Error('The caption layer exceeds the limit of 200,000 unique render states.');
    }
    const nextFrame = changes[change]?.frame ?? frameCount;
    const prior = runs.at(-1);
    if (prior?.slotIndex === slotIndex) prior.count += nextFrame - frame;
    else runs.push({ slotIndex, count: nextFrame - frame });
    frame = nextFrame;
  }
  if (!blankUsed) {
    uniquePaints.shift();
    for (const run of runs) run.slotIndex -= 1;
  }
  return { header, uniquePaints, runs, frameCount };
}

function assSlotTime(seconds: number) {
  const two = (value: number) => String(value).padStart(2, '0');
  return `${Math.floor(seconds / 3600)}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}.00`;
}

export function buildCompactCaptionLayerAss(header: string, uniquePaints: readonly string[], slotStart: number, slotCount: number) {
  const lines: string[] = [];
  for (let k = 0; k < slotCount; k += 1) {
    const paint = uniquePaints[slotStart + k];
    if (!paint) continue;
    const times = `${assSlotTime(k)},${assSlotTime(k + 1)}`;
    for (const line of paint.split('\n')) {
      const sep = line.indexOf('|');
      lines.push(`Dialogue: ${line.slice(0, sep)},${times},${line.slice(sep + 1)}`);
    }
  }
  if (!lines.length) return header;
  return header + (header.endsWith('\n') ? '' : '\n') + lines.join('\n') + '\n';
}

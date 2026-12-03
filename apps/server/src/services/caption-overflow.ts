import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { normalizeCaptionAppearance, type CaptionAppearance, type CaptionSegment } from '@kcs/shared';
import { config } from '../config.js';
import type { FontEvidence } from './preview-font-cache.js';
import { VerifiedCaptionLayouts } from './verified-caption-layouts.js';
import { buildAssCaptionFilter, buildAssDocument } from './caption-renderer.js';
import { CaptionOverflowBatchBudgetError, MAX_CAPTION_OVERFLOW_BATCH_CHARACTERS, MAX_CAPTION_OVERFLOW_TOTAL_CHARACTERS,
  planCaptionOverflowBatches } from './caption-overflow-batches.js';

/** A layout rejection must not be mistaken for a failed preview transport. */
export class CaptionOverflowError extends Error {
  readonly code = 'CAPTION_OVERFLOW';
  constructor(message = 'Caption extends outside the video. Reduce Size, increase Max width, or adjust its position.',
    readonly captionGroups: string[][] = [], readonly kind: 'overflow' | 'unverifiable' = 'overflow') {
    super(message);
    this.name = 'CaptionOverflowError';
  }
}

const verified = new VerifiedCaptionLayouts();
const verifiedStates = new VerifiedCaptionLayouts();
let cacheGeneration = 0;

export function invalidateCaptionOverflowCache(cacheScope?: string) {
  cacheGeneration += 1;
  verified.invalidate(cacheScope);
  verifiedStates.invalidate(cacheScope);
}
const MAX_STATES = 8192;
const MAX_FRAME_PIXELS = 32_000_000;
const unverifiable = () => new CaptionOverflowError('Caption bounds could not be safely checked. Reduce Size or the number of overlapping captions, then try again.', [], 'unverifiable');

function timestamp(seconds: number) {
  return `${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}.00`;
}

/** Translate the whole ASS coordinate system without changing its wrapping budget.
 * Enlarging both PlayRes and the physical canvas keeps all font/outline scales 1:1.
 */
export function buildCaptionOverflowProbe(document: string, width: number, height: number, padX: number, padY = padX,
  stateCaptionIndices?: ReadonlyMap<string, number[]>) {
  const header: string[] = [];
  const groups = new Map<string, string[]>();
  for (const line of document.split('\n')) {
    if (line.startsWith('PlayResX:')) header.push(`PlayResX: ${width + padX * 2}`);
    else if (line.startsWith('PlayResY:')) header.push(`PlayResY: ${height + padY * 2}`);
    else if (line.startsWith('Style: ')) {
      const parts = line.slice(7).split(',');
      for (const index of [19, 20, 21]) parts[index] = String(Number(parts[index]) + (index === 21 ? padY : padX));
      header.push('Style: ' + parts.join(','));
    } else if (line.startsWith('Dialogue: ')) {
      // Split only the fixed ASS fields; commas in text and \\pos must survive.
      const parts = line.slice(10).split(',');
      const key = `${parts[1]},${parts[2]}`;
      for (const index of [5, 6, 7]) if (Number(parts[index])) parts[index] = String(Number(parts[index]) + (index === 7 ? padY : padX));
      parts[1] = ''; parts[2] = '';
      const event = parts.join(',').replace(/\\pos\(([-\d.]+),([-\d.]+)\)/g,
        (_, x: string, y: string) => `\\pos(${Number(x) + padX},${Number(y) + padY})`);
      const events = groups.get(key) || [];
      events.push(event);
      groups.set(key, events);
    } else header.push(line);
  }
  const paintedStates = new Map<string, Map<string, number[]>>();
  for (const [interval, events] of groups) {
    if (events.every((event) => {
      // The renderer writes one explicit temporal alpha triple before each cue.
      // A fully transparent fade endpoint has no paint and needs no measurement.
      const tags = [...event.matchAll(/\\1a&H([0-9A-F]{2})&\\3a&H([0-9A-F]{2})&\\4a&H([0-9A-F]{2})&/g)];
      return tags.length > 0 && tags.every((tag) => tag[1] === 'FF' && tag[2] === 'FF' && tag[3] === 'FF');
    })) continue;
    const state = events.join('\n');
    const sources = paintedStates.get(state) || new Map<string, number[]>();
    const indices = stateCaptionIndices?.get(interval);
    if (indices?.length) sources.set(indices.join(','), indices);
    paintedStates.set(state, sources);
  }
  // An actual state can cover another state's ink only when geometry, layers,
  // text and inline paint boundaries match and EVERY corresponding opacity is at
  // least as high. Keep the observed Pareto frontier, never invent a combination
  // of independent cue/layer opacity maxima that did not actually occur.
  const geometry = new Map<string, Array<{ state: string; alphas: number[]; groups: number[][] }>>();
  for (const [state, sources] of paintedStates) {
    const alphas: number[] = [];
    const paintKey = state.replace(/\\([134]a)&H([0-9A-F]{2})&/g, (_, tag: string, alpha: string) => {
      alphas.push(parseInt(alpha, 16));
      return `\\${tag}&H??&`;
    }).replace(/\\1c&H[0-9A-F]{6}&/gi, '\\1c&H??????&'); // The subtraction matte removes fill RGB.
    // In diagnostic mode, dominance only covers the same source groups. A more
    // opaque DIFFERENT caption can prove fit, but cannot prove that a dimmer one
    // also overflows. Exact duplicate paint retains every actual occurrence.
    const key = paintKey + (stateCaptionIndices ? `\0${[...sources.keys()].sort().join(';')}` : '');
    const candidates = geometry.get(key) || [];
    candidates.push({ state, alphas, groups: [...sources.values()] });
    geometry.set(key, candidates);
  }
  const states: string[] = [];
  const captionGroups: number[][][] = [];
  for (const candidates of geometry.values()) {
    candidates.sort((a, b) => a.alphas.reduce((sum, value) => sum + value, 0) - b.alphas.reduce((sum, value) => sum + value, 0));
    const frontier: typeof candidates = [];
    for (const candidate of candidates) {
      if (!frontier.some((other) => other.alphas.every((value, index) => value <= candidate.alphas[index]))) {
        frontier.push(candidate);
        states.push(candidate.state);
        captionGroups.push(candidate.groups);
      }
    }
  }
  if (states.length > MAX_STATES) throw unverifiable();
  const paddedHeader = header.join('\n');
  return { paddedHeader, states, count: states.length, captionGroups,
    get document() { return probeDocument(paddedHeader, states); } };
}

function probeDocument(header: string, states: string[]) {
  const events = states.flatMap((state, index) => state.split('\n').map((event) => {
    const parts = event.split(',');
    parts[1] = timestamp(index); parts[2] = timestamp(index + 1);
    return 'Dialogue: ' + parts.join(',');
  }));
  return header + '\n' + events.join('\n') + '\n';
}

/** Resolve a BMP codepoint from the bounded Unicode cmap formats used by the
 * reviewed faces. Unknown formats return undefined and retain max-advance guard.
 */
export function captionCmapGlyph(table: Buffer, codepoint: number): number | undefined {
  if (table.length < 2) throw unverifiable();
  const format = table.readUInt16BE(0);
  if (format === 4) {
    if (table.length < 16) throw unverifiable();
    const length = table.readUInt16BE(2);
    const segments = table.readUInt16BE(6) / 2;
    if (!Number.isInteger(segments) || !segments || length > table.length || 16 + segments * 8 > length) throw unverifiable();
    for (let index = 0; index < segments; index++) {
      const end = table.readUInt16BE(14 + index * 2);
      const start = table.readUInt16BE(16 + segments * 2 + index * 2);
      if (codepoint < start || codepoint > end) continue;
      const delta = table.readInt16BE(16 + segments * 4 + index * 2);
      const rangeAt = 16 + segments * 6 + index * 2;
      const range = table.readUInt16BE(rangeAt);
      if (!range) return (codepoint + delta) & 0xffff;
      const glyphAt = rangeAt + range + (codepoint - start) * 2;
      if (glyphAt < 16 + segments * 8 || glyphAt + 2 > length) throw unverifiable();
      const glyph = table.readUInt16BE(glyphAt);
      return glyph ? (glyph + delta) & 0xffff : 0;
    }
    return 0;
  }
  if (format === 12) {
    if (table.length < 16) throw unverifiable();
    const length = table.readUInt32BE(4);
    const groups = table.readUInt32BE(12);
    if (groups > 65536 || length > table.length || 16 + groups * 12 > length) throw unverifiable();
    for (let index = 0; index < groups; index++) {
      const at = 16 + index * 12;
      const start = table.readUInt32BE(at); const end = table.readUInt32BE(at + 4);
      if (codepoint >= start && codepoint <= end) return table.readUInt32BE(at + 8) + codepoint - start;
    }
    return 0;
  }
  return undefined;
}

/** Read only published SFNT metrics; no guessed average glyph widths. TTC table
 * offsets are absolute within the collection. Malformed/unknown faces fail closed.
 */
function parseFontFaces(bytes: Buffer) {
  const u16 = (at: number) => bytes.readUInt16BE(at);
  const i16 = (at: number) => bytes.readInt16BE(at);
  const u32 = (at: number) => bytes.readUInt32BE(at);
  const collection = bytes.toString('ascii', 0, 4) === 'ttcf';
  if (collection && u32(8) > 128) throw unverifiable();
  const offsets = collection
    ? Array.from({ length: u32(8) }, (_, index) => u32(12 + index * 4)) : [0];
  if (!offsets.length) throw unverifiable();
  return offsets.map((offset) => {
    const count = u16(offset + 4);
    if (count > 256) throw unverifiable();
    const tables = new Map<string, { at: number; size: number }>();
    for (let index = 0; index < count; index++) {
      const entry = offset + 12 + index * 16;
      const at = u32(entry + 8); const size = u32(entry + 12);
      if (at + size > bytes.length) throw unverifiable();
      tables.set(bytes.toString('ascii', entry, entry + 4), { at, size });
    }
    const head = tables.get('head'); const hhea = tables.get('hhea'); const os2 = tables.get('OS/2');
    if (!head || head.size < 54 || !hhea || hhea.size < 36) throw unverifiable();
    const units = u16(head.at + 18);
    const bboxWidth = i16(head.at + 40) - i16(head.at + 36);
    const bboxHeight = i16(head.at + 42) - i16(head.at + 38);
    const hheaHeight = i16(hhea.at + 4) - i16(hhea.at + 6);
    const heights = [units, hheaHeight];
    const lineHeights = [bboxHeight, hheaHeight + Math.max(0, i16(hhea.at + 8))];
    if (os2 && os2.size >= 78) {
      const typoHeight = i16(os2.at + 68) - i16(os2.at + 70);
      const winHeight = u16(os2.at + 74) + u16(os2.at + 76);
      heights.push(typoHeight, winHeight);
      lineHeights.push(typoHeight + Math.max(0, i16(os2.at + 72)), winHeight);
    }
    // libass normalizes the selected font's vertical metrics. Taking the smallest
    // positive published normalization height bounds every supported metric choice.
    const denominator = Math.min(...heights.filter((height) => height > 0));
    if (!units || !Number.isFinite(denominator) || bboxWidth <= 0 || bboxHeight <= 0) throw unverifiable();
    const maxAdvance = u16(hhea.at + 10) / denominator;
    const maps: Buffer[] = [];
    const cmap = tables.get('cmap'); const hmtx = tables.get('hmtx'); const maxp = tables.get('maxp');
    const metrics = u16(hhea.at + 34);
    const glyphs = maxp && maxp.size >= 6 ? u16(maxp.at + 4) : 0;
    if (cmap && cmap.size >= 4 && hmtx && maxp && maxp.size >= 6) {
      const records = u16(cmap.at + 2);
      if (records > 128 || 4 + records * 8 > cmap.size || !metrics || metrics > glyphs || metrics * 4 > hmtx.size) throw unverifiable();
      for (let index = 0; index < records; index++) {
        const record = cmap.at + 4 + index * 8;
        const platform = u16(record); const encoding = u16(record + 2);
        if (platform !== 0 && !(platform === 3 && (encoding === 1 || encoding === 10))) continue;
        const relative = u32(record + 4);
        if (relative + 2 > cmap.size) throw unverifiable();
        if (u16(cmap.at + relative) === 14) continue; // Variation-selector map, not a default character map.
        maps.push(bytes.subarray(cmap.at + relative, cmap.at + cmap.size));
      }
    }
    return {
      advance: maxAdvance, line: Math.max(...lineHeights) / denominator,
      glyphWidth: bboxWidth / denominator, glyphHeight: bboxHeight / denominator,
      spaceAdvance(codepoint: number) {
        if (!maps.length) return maxAdvance;
        return Math.max(...maps.map((map) => {
          const glyph = captionCmapGlyph(map, codepoint);
          if (!glyph) return maxAdvance;
          if (glyph >= glyphs) throw unverifiable();
          return u16(hmtx!.at + Math.min(glyph, metrics - 1) * 4) / denominator;
        }));
      },
    };
  });
}

type ParsedFaces = ReturnType<typeof parseFontFaces>;
const parsed = new Map<string, ParsedFaces>();
function parsedFaces(bytes: Buffer) {
  const digest = createHash('sha256').update(bytes).digest('hex');
  const faces = parsed.get(digest) ?? parseFontFaces(bytes);
  parsed.delete(digest);
  parsed.set(digest, faces);
  let count = [...parsed.values()].reduce((sum, item) => sum + item.length, 0);
  for (const [key, item] of parsed) {
    if (count <= 32) break;
    parsed.delete(key);
    count -= item.length;
  }
  return faces;
}

async function fontSignature(directory: string, spaces: ReadonlySet<number>, evidence?: FontEvidence) {
  const hash = createHash('sha256');
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  if (!files.length || entries.some((entry) => !entry.isFile())) throw unverifiable();
  let faces: ParsedFaces = [];
  let signature: string;
  const retained = evidence?.files.map((file) => parsed.get(file.sha256));
  if (evidence?.directory === directory && retained?.every((set) => set !== undefined)
    && evidence.files.length === files.length && evidence.files.every((file, index) => file.name === files[index])
    && (await Promise.all(evidence.files.map(async (file) => {
      const stat = await fs.lstat(path.join(directory, file.name)).catch(() => undefined);
      return stat?.isFile() && stat.size === file.size && stat.mtimeMs === file.mtimeMs;
    }))).every(Boolean)) {
    signature = evidence.signature;
    faces = retained.flat();
  } else {
    for (const name of files) {
      const bytes = await fs.readFile(path.join(directory, name));
      faces.push(...(evidence ? parsedFaces(bytes) : parseFontFaces(bytes)));
      hash.update(name).update('\0').update(bytes).update('\0');
    }
    signature = hash.digest('hex');
  }
  const spaceAdvances = new Map([...spaces].map((point) => [point, Math.max(...faces.map((face) => face.spaceAdvance(point)))]));
  return { signature, spaceAdvances, advance: Math.max(...faces.map((face) => face.advance)),
    line: Math.max(...faces.map((face) => face.line)), glyphWidth: Math.max(...faces.map((face) => face.glyphWidth)),
    glyphHeight: Math.max(...faces.map((face) => face.glyphHeight)) };
}

/** The output frame limit does not bound upstream filter evaluation on every
 * FFmpeg scheduler. Bound the source before rendering so metadata cannot include
 * a look-ahead frame after the final ASS state has ended. */
export function captionOverflowSourceFilter(count: number) {
  if (!Number.isInteger(count) || count < 1 || count > MAX_STATES) throw unverifiable();
  return `trim=end_frame=${count},settb=1/1,setpts=PTS-STARTPTS`;
}

/** Every synthetic state occupies exactly one second at 1 fps. Fail closed on
 * missing, repeated, reordered or mistimed samples, even if their boxes fit. */
export function parseCaptionOverflowBounds(output: string, count: number): number[][] {
  captionOverflowSourceFilter(count);
  const frames = output.split(/(?=^frame:)/m).filter((frame) => frame.startsWith('frame:'));
  if (frames.length !== count) throw unverifiable();
  return frames.map((frame, index) => {
    const header = /^frame:(\d+)\s+pts:\s*(-?\d+)\s+pts_time:\s*([^\s]+)[ \t]*\r?$/m.exec(frame);
    if (!header || Number(header[1]) !== index || Number(header[2]) !== index
      || Number(header[3]) !== index) throw unverifiable();
    const bounds = ['x1', 'x2', 'y1', 'y2'].map((key) => {
      const values = [...frame.matchAll(new RegExp(`^lavfi\\.bbox\\.${key}=(\\d+)$`, 'gm'))];
      if (values.length !== 1) throw unverifiable();
      const value = Number(values[0][1]);
      if (!Number.isSafeInteger(value)) throw unverifiable();
      return value;
    });
    if (bounds[0] > bounds[1] || bounds[2] > bounds[3]) throw unverifiable();
    return bounds;
  });
}

async function measure(file: string, fontDirectory: string, width: number, height: number, count: number, signal?: AbortSignal, shouldCancel?: () => boolean) {
  signal?.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const child = spawn(config.ffmpegPath, [
      '-hide_banner', '-nostdin', '-loglevel', 'error',
      '-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:r=1,format=rgba`,
      '-filter_complex', `[0:v]${captionOverflowSourceFilter(count)},split[black][whitebase];[black]${buildAssCaptionFilter(file, fontDirectory)}[ink];[whitebase]lutrgb=r=255:g=255:b=255,${buildAssCaptionFilter(file, fontDirectory)}[white];[white][ink]blend=all_mode=subtract,format=gbrp,extractplanes=r,lut=y=255-val,metadata=mode=add:key=preflight:value=1,bbox=min_val=0,metadata=mode=print:file=-[bounds]`,
      '-map', '[bounds]',
      '-frames:v', String(count), '-f', 'null', '-',
    ], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let failure: Error | undefined;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const stop = (error: Error) => {
      failure ||= error;
      if (escalation) return;
      child.kill();
      escalation = setTimeout(() => child.kill('SIGKILL'), 1000);
    };
    const abort = () => stop(signal?.reason instanceof Error ? signal.reason : new Error('Caption bounds check cancelled.'));
    signal?.addEventListener('abort', abort, { once: true });
    const cancellation = setInterval(() => { if (shouldCancel?.()) stop(new Error('Caption bounds check cancelled.')); }, 100);
    const timer = setTimeout(() => stop(unverifiable()), 120_000);
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      if (output.length > 4_000_000) stop(unverifiable());
    });
    child.stderr.resume(); // Never expose paths, source text, or native diagnostics to users.
    child.once('error', () => { failure ||= unverifiable(); });
    child.once('close', (code) => {
      clearTimeout(timer);
      clearInterval(cancellation);
      if (escalation) clearTimeout(escalation);
      signal?.removeEventListener('abort', abort);
      if (failure || code !== 0) reject(failure || unverifiable());
      else resolve(output);
    });
    if (signal?.aborted) abort();
  });
}

/** Measure the actual native paint, including decoration, overlaps and motion.
 * No size change, estimated Latin metrics, arbitrary token split, or clipped-frame
 * fit inference is permitted. Recovered coverage > 0 is ink, including faint antialias/glow.
 * Successful exact documents are cached only in bounded process memory.
 */
interface CaptionOverflowInput {
  captions: CaptionSegment[];
  appearance: Partial<CaptionAppearance> | undefined;
  width: number;
  height: number;
  fontDirectory: string;
  fontEvidence?: FontEvidence;
  workDir: string;
  signal?: AbortSignal;
  shouldCancel?: () => boolean;
  cacheScope?: string;
  collectIssues?: boolean;
  allowBatches?: boolean;
}

/** Also bound speculative preview work before compiling ASS or allocating a native canvas. */
export function checkCaptionOverflowBudget({ captions, width, height }: Pick<CaptionOverflowInput, 'captions' | 'width' | 'height'>) {
  if (![width, height].every((value) => Number.isInteger(value) && value > 0 && value <= 8192)
    || captions.length > 10_000 || captions.some((caption) => caption.text.length > 4096)
    || captions.reduce((sum, caption) => sum + caption.text.length, 0) > MAX_CAPTION_OVERFLOW_BATCH_CHARACTERS) throw unverifiable();
  const boundaries = captions.flatMap((caption) => [
    { at: caption.startMs, delta: caption.text.length + 1 },
    { at: caption.endMs, delta: -caption.text.length - 1 },
  ]).sort((a, b) => a.at - b.at || a.delta - b.delta);
  let overlappingCharacters = 0;
  for (const boundary of boundaries) {
    overlappingCharacters += boundary.delta;
    if (overlappingCharacters > 4096) throw unverifiable();
  }
}

async function validateCaptionOverflowDocument(input: CaptionOverflowInput): Promise<void> {
  const { captions, width, height, fontDirectory, workDir, signal, shouldCancel, cacheScope } = input;
  const checkCancelled = () => { signal?.throwIfAborted(); if (shouldCancel?.()) throw new Error('Caption bounds check cancelled.'); };
  checkCancelled();
  checkCaptionOverflowBudget(input);
  if (!captions.some((caption) => caption.text.trim())) return;
  const appearance = normalizeCaptionAppearance(input.appearance);
  const stateCaptionIndices = input.collectIssues ? new Map<string, number[]>() : undefined;
  const document = buildAssDocument(captions, appearance, width, height, undefined, undefined, stateCaptionIndices);
  const generation = cacheGeneration;
  let fonts: Awaited<ReturnType<typeof fontSignature>>;
  try {
    const spaces = new Set(captions.flatMap((caption) => [...caption.text]
      .filter((char) => /\s/u.test(char) && !/[\r\n\t]/u.test(char)).map((char) => char.codePointAt(0)!)));
    fonts = await fontSignature(fontDirectory, spaces, input.fontEvidence);
  } catch { throw unverifiable(); }
  checkCancelled();
  // Preserve a generous native inspection guard around the saved video frame.
  // A touched guard is never accepted as a fit.
  const em = appearance.fontSize1080 * height / 1080;
  const decoration = Math.max(appearance.outlineWidth1080 + appearance.shadowWidth1080,
    appearance.backgroundPadding1080, (appearance.glowWidth1080 || 0) + 8) * height / 1080;
  // Invisible format/filler glyphs can separate blank lines without matching \s.
  // Count them conservatively too, so distant ink cannot escape the inspection guard.
  let blankAdvanceX = 0;
  let blankAdvanceY = 0;
  for (const caption of captions) {
    for (const match of caption.text.matchAll(/[\s\p{Default_Ignorable_Code_Point}\u2800]+/gu)) {
      const rows = match[0].replace(/\r\n/g, '\n').split('\n');
      blankAdvanceY = Math.max(blankAdvanceY, (rows.length - 1) * fonts.line);
      blankAdvanceX = Math.max(blankAdvanceX,
        ...rows.map((row) => [...row].reduce((sum, char) => sum + (fonts.spaceAdvances.get(char.codePointAt(0)!) ?? (char === '\t' ? 8 : 1) * fonts.advance), 0)));
    }
  }
  // Keep each axis independent: a horizontal blank span does not enlarge the
  // vertical guard. Published face bounds replace the old arbitrary four-em
  // floor, which rejected ordinary 4K portrait frames before native measurement.
  const padX = Math.ceil(Math.max(512, em * (blankAdvanceX + fonts.glyphWidth)) + decoration * 2);
  const padY = Math.ceil(Math.max(512, em * (blankAdvanceY + fonts.glyphHeight), em * fonts.line) + decoration * 2);
  const canvasWidth = width + padX * 2;
  const canvasHeight = height + padY * 2;
  const probe = buildCaptionOverflowProbe(document, width, height, padX, padY, stateCaptionIndices);
  if (!(probe.count > 0 && probe.count <= MAX_STATES && canvasWidth * canvasHeight <= MAX_FRAME_PIXELS)) throw unverifiable();
  checkCancelled();
  const scope = cacheScope ?? '';
  const suffix = `\0${width}x${height}+${padX}x${padY}\0${fonts.signature}\0${config.ffmpegPath}\0${scope}`;
  const signature = scope && createHash('sha256').update(document).update(suffix).digest('hex');
  if (scope && verified.has(signature, scope)) return;
  const prefix = scope && createHash('sha256').update(probe.paddedHeader).update('\0');
  const pending = probe.states.map((state, index) => ({ state, index,
    key: prefix && prefix.copy().update(state).update(suffix).digest('hex'),
  })).filter(({ key }) => !key || !verifiedStates.has(key, scope));
  if (!pending.length) {
    if (scope && generation === cacheGeneration) verified.remember(signature, scope);
    return;
  }
  let directory: string;
  try {
    await fs.mkdir(workDir, { recursive: true });
    directory = await fs.mkdtemp(path.join(workDir, 'caption-bounds-'));
  } catch { throw unverifiable(); }
  try {
    const file = path.join(directory, 'bounds.ass');
    await fs.writeFile(file, probeDocument(probe.paddedHeader, pending.map(({ state }) => state)));
    const output = await measure(file, fontDirectory, canvasWidth, canvasHeight, pending.length, signal, shouldCancel);
    const overflowGroups = new Map<string, string[]>();
    const measuredBounds = parseCaptionOverflowBounds(output, pending.length);
    for (const [index, bounds] of measuredBounds.entries()) {
      // A blank or incomplete measurement never establishes fit.
      const [left, right, top, bottom] = bounds;
      if (left === 0 || top === 0 || right >= canvasWidth - 1 || bottom >= canvasHeight - 1) throw unverifiable();
      if (left < padX || right >= padX + width || top < padY || bottom >= padY + height) {
        if (!input.collectIssues) throw new CaptionOverflowError();
        const groups = probe.captionGroups[pending[index].index];
        if (!groups?.length) overflowGroups.set('', []);
        for (const group of groups || []) {
          const ids = group.map((captionIndex) => captions[captionIndex]?.id).filter((id): id is string => typeof id === 'string');
          overflowGroups.set(JSON.stringify(ids), ids);
        }
      }
    }
    checkCancelled();
    if (overflowGroups.size) throw new CaptionOverflowError(undefined, [...overflowGroups.values()]);
  } catch (error) {
    checkCancelled();
    if (error instanceof CaptionOverflowError) throw error;
    throw unverifiable();
  } finally {
    await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
  checkCancelled();
  if (scope && cacheGeneration === generation) {
    for (const { key } of pending) verifiedStates.remember(key, scope);
    verified.remember(signature, scope);
  }
}


/** Inspect every source cue, while keeping each connected temporal overlap group
 * intact. Only the oversized path uses batches; final video/ASS export still
 * receives the complete unmodified caption list and original source clocks.
 * The optional tighter character budget is solely for bounded native fixtures.
 */
export async function validateCaptionOverflow(
  input: CaptionOverflowInput,
  maxBatchCharacters = MAX_CAPTION_OVERFLOW_BATCH_CHARACTERS,
): Promise<void> {
  input.signal?.throwIfAborted();
  // Interactive preview has one whole-request budget. Long exports retain
  // their existing bounded partitioning across disjoint overlap groups.
  if (input.allowBatches === false) return validateCaptionOverflowDocument(input);
  const totalCharacters = input.captions.reduce((sum, caption) => sum + caption.text.length, 0);
  if (maxBatchCharacters === MAX_CAPTION_OVERFLOW_BATCH_CHARACTERS && totalCharacters <= MAX_CAPTION_OVERFLOW_BATCH_CHARACTERS) {
    return validateCaptionOverflowDocument(input);
  }
  if (input.shouldCancel?.()) throw new Error('Caption bounds check cancelled.');
  if (!input.captions.some((caption) => caption.text.trim())) return;
  if (totalCharacters > MAX_CAPTION_OVERFLOW_TOTAL_CHARACTERS) throw unverifiable();

  // The old native process had a 120s limit. A multi-batch request gets that
  // same ceiling in aggregate, including the planning and cleanup intervals.
  const deadline = AbortSignal.timeout(120_000);
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
  const check = () => {
    input.signal?.throwIfAborted();
    if (input.shouldCancel?.()) throw new Error('Caption bounds check cancelled.');
    if (deadline.aborted) throw unverifiable();
  };
  try {
    check();
    const batches = planCaptionOverflowBatches(input.captions, maxBatchCharacters);
    const appearance = normalizeCaptionAppearance(input.appearance);
    // Count the *actual* measured paint frontier. The many transient states of
    // a faded caption must not be mistaken for independently measured frames.
    // This preliminary zero-offset probe is only a budget check: every accepted
    // batch is then re-probed with its real native padding and font metrics.
    let measuredStates = 0;
    for (const batch of batches) {
      check();
      const indices = input.collectIssues ? new Map<string, number[]>() : undefined;
      const document = buildAssDocument(batch.captions, appearance, input.width, input.height, undefined, undefined, indices);
      measuredStates += buildCaptionOverflowProbe(document, input.width, input.height, 0, 0, indices).count;
      if (measuredStates > MAX_STATES) throw unverifiable();
      check();
    }

    const overflowGroups = new Map<string, string[]>();
    for (const batch of batches) {
      check();
      try {
        await validateCaptionOverflowDocument({ ...input, captions: batch.captions, signal });
      } catch (error) {
        check();
        if (!(error instanceof CaptionOverflowError) || error.kind !== 'overflow') throw error;
        if (!input.collectIssues) throw error;
        // The validator resolves indices back to the exact source IDs inside
        // this batch. No index remapping, ID rewriting, or partial diagnostics.
        for (const ids of error.captionGroups.length ? error.captionGroups : [[]]) {
          overflowGroups.set(JSON.stringify(ids), ids);
        }
      }
    }
    check();
    if (overflowGroups.size) throw new CaptionOverflowError(undefined, [...overflowGroups.values()]);
  } catch (error) {
    check();
    if (error instanceof CaptionOverflowBatchBudgetError) throw unverifiable();
    if (error instanceof CaptionOverflowError) throw error;
    throw unverifiable();
  }
}

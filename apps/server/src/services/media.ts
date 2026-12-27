import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config } from '../config.js';

const maxRangeCacheFiles = 64;
const maxRangeCacheBytes = 512 * 1024 * 1024;

export function runCommand(command: string, args: string[], label: string, timeoutMs = 0): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = timeoutMs > 0 ? setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)} seconds.`));
    }, timeoutMs) : null;

    child.stdout?.on('data', (d) => { stdout += String(d); });
    child.stderr?.on('data', (d) => { stderr += String(d); });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(new Error(`${label} could not start (${command}). ${error.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${label} failed (exit ${code}). ${stderr.trim() || stdout.trim()}`));
    });
  });
}

function readUInt16(buffer: Buffer, offset: number, littleEndian: boolean) {
  return littleEndian ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset);
}

function readUInt32(buffer: Buffer, offset: number, littleEndian: boolean) {
  return littleEndian ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset);
}

async function readWaveHeader(handle: fs.FileHandle, size: number, prefix?: Buffer) {
  const buffer = Buffer.alloc(size);
  let offset = prefix?.copy(buffer) ?? 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
    if (!bytesRead) return buffer.subarray(0, offset);
    offset += bytesRead;
  }
  return buffer;
}

/**
 * Fast path for Studio's normalized PCM WAVs. It avoids spawning ffprobe on every
 * cache lookup while failing closed to the existing ffprobe path for unusual WAVs.
 */
export async function waveDurationMs(filePath: string): Promise<number | null> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 44) return null;
    const prefixSize = Math.min(stat.size, 4096);
    let buffer = await readWaveHeader(handle, prefixSize);
    if (buffer.length < 12) return null;
    // readWaveHeader retries short reads. Only EOF can leave the request unfilled.
    let fileSize = buffer.length < prefixSize ? buffer.length : stat.size;
    let scanLimit = Math.min(fileSize, 1024 * 1024);

    const container = buffer.toString('ascii', 0, 4);
    const format = buffer.toString('ascii', 8, 12);
    if (!['RIFF', 'RIFX', 'RF64'].includes(container) || format !== 'WAVE') return null;
    const littleEndian = container !== 'RIFX';
    let byteRate = 0;
    let dataSize: number | null = null;
    let dataEnd = 0;
    let offset = 12;

    while (offset + 8 <= scanLimit) {
      const dataOffset = offset + 8;
      const chunkId = dataOffset <= buffer.length ? buffer.toString('ascii', offset, offset + 4) : null;
      const chunkSize = chunkId === null ? 0 : readUInt32(buffer, offset + 4, littleEndian);
      const isFormat = chunkId === 'fmt ' && chunkSize >= 16 && dataOffset + 16 <= scanLimit;
      // Large metadata can push a chunk header or the fmt fields past the prefix.
      // Extend once, then retry this chunk within the bytes actually read.
      if (chunkId === null || (isFormat && dataOffset + 16 > buffer.length)) {
        buffer = await readWaveHeader(handle, scanLimit, buffer);
        if (buffer.length < scanLimit) {
          fileSize = buffer.length;
          scanLimit = buffer.length;
          if (dataEnd > fileSize) return 0; // data may precede fmt.
        }
        continue;
      }
      if (isFormat) {
        const audioFormat = readUInt16(buffer, dataOffset, littleEndian);
        const channels = readUInt16(buffer, dataOffset + 2, littleEndian);
        const sampleRate = readUInt32(buffer, dataOffset + 4, littleEndian);
        byteRate = readUInt32(buffer, dataOffset + 8, littleEndian);
        const blockAlign = readUInt16(buffer, dataOffset + 12, littleEndian);
        const bitsPerSample = readUInt16(buffer, dataOffset + 14, littleEndian);
        if (![1, 3].includes(audioFormat) || channels < 1 || sampleRate < 1000 || byteRate < 1 || blockAlign < 1 || bitsPerSample < 1) return null;
      } else if (chunkId === 'data') {
        if (chunkSize === 0xffffffff) return null; // RF64 ds64 parsing stays on the ffprobe fallback path.
        // Zero rejects a known-broken cache. Null would let ffprobe guess a
        // shorter duration from the surviving samples and accept it.
        dataEnd = dataOffset + chunkSize;
        if (dataEnd > fileSize) return 0;
        dataSize = chunkSize;
      }

      if (byteRate > 0 && dataSize != null) {
        const durationMs = Math.round(dataSize / byteRate * 1000);
        return Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : null;
      }

      const paddedSize = chunkSize + (chunkSize % 2);
      if (paddedSize < 0 || dataOffset + paddedSize <= offset) return null;
      offset = dataOffset + paddedSize;
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function durationFastOrProbe(filePath: string) {
  const fast = await waveDurationMs(filePath);
  return fast ?? probeDurationMs(filePath);
}

/** FFmpeg audio-stream ordinal (0:a:N), independent of video/subtitle order. */
export function defaultAudioOrdinal(streams: ReadonlyArray<{ codec_type?: string; disposition?: { default?: number } }>) {
  const audio = streams.filter((stream) => stream.codec_type === 'audio');
  return audio.length ? Math.max(0, audio.findIndex((stream) => stream.disposition?.default === 1)) : null;
}

export async function probeDefaultAudioOrdinal(inputPath: string) {
  const { stdout } = await runCommand(config.ffprobePath, [
    '-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_type:stream_disposition=default',
    '-of', 'json', inputPath,
  ], 'Audio stream probe', 20_000);
  return defaultAudioOrdinal(JSON.parse(stdout).streams || []);
}

export async function normalizeAudioFile(inputPath: string, outputPath: string) {
  const ordinal = await probeDefaultAudioOrdinal(inputPath);
  if (ordinal === null) throw new Error('The uploaded media does not contain usable audio.');
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await runCommand(config.ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', inputPath,
    '-map', `0:a:${ordinal}`, '-vn',
    '-ac', '1', '-ar', '16000',
    '-c:a', 'pcm_s16le',
    '-af', 'aresample=async=1:first_pts=0',
    outputPath,
  ], 'FFmpeg audio normalization');

  const durationMs = await durationFastOrProbe(outputPath);
  if (!Number.isFinite(durationMs) || durationMs < 100) throw new Error('The uploaded media does not contain usable audio.');
  return { outputPath, durationMs, audioOrdinal: ordinal };
}

export async function probeDurationMs(filePath: string) {
  const { stdout } = await runCommand(config.ffprobePath, [
    '-v', 'error', '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1', filePath,
  ], 'FFprobe');
  return Math.round(Number(stdout.trim()) * 1000);
}

async function linkOrCopy(sourcePath: string, outputPath: string) {
  await fs.rm(outputPath, { force: true });
  try {
    await fs.link(sourcePath, outputPath);
  } catch {
    await fs.copyFile(sourcePath, outputPath);
  }
}

async function trimRangeCache(rangeCacheDir: string, keepPath: string) {
  try {
    const names = (await fs.readdir(rangeCacheDir)).filter((name) => name.endsWith('.wav'));
    const entries = (await Promise.all(names.map(async (name) => {
      const filePath = path.join(rangeCacheDir, name);
      try {
        const stat = await fs.stat(filePath);
        return { filePath, size: stat.size, atimeMs: stat.atimeMs };
      } catch {
        return null;
      }
    }))).filter((entry): entry is { filePath: string; size: number; atimeMs: number } => Boolean(entry));
    entries.sort((a, b) => b.atimeMs - a.atimeMs);
    let keptBytes = 0;
    let keptFiles = 0;
    for (const entry of entries) {
      const isCurrent = entry.filePath === keepPath;
      const fits = keptFiles < maxRangeCacheFiles && keptBytes + entry.size <= maxRangeCacheBytes;
      if (isCurrent || fits) {
        keptFiles += 1;
        keptBytes += entry.size;
      } else {
        await fs.rm(entry.filePath, { force: true });
      }
    }
  } catch {
    // Range caching is an optimization. Cleanup failure must never block captions.
  }
}

/**
 * Prepare a normalized range once and reuse it across regeneration/refinement jobs.
 * Cached range WAVs live beside normalized.wav, so media replacement invalidates
 * them with the rest of the project cache.
 */
export async function makeAudioChunk(sourceWav: string, outputPath: string, startMs: number, durationMs: number) {
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  const sourceDurationMs = await durationFastOrProbe(sourceWav);
  if (!Number.isFinite(sourceDurationMs) || sourceDurationMs <= 0) throw new Error('The normalized audio is empty or incomplete.');
  const normalizedStart = Math.max(0, Math.round(startMs));
  const normalizedDuration = Math.max(1, Math.round(durationMs));
  const requestedEnd = normalizedStart + normalizedDuration;

  // Full regeneration already has the exact normalized WAV. A hard link avoids a
  // second full-video FFmpeg decode/encode while cleanup remains non-destructive.
  if (normalizedStart <= 5 && requestedEnd >= sourceDurationMs - 5) {
    await linkOrCopy(sourceWav, outputPath);
    return { outputPath, durationMs: sourceDurationMs, cacheHit: true, directSource: true };
  }

  const sourceStat = await fs.stat(sourceWav);
  const cacheKey = crypto.createHash('sha256')
    .update(`range-wav-v1:${sourceStat.size}:${Math.round(sourceStat.mtimeMs)}:${normalizedStart}:${normalizedDuration}`)
    .digest('hex')
    .slice(0, 24);
  const rangeCacheDir = path.join(path.dirname(sourceWav), 'ranges');
  const cachedPath = path.join(rangeCacheDir, `${cacheKey}.wav`);
  await fs.mkdir(rangeCacheDir, { recursive: true });

  const cachedDuration = await waveDurationMs(cachedPath);
  if (cachedDuration && Math.abs(cachedDuration - normalizedDuration) <= 250) {
    // The validation read supplies best-effort atime for eviction. Explicit
    // utimes would also rewrite mtime on every hard-linked working copy.
    await linkOrCopy(cachedPath, outputPath);
    return { outputPath, durationMs: cachedDuration, cacheHit: true, directSource: false };
  }
  await fs.rm(cachedPath, { force: true });

  const tempPath = `${cachedPath}.${process.pid}.${Date.now()}.tmp.wav`;
  try {
    await runCommand(config.ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-ss', (normalizedStart / 1000).toFixed(3),
      '-t', (normalizedDuration / 1000).toFixed(3),
      '-i', sourceWav,
      '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
      tempPath,
    ], 'FFmpeg timing chunk');
    const actualDuration = await durationFastOrProbe(tempPath);
    if (!Number.isFinite(actualDuration) || actualDuration < 20) throw new Error('FFmpeg produced an empty timing chunk.');
    await fs.rename(tempPath, cachedPath);
    await trimRangeCache(rangeCacheDir, cachedPath);
    await linkOrCopy(cachedPath, outputPath);
    return { outputPath, durationMs: actualDuration, cacheHit: false, directSource: false };
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
}

export async function removeWorkingDir(dir: string) {
  await fs.rm(dir, { recursive: true, force: true });
}

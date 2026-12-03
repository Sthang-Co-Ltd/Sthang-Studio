import type { VideoExportEncoderCapability, VideoExportSourceInfo } from '@kcs/shared';

let nvdecDisabled = false;

export function isNvdecDisabled(): boolean {
  return nvdecDisabled;
}

export function disableNvdecForSession(): void {
  nvdecDisabled = true;
}

export function resetNvdecSessionState(): void {
  nvdecDisabled = false;
}

export function shouldUseNvdecDecode(
  encoder: Pick<VideoExportEncoderCapability, 'encoder'>,
  source: Pick<VideoExportSourceInfo, 'videoCodec'>,
): boolean {
  const codec = source.videoCodec.toLowerCase();
  return !isNvdecDisabled()
    && (encoder.encoder === 'h264_nvenc' || encoder.encoder === 'hevc_nvenc')
    && (codec === 'h264' || codec === 'hevc');
}

export function hwDecodeInputArgs(useNvdec: boolean): string[] {
  return useNvdec ? ['-hwaccel', 'cuda'] : [];
}

export function nvdecCpuFilterPrefix(
  useNvdec: boolean,
  source: Pick<VideoExportSourceInfo, 'pixelFormat'>,
): string[] {
  // NVDEC downloads Main10 as p010le. Restore the CPU decoder's planar layout
  // before scaling so both paths use the same 10-bit to 8-bit conversion.
  return useNvdec && source.pixelFormat === 'yuv420p10le' ? ['format=yuv420p10le'] : [];
}

interface NvdecFallbackOptions<T> {
  useNvdec: boolean;
  isCancelled: () => boolean;
  /** Both attempts must use the same encoder. */
  attempt: (useNvdec: boolean) => Promise<T>;
}

export async function runWithNvdecFallback<T>({
  useNvdec, isCancelled, attempt,
}: NvdecFallbackOptions<T>): Promise<T> {
  if (!useNvdec) return attempt(false);

  try {
    return await attempt(true);
  } catch (error) {
    if (isCancelled()) throw error;
  }

  // Quarantine CUDA decoding only when retrying with the same encoder succeeds.
  const result = await attempt(false);
  disableNvdecForSession();
  return result;
}

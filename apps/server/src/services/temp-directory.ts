import fs from 'node:fs/promises';
import path from 'node:path';

/** Convert an absolute Windows path to a Win32 extended-length path (\\?\ or \\?\UNC\)
 * so legacy MAX_PATH (260) limits in Win32 APIs, libuv mkdtemp, and FFmpeg/libass do not apply. */
export function toWindowsExtendedPath(filePath: string): string {
  if (process.platform !== 'win32' || !path.win32.isAbsolute(filePath)) return filePath;
  return path.win32.toNamespacedPath(filePath).replace(/\//g, '\\');
}

function fromWindowsExtendedPath(filePath: string): string {
  if (filePath.startsWith('\\\\?\\UNC\\')) return `\\\\${filePath.slice(8)}`;
  if (filePath.startsWith('\\\\?\\')) return filePath.slice(4);
  return filePath;
}

/** Create a private temp directory without failing at Windows's 247-char uv_fs_mkdtemp cliff. */
export async function makeTempDirectory(parent: string, prefix: string): Promise<string> {
  const template = path.join(parent, prefix);
  if (process.platform === 'win32') {
    const absolute = path.resolve(template);
    if (absolute.length + 6 >= 240 && !absolute.startsWith('\\\\?\\')) {
      return fromWindowsExtendedPath(await fs.mkdtemp(toWindowsExtendedPath(absolute)));
    }
  }
  return fs.mkdtemp(template);
}

import { watch, type BigIntStats, type FSWatcher } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { isPrivateArtifactPathSegment } from '@keeco/contracts';
import type { DiskEntry } from '@keeco/files';

export function artifactIdentity(info: BigIntStats) {
  return info.ino ? `${info.dev}:${info.ino}:${info.birthtimeNs}` : '';
}

const mediaTypes: Record<string, string> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.zip': 'application/zip'
};

export function visibleArtifactName(name: string) {
  return (
    !isPrivateArtifactPathSegment(name) && !['.DS_Store', 'Thumbs.db', 'desktop.ini'].includes(name)
  );
}

export async function scanArtifactDirectory(
  root: string,
  include: (parts: string[]) => boolean = () => true
): Promise<DiskEntry[]> {
  const result: DiskEntry[] = [];
  const walk = async (parts: string[]) => {
    const directory = join(root, ...parts);
    const origin = await lstat(directory, { bigint: true });
    if (
      !origin.isDirectory() ||
      (await realpath(directory)).normalize('NFC') !== directory.normalize('NFC')
    )
      throw new Error('artifact_directory_changed');
    const children = (await readdir(directory)).filter(visibleArtifactName).sort();
    for (const name of children) {
      const path = [...parts, name];
      if (!include(path)) continue;
      const info = await lstat(join(root, ...path), { bigint: true });
      if (!info.isFile() && !info.isDirectory()) continue;
      const folder = info.isDirectory();
      result.push({
        path: path.join('/'),
        identity: artifactIdentity(info),
        folder,
        sizeBytes: folder ? 0 : Number(info.size),
        updatedAt: new Date(Number(info.mtimeMs)).toISOString(),
        mediaType: folder
          ? ''
          : (mediaTypes[extname(name).toLowerCase()] ?? 'application/octet-stream')
      });
      if (folder) await walk(path);
    }
    const current = await lstat(directory, { bigint: true });
    if (
      !current.isDirectory() ||
      artifactIdentity(origin) !== artifactIdentity(current) ||
      origin.mtimeNs !== current.mtimeNs
    )
      throw new Error('artifact_directory_changed');
  };
  await walk([]);
  return result;
}

export function watchArtifactDirectory(
  root: string,
  changed: () => Promise<void>,
  onError: (error: unknown) => void
) {
  let watcher: FSWatcher | undefined;
  let debounce: NodeJS.Timeout | undefined;
  let pending: Promise<void> | undefined;
  let stopped = false;
  const schedule = (delay = 150) => {
    if (stopped) return;
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = undefined;
      if (pending) return schedule();
      pending = changed()
        .catch(onError)
        .finally(() => {
          pending = undefined;
        });
    }, delay);
    debounce.unref();
  };
  try {
    watcher = watch(root, { recursive: true, persistent: false }, (_event, file) => {
      if (!file || file.split(/[\\/]/u).every(visibleArtifactName)) schedule();
    });
    watcher.on('error', (error) => {
      watcher?.close();
      onError(error);
    });
  } catch (error) {
    onError(error);
  }
  const check = setInterval(() => schedule(0), 15_000);
  check.unref();
  schedule(0);
  return {
    refresh: () => schedule(),
    async close() {
      stopped = true;
      watcher?.close();
      clearInterval(check);
      if (debounce) clearTimeout(debounce);
      await pending;
    }
  };
}

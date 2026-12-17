import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { DownloadItem, WebContents } from 'electron';
import type { ManualRelease } from './manual-update.js';

// Keep Chromium's platform download protections. The unsigned catalog never grants execution.
export async function saveInstaller(
  contents: WebContents,
  directory: string,
  release: ManualRelease,
  progress: (percent: number) => void
): Promise<string> {
  const { url, bytes, sha256 } = release;
  const name = decodeURIComponent(new URL(url).pathname.split('/').pop()!);
  if (!/^KeeCo-[\w.+-]+\.(?:dmg|exe|AppImage|deb)$/.test(name) || bytes > 2 ** 31)
    throw new Error('invalid_installer');
  await mkdir(directory, { recursive: true });
  const folder = await mkdtemp(join(directory, 'KeeCo-'));
  const pending = join(folder, name + '.partial');
  const destination = join(folder, name);
  const partition = contents.session;
  const request = partition.webRequest;
  let item: DownloadItem | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = () => reject(new Error('installer_download_failed'));
      let attachment = false;
      request.onBeforeRequest((details, done) => done({ cancel: details.url !== url }));
      request.onHeadersReceived((details, done) => {
        if (details.statusCode !== 200 || details.url !== url) return done({ cancel: true });
        attachment = true;
        const headers = Object.fromEntries(
          Object.entries(details.responseHeaders ?? {}).filter(
            ([name]) => !/^(content-disposition|content-type|set-cookie)$/i.test(name)
          )
        );
        done({
          responseHeaders: {
            ...headers,
            'Content-Disposition': ['attachment'],
            'Content-Type': ['application/octet-stream']
          }
        });
      });
      partition.once('will-download', (event, next) => {
        if (
          next.getURL() !== url ||
          next.getURLChain().length !== 1 ||
          next.getTotalBytes() > bytes
        ) {
          event.preventDefault();
          return fail();
        }
        item = next;
        clearTimeout(timeout);
        timeout = setTimeout(fail, 30 * 60 * 1000);
        next.setSavePath(pending);
        next.on('updated', () => {
          const count = next.getReceivedBytes();
          if (count > bytes) next.cancel();
          else progress(Math.min(99, Math.floor((count * 100) / bytes)));
        });
        next.once('done', (_, status) => {
          item = undefined;
          if (status === 'completed' && next.getReceivedBytes() === bytes) resolve();
          else fail();
        });
      });
      timeout = setTimeout(fail, 30_000);
      // session.downloadURL bypasses webRequest redirect filtering. Attachment navigations
      // use the filtered session and abort the navigation when Chromium starts the download.
      void contents.loadURL(url).catch(() => {
        if (!attachment) fail();
      });
    });
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(pending)) hash.update(chunk);
    if (hash.digest('hex') !== sha256) throw new Error('installer_hash_mismatch');
    await rename(pending, destination);
    return destination;
  } catch (error) {
    item?.cancel();
    await rm(pending, { force: true });
    await rmdir(folder).catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timeout);
    partition.removeAllListeners('will-download');
    // This partition belongs solely to the installer. Deny late responses after a timeout.
    request.onBeforeRequest((_, done) => done({ cancel: true }));
    request.onHeadersReceived((_, done) => done({ cancel: true }));
  }
}

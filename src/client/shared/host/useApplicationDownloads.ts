import { useEffect, useState } from 'react';
import {
  desktopCatalogUrl,
  linuxCatalogUrl,
  parseLinuxDownloads,
  mobileUpdateManifestUrl,
  mobileUpdateManifestSchema,
  downloadPublisherPath,
  downloadPublisherSchema,
  type DownloadPublisher
} from '@keeco/contracts/download-publisher';
import { parseDesktopDownloads, type DesktopDownload } from './desktopDownloads';

export function useApplicationDownloads(enabled = true) {
  const [publisher, setPublisher] = useState<DownloadPublisher | null>(null);
  const [downloads, setDownloads] = useState<DesktopDownload[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    let active = true;
    const timeout = setTimeout(() => abort.abort(), 15_000);
    setLoading(true);
    setFailed(false);
    const options = {
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal: abort.signal
    } as const;
    setPublisher(null);
    setDownloads([]);
    async function load() {
      const configuration = await fetch(downloadPublisherPath, options);
      if (!configuration.ok) throw new Error('download_publisher_unavailable');
      const { publisher: value } = await configuration.json();
      if (value === null || abort.signal.aborted) return [];
      const configured = downloadPublisherSchema.parse(value);
      const catalog = async (url: string): Promise<unknown> => {
        const response = await fetch(url, options);
        if (response.status === 404) return null;
        if (!response.ok) throw new Error('download_catalog_unavailable');
        const raw = await response.text();
        if (raw.length > 32 * 1024) throw new Error('download_catalog_invalid');
        return JSON.parse(raw);
      };
      const installers: DesktopDownload[] = [];
      const results = await Promise.allSettled([
        catalog(desktopCatalogUrl(configured)).then((raw) => {
          if (raw) installers.push(...parseDesktopDownloads(raw, configured));
        }),
        catalog(linuxCatalogUrl(configured)).then((raw) => {
          if (raw) installers.push(...parseLinuxDownloads(raw, configured));
        }),
        ...configured.mobilePlatforms.map(async (platform) => {
          const raw = await catalog(mobileUpdateManifestUrl(configured, platform));
          if (raw === null) return;
          const item = mobileUpdateManifestSchema.parse(raw);
          if (item.platform !== platform || item.channel !== configured.channel)
            throw new Error('download_catalog_invalid');
          if (item.platform === 'android') configured.androidApkPath = item.path;
          else if (item.channel === 'stable') configured.iosAppStoreUrl = item.url;
          else {
            delete configured.iosAppStoreUrl;
            configured.iosTestFlightUrl = item.url;
          }
        })
      ]);
      if (!active) return;
      setPublisher(configured);
      setFailed(results.some((item) => item.status === 'rejected'));
      return installers;
    }
    void load()
      .then((items) => {
        if (active && items) setDownloads(items);
      })
      .catch(() => {
        if (active) setFailed(true);
      })
      .finally(() => {
        clearTimeout(timeout);
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      clearTimeout(timeout);
      abort.abort();
    };
  }, [attempt, enabled]);

  return { publisher, downloads, loading, failed, retry: () => setAttempt((value) => value + 1) };
}

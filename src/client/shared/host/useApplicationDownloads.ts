import { useEffect, useState } from 'react';
import {
  desktopCatalogUrl,
  linuxCatalogUrl,
  parseLinuxDownloads,
  mobileUpdateManifestUrl,
  mobileUpdateManifestSchema,
  downloadPublisherPath,
  downloadPublisherSchema
} from '@keeco/contracts/download-publisher';
import {
  mobileInstallerUrl,
  parseDesktopDownloads,
  type DesktopDownload
} from './desktopDownloads';

export interface ApplicationDownloads {
  downloads: DesktopDownload[];
  mobile: { android: string | null; ios: string | null };
}

export async function fetchDownloadPublisher(signal: AbortSignal) {
  const response = await fetch(downloadPublisherPath, {
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    signal
  });
  if (!response.ok) throw new Error('download_publisher_unavailable');
  const { publisher } = await response.json();
  return publisher === null ? null : downloadPublisherSchema.parse(publisher);
}

export function useApplicationDownloads(enabled = true) {
  const [available, setAvailable] = useState<ApplicationDownloads | null>(null);
  useEffect(() => {
    setAvailable(null);
    if (!enabled) return;
    const abort = new AbortController();
    let active = true;
    const timeout = setTimeout(() => abort.abort(), 15_000);
    const options = {
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal: abort.signal
    } as const;
    async function load() {
      const configured = await fetchDownloadPublisher(abort.signal);
      if (!configured || abort.signal.aborted) return;
      const catalog = async (url: string): Promise<unknown> => {
        const response = await fetch(url, options);
        if (response.status === 404) return null;
        if (!response.ok) throw new Error('download_catalog_unavailable');
        const raw = await response.text();
        if (raw.length > 32 * 1024) throw new Error('download_catalog_invalid');
        return JSON.parse(raw);
      };
      const downloads: DesktopDownload[] = [];
      const mobile = {
        android: mobileInstallerUrl(configured, 'android'),
        ios: mobileInstallerUrl(configured, 'ios')
      };
      await Promise.allSettled([
        catalog(desktopCatalogUrl(configured)).then((raw) => {
          if (raw) downloads.push(...parseDesktopDownloads(raw, configured));
        }),
        catalog(linuxCatalogUrl(configured)).then((raw) => {
          if (raw) downloads.push(...parseLinuxDownloads(raw, configured));
        }),
        ...configured.mobilePlatforms.map(async (platform) => {
          const raw = await catalog(mobileUpdateManifestUrl(configured, platform));
          if (raw === null) return;
          const item = mobileUpdateManifestSchema.parse(raw);
          if (item.platform !== platform || item.channel !== configured.channel)
            throw new Error('download_catalog_invalid');
          mobile[platform] = item.platform === 'android' ? configured.origin + item.path : item.url;
        })
      ]);
      if (active && (downloads.length || mobile.android || mobile.ios))
        setAvailable({ downloads, mobile });
    }
    void load()
      .catch(() => undefined)
      .finally(() => clearTimeout(timeout));
    return () => {
      active = false;
      clearTimeout(timeout);
      abort.abort();
    };
  }, [enabled]);

  return enabled ? available : null;
}

import { isDesktopVersion } from './version.js';
import semver from 'semver';
import { fetchUpdateFeed } from './update-feed.js';

import {
  desktopCatalogUrl,
  desktopDownloadRoot,
  linuxCatalogUrl,
  macStoreConfigSchema,
  macStoreManifestSchema,
  macStoreManifestUrl,
  parseLinuxDownloads,
  type DownloadPublisher
} from '@keeco/contracts/download-publisher';

export interface ManualRelease {
  version: string;
  url: string;
  notes?: string;
  bytes: number;
  sha256: string;
}

/** Only a host-selected installer can be opened; this does not authorize installation. */
export function selectManualRelease(
  value: unknown,
  currentVersion: string,
  platform: string,
  arch: string,
  publisher: DownloadPublisher,
  linuxFormat: 'AppImage' | 'deb' = process.env.APPIMAGE ? 'AppImage' : 'deb'
): ManualRelease | null {
  if (platform === 'linux') {
    const item = parseLinuxDownloads(value, publisher).find(
      (entry) => entry.arch === arch && entry.format === linuxFormat
    );
    if (
      !item ||
      !isDesktopVersion(item.version) ||
      !isDesktopVersion(currentVersion) ||
      (!semver.prerelease(currentVersion) && semver.prerelease(item.version)) ||
      !semver.gt(item.version, currentVersion)
    )
      return null;
    return {
      version: item.version,
      url: item.url,
      bytes: Number(item.bytes),
      sha256: item.sha256,
      ...(item.notes && { notes: item.notes })
    };
  }
  const catalog = value as { schemaVersion?: number; downloads?: unknown[] } | null;
  if (
    !catalog ||
    catalog.schemaVersion !== 1 ||
    !Array.isArray(catalog.downloads) ||
    catalog.downloads.length > 4 ||
    !isDesktopVersion(currentVersion)
  )
    throw new Error('update_metadata_invalid');
  const targets = new Set<string>();
  let selected: ManualRelease | null = null;
  for (const raw of catalog.downloads) {
    const item = raw as Record<string, unknown> | null;
    if (
      !item ||
      typeof item.version !== 'string' ||
      !isDesktopVersion(item.version) ||
      !['darwin', 'win32'].includes(String(item.platform)) ||
      !['arm64', 'x64'].includes(String(item.arch)) ||
      typeof item.url !== 'string' ||
      (item.notes !== undefined && (typeof item.notes !== 'string' || item.notes.length > 2000)) ||
      typeof item.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(item.sha256) ||
      !Number.isSafeInteger(item.bytes) ||
      Number(item.bytes) <= 0
    )
      throw new Error('update_metadata_invalid');
    const key = `${item.platform}-${item.arch}`;
    if (targets.has(key)) throw new Error('update_metadata_invalid');
    targets.add(key);
    const suffix = item.platform === 'darwin' ? `mac-${item.arch}.dmg` : `win-${item.arch}.exe`;
    const expected = `${desktopDownloadRoot(publisher)}v${item.version}/${encodeURIComponent(`KeeCo-${item.version}-${suffix}`)}`;
    if (item.url !== expected) throw new Error('update_metadata_invalid');
    if (
      item.platform === platform &&
      item.arch === arch &&
      (semver.prerelease(currentVersion) !== null || semver.prerelease(item.version) === null) &&
      semver.gt(item.version, currentVersion)
    )
      selected = {
        version: item.version,
        url: item.url,
        bytes: Number(item.bytes),
        sha256: item.sha256,
        ...(item.notes && { notes: item.notes })
      };
  }
  return selected;
}

export interface ManualUpdatePort {
  check(currentVersion: string): Promise<ManualRelease | null>;
  download(
    release: ManualRelease,
    progress: (percent: number) => void
  ): Promise<() => Promise<void>>;
}

export function macStoreUpdatePort(config: unknown, open: (url: string) => Promise<void>) {
  const publisher = macStoreConfigSchema.parse(config);
  const store: 'TestFlight' | 'App Store' =
    publisher.channel === 'beta' ? 'TestFlight' : 'App Store';
  return {
    store,
    async check(currentVersion: string) {
      const raw = await fetchUpdateFeed(macStoreManifestUrl(publisher));
      const item = macStoreManifestSchema.parse(JSON.parse(raw));
      if (item.channel !== publisher.channel) throw new Error('update_metadata_invalid');
      const order = semver.compare(item.version, currentVersion);
      if (order < 0 || (order === 0 && item.build <= publisher.build)) return null;
      return {
        version: item.version + ' (' + item.build + ')',
        notes: item.notes,
        open: () => open(item.url)
      };
    }
  };
}

export type MacStoreUpdatePort = ReturnType<typeof macStoreUpdatePort>;

export function manualUpdatePort(
  platform: string,
  arch: string,
  download: ManualUpdatePort['download'],
  publisher: DownloadPublisher
): ManualUpdatePort {
  return {
    check: async (currentVersion) =>
      selectManualRelease(
        JSON.parse(
          await fetchUpdateFeed(
            platform === 'linux' ? linuxCatalogUrl(publisher) : desktopCatalogUrl(publisher)
          )
        ),
        currentVersion,
        platform,
        arch,
        publisher
      ),
    download
  };
}

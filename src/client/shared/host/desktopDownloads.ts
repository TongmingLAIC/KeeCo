import { desktopDownloadRoot, type DownloadPublisher } from '@keeco/contracts/download-publisher';

export function mobileInstallerUrl(
  publisher: DownloadPublisher,
  platform: DownloadPublisher['mobilePlatforms'][number]
) {
  if (!publisher.mobilePlatforms.includes(platform)) return null;
  if (platform === 'android' && publisher.androidApkPath)
    return publisher.origin + publisher.androidApkPath;
  if (platform === 'ios') return publisher.iosAppStoreUrl ?? publisher.iosTestFlightUrl ?? null;
  return null;
}

export interface DesktopDownload {
  platform: 'darwin' | 'win32' | 'linux';
  format?: 'AppImage' | 'deb' | 'PKG' | 'DMG';
  arch: 'arm64' | 'x64';
  version: string;
  url: string;
  bytes: number;
  sha256: string;
  acceptance: string;
}

export function installerKey(item: DesktopDownload) {
  return [item.platform, item.arch, item.format].filter(Boolean).join('-');
}

export function parseDesktopDownloads(
  value: unknown,
  publisher: DownloadPublisher
): DesktopDownload[] {
  type Entry = DesktopDownload & { pkg?: Pick<DesktopDownload, 'url' | 'bytes' | 'sha256'> };
  const catalog = value as { schemaVersion?: number; downloads?: Entry[] } | null;
  if (
    !catalog ||
    catalog.schemaVersion !== 1 ||
    !Array.isArray(catalog.downloads) ||
    catalog.downloads.length > 4
  )
    throw new Error('invalid_download_catalog');
  const targets = new Set<string>();
  return catalog.downloads.flatMap<DesktopDownload>((entry) => {
    const suffix = entry.platform === 'darwin' ? `mac-${entry.arch}.dmg` : `win-${entry.arch}.exe`;
    const root = desktopDownloadRoot(publisher);
    const key = `${entry.platform}-${entry.arch}`;
    if (
      !['darwin', 'win32'].includes(entry.platform) ||
      entry.format !== undefined ||
      !['arm64', 'x64'].includes(entry.arch) ||
      targets.has(key) ||
      typeof entry.version !== 'string' ||
      entry.version.length > 64 ||
      !/^[0-9a-zA-Z.+-]+$/.test(entry.version) ||
      entry.url !==
        `${root}v${entry.version}/${encodeURIComponent(`KeeCo-${entry.version}-${suffix}`)}` ||
      !/^[a-f0-9]{64}$/.test(entry.sha256) ||
      !Number.isSafeInteger(entry.bytes) ||
      entry.bytes <= 0 ||
      typeof entry.acceptance !== 'string' ||
      entry.acceptance.length > 500
    )
      throw new Error('invalid_download_catalog');
    targets.add(key);
    if (entry.pkg === undefined) return [entry];
    const { pkg, ...primary } = entry;
    if (
      !pkg ||
      entry.platform !== 'darwin' ||
      pkg.url !== entry.url.replace(/\.dmg$/, '.pkg') ||
      !Number.isSafeInteger(pkg.bytes) ||
      pkg.bytes <= 0 ||
      !/^[a-f0-9]{64}$/.test(pkg.sha256)
    )
      throw new Error('invalid_download_catalog');
    return [
      { ...primary, format: 'DMG' },
      { ...primary, format: 'PKG', url: pkg.url, bytes: pkg.bytes, sha256: pkg.sha256 }
    ];
  });
}

import { z } from 'zod';

const testFlight = z
  .string()
  .max(128)
  .regex(/^https:\/\/testflight\.apple\.com\/join\/[a-zA-Z0-9]+$/);
const appStore = z
  .string()
  .max(512)
  .regex(/^https:\/\/apps\.apple\.com\/(?:[a-z]{2}\/)?app\/(?:[\w.%-]+\/)?id[1-9]\d{0,18}$/);

/** A publisher is selected by the operator. Only canonical HTTPS origins are accepted. */
export const downloadPublisherSchema = z.strictObject({
  origin: z.string().refine((value) => {
    try {
      const url = new URL(value);
      return (
        url.protocol === 'https:' &&
        value === url.origin &&
        /^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])$/.test(url.hostname)
      );
    } catch {
      return false;
    }
  }, 'Expected a canonical HTTPS origin without a path, credentials, query or fragment'),
  channel: z.enum(['stable', 'beta']),
  androidApkPath: z
    .string()
    .max(512)
    .regex(/^\/downloads\/mobile\/android\/(?:[\w-][\w.+-]*\/)*[\w-][\w.+-]*\.apk$/)
    .optional(),
  iosTestFlightUrl: testFlight.optional(),
  iosAppStoreUrl: appStore.optional(),
  mobilePlatforms: z
    .array(z.enum(['android', 'ios']))
    .max(2)
    .refine((values) => new Set(values).size === values.length)
    .default([])
});

export type DownloadPublisher = z.infer<typeof downloadPublisherSchema>;

export function desktopDownloadRoot(publisher: Pick<DownloadPublisher, 'origin'>): string {
  return publisher.origin + '/downloads/desktop/';
}

export function desktopCatalogUrl(publisher: DownloadPublisher): string {
  return desktopDownloadRoot(publisher) + 'channels/' + publisher.channel + '/downloads.json';
}

export const downloadPublisherPath = '/api/public/v1/download-publisher';

type MobilePlatform = DownloadPublisher['mobilePlatforms'][number];

export function mobileUpdateManifestUrl(
  publisher: Pick<DownloadPublisher, 'origin' | 'channel'>,
  platform: MobilePlatform
) {
  return `${publisher.origin}/downloads/mobile/channels/${publisher.channel}/${platform}.json`;
}

export function downloadConnectSources(publisher: DownloadPublisher) {
  return [
    desktopDownloadRoot(publisher),
    ...publisher.mobilePlatforms.map((platform) => mobileUpdateManifestUrl(publisher, platform))
  ];
}

export const mobileBuildSchema = z.union([
  z.number().int().positive(),
  z.string().regex(/^[1-9]\d{0,3}(?:\.\d{1,2}){1,2}$/)
]);

const mobileRelease = {
  schemaVersion: z.literal(1),
  channel: z.enum(['stable', 'beta']),
  build: mobileBuildSchema,
  notes: z.string().max(2000).optional()
};

export const macStoreConfigSchema = z.strictObject({
  origin: downloadPublisherSchema.shape.origin,
  channel: downloadPublisherSchema.shape.channel,
  build: z.number().int().positive().max(999999999)
});

export const macStoreManifestSchema = z
  .strictObject({
    ...mobileRelease,
    platform: z.literal('macos'),
    version: z.string().regex(/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){2}$/),
    build: macStoreConfigSchema.shape.build,
    url: z.string()
  })
  .refine(
    (entry) => (entry.channel === 'stable' ? appStore : testFlight).safeParse(entry.url).success
  );

export function macStoreManifestUrl(publisher: Pick<DownloadPublisher, 'origin' | 'channel'>) {
  return publisher.origin + '/downloads/desktop/channels/' + publisher.channel + '/macos.json';
}

const androidBuild = z.number().int().positive().max(2_100_000_000);

function androidReleasePath(version: string) {
  return `/downloads/mobile/android/v${version}/KeeCo-${version}-android-production.apk`;
}

export const mobileUpdateManifestSchema = z.discriminatedUnion('platform', [
  z
    .strictObject({
      ...mobileRelease,
      platform: z.literal('ios'),
      version: z
        .string()
        .max(64)
        .regex(/^\d+\.\d+\.\d+$/),
      url: z.string()
    })
    .refine(
      (entry) => (entry.channel === 'stable' ? appStore : testFlight).safeParse(entry.url).success
    ),
  z
    .strictObject({
      ...mobileRelease,
      platform: z.literal('android'),
      version: z
        .string()
        .max(64)
        .regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/),
      build: androidBuild,
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      bytes: z
        .number()
        .int()
        .positive()
        .max(512 * 1024 * 1024),
      path: downloadPublisherSchema.shape.androidApkPath.unwrap()
    })
    .refine(
      (entry) =>
        (entry.channel === 'beta' || !entry.version.split('+')[0]!.includes('-')) &&
        entry.path === androidReleasePath(entry.version)
    )
]);

export function linuxCatalogUrl(publisher: DownloadPublisher) {
  return desktopDownloadRoot(publisher) + 'channels/' + publisher.channel + '/linux.json';
}

const linuxInstaller = z.object({
  platform: z.literal('linux'),
  arch: z.enum(['x64', 'arm64']),
  format: z.enum(['AppImage', 'deb']),
  version: z
    .string()
    .max(64)
    .regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/),
  url: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().positive(),
  notes: z.string().max(2000).optional(),
  acceptance: z.string().max(500)
});

export function parseLinuxDownloads(value: unknown, publisher: DownloadPublisher) {
  const { downloads } = z
    .object({
      schemaVersion: z.literal(1),
      downloads: z.array(linuxInstaller).max(4)
    })
    .parse(value);
  const targets = new Set<string>();
  for (const item of downloads) {
    const key = item.arch + '.' + item.format;
    const name = 'KeeCo-' + item.version + '-linux-' + key;
    if (
      targets.has(key) ||
      (publisher.channel === 'stable' && item.version.split('+')[0]!.includes('-')) ||
      item.url !==
        desktopDownloadRoot(publisher) + 'v' + item.version + '/' + encodeURIComponent(name)
    )
      throw new Error('invalid_download_catalog');
    targets.add(key);
  }
  return downloads;
}

type HistoryPublisher = Pick<DownloadPublisher, 'origin' | 'channel'>;

export function historyUrl(publisher: HistoryPublisher) {
  return desktopDownloadRoot(publisher) + 'channels/' + publisher.channel + '/history.json';
}

export const releaseHistoryMaxBytes = 128 * 1024;
export const releaseHistoryMaxRecords = 50;

const historyDownload = z.strictObject({
  platform: z.enum(['darwin', 'win32', 'linux', 'android', 'ios', 'macos']),
  arch: linuxInstaller.shape.arch.optional(),
  format: z.enum(['dmg', 'pkg', 'exe', 'AppImage', 'deb', 'apk', 'store']),
  url: z.string().max(2048)
});
const historyRecord = z.strictObject({
  publishedAt: z.iso.datetime(),
  version: linuxInstaller.shape.version,
  build: mobileBuildSchema.optional(),
  notes: mobileRelease.notes,
  downloads: z.array(historyDownload).min(1).max(10)
});
const historySchema = z.strictObject({
  schemaVersion: z.literal(1),
  channel: downloadPublisherSchema.shape.channel,
  records: z.array(historyRecord).max(releaseHistoryMaxRecords)
});
export type ReleaseHistoryDownload = z.infer<typeof historyDownload>;
export type ReleaseHistoryRecord = z.infer<typeof historyRecord>;

export function releaseHistoryTargetKey(
  { version, build }: Pick<ReleaseHistoryRecord, 'version' | 'build'>,
  { platform, arch, format }: ReleaseHistoryDownload
) {
  return [version, build, platform, arch, format].join(':');
}

function validHistoryDownload(
  { origin, channel }: HistoryPublisher,
  { version, build }: ReleaseHistoryRecord,
  { url, platform, arch, format }: ReleaseHistoryDownload
) {
  if (platform === 'ios' || platform === 'macos') {
    const schema = platform === 'ios' ? mobileUpdateManifestSchema : macStoreManifestSchema;
    return (
      !arch &&
      format === 'store' &&
      schema.safeParse({ schemaVersion: 1, channel, platform, version, build, url }).success
    );
  }
  const prerelease = version.split('+')[0]!.includes('-');
  if (platform === 'android')
    return (
      !arch &&
      format === 'apk' &&
      (channel === 'beta' || !prerelease) &&
      androidBuild.safeParse(build).success &&
      url === origin + androidReleasePath(version)
    );
  if (
    !arch ||
    build !== undefined ||
    prerelease !== (channel === 'beta') ||
    (platform === 'darwin' && format !== 'dmg' && format !== 'pkg') ||
    (platform === 'win32' && format !== 'exe') ||
    (platform === 'linux' && !linuxInstaller.shape.format.safeParse(format).success)
  )
    return false;
  const system = { darwin: 'mac', win32: 'win', linux: 'linux' }[platform];
  const name = `KeeCo-${version}-${system}-${arch}.${format}`;
  return url === desktopDownloadRoot({ origin }) + 'v' + version + '/' + encodeURIComponent(name);
}

export function parseReleaseHistory(value: unknown, publisher: HistoryPublisher) {
  const { origin, channel } = publisher;
  downloadPublisherSchema.parse({ origin, channel });
  const history = historySchema.parse(value);
  if (
    history.channel !== channel ||
    new TextEncoder().encode(JSON.stringify(history)).length > releaseHistoryMaxBytes
  )
    throw new Error('invalid_release_history');
  const seen = new Set<string>();
  let latest = Infinity;
  for (const record of history.records) {
    const time = Date.parse(record.publishedAt);
    if (time > latest) throw new Error('invalid_release_history_order');
    latest = time;
    for (const target of record.downloads) {
      const key = releaseHistoryTargetKey(record, target);
      if (seen.has(key) || !validHistoryDownload(publisher, record, target))
        throw new Error('invalid_release_download');
      seen.add(key);
    }
  }
  return history.records;
}

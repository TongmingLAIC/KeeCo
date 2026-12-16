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

export function desktopDownloadRoot(publisher: DownloadPublisher): string {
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
      build: z.number().int().positive().max(2_100_000_000),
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
        entry.path ===
          `/downloads/mobile/android/v${entry.version}/KeeCo-${entry.version}-android-production.apk`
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

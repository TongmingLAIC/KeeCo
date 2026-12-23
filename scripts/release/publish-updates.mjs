#!/usr/bin/env node
import { Buffer } from 'node:buffer';
import { createPublicKey, verify } from 'node:crypto';
import { copyFile, lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import semver from 'semver';
import { z } from 'zod';
import { isDesktopVersion } from '../../apps/desktop/src/version.ts';
import {
  desktopDownloadRoot,
  downloadPublisherSchema,
  macStoreManifestSchema,
  macStoreManifestUrl,
  mobileBuildSchema,
  mobileUpdateManifestSchema,
  parseReleaseHistory,
  releaseHistoryMaxBytes,
  releaseHistoryMaxRecords,
  releaseHistoryTargetKey
} from '../../packages/contracts/src/download-publisher.ts';
import { inspectAndroidApk, stageAndroidApk, verifyAndroidRelease } from './android-channel.mjs';
import { publishChannel } from './channel-storage.mjs';
import { buildDesktopChannel, desktopInstallerName, digestAsset } from './desktop-channel.mjs';

const notes = z.string().max(2000).optional();
const target = {
  platform: z.enum(['darwin', 'win32', 'linux']),
  arch: z.enum(['arm64', 'x64']),
  format: z.enum(['AppImage', 'deb']).optional(),
  acceptance: z.string().trim().min(1).max(500)
};
const desktopVersion = z.string().max(64).refine(isDesktopVersion);
export const updatePlanSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    origin: downloadPublisherSchema.shape.origin,
    channel: downloadPublisherSchema.shape.channel,
    notes,
    desktop: z
      .strictObject({
        version: desktopVersion,
        notes,
        targets: z
          .array(
            z.strictObject({
              ...target,
              directory: z.string().min(1),
              pkg: z.boolean().optional(),
              updateAccepted: z.boolean().optional()
            })
          )
          .min(1)
          .max(8)
      })
      .optional(),
    android: z.strictObject({ apk: z.string().min(1), notes }).optional(),
    macos: z
      .strictObject({
        version: macStoreManifestSchema.shape.version,
        build: macStoreManifestSchema.shape.build,
        url: z.string(),
        notes
      })
      .optional(),
    ios: z
      .strictObject({
        version: z.string(),
        build: mobileBuildSchema,
        url: z.string(),
        notes
      })
      .optional()
  })
  .refine(
    (plan) => !!(plan.desktop || plan.android || plan.ios || plan.macos),
    'Missing release targets'
  );

export async function readUpdatePlan(path) {
  const raw = JSON.parse(await readFile(path, 'utf8'));
  const fromBuild = z.strictObject({ buildInfo: z.string().min(1), url: z.string(), notes });
  if (raw?.macos?.buildInfo !== undefined) {
    const { buildInfo, ...fields } = fromBuild.parse(raw.macos);
    const info = z
      .object({
        platform: z.literal('darwin'),
        distribution: z.literal('mas'),
        version: macStoreManifestSchema.shape.version,
        buildNumber: z.string().regex(/^[1-9]\d{0,8}$/),
        updateChannel: z.literal(macStoreManifestUrl(raw))
      })
      .parse(JSON.parse(await readFile(buildInfo, 'utf8')));
    raw.macos = { ...fields, version: info.version, build: Number(info.buildNumber) };
  }
  if (raw?.ios?.buildInfo !== undefined) {
    const { buildInfo, ...fields } = fromBuild.parse(raw.ios);
    const info = z
      .strictObject({
        platform: z.literal('ios'),
        version: z.string(),
        build: z.string().regex(/^[1-9]\d{0,3}(?:\.\d{1,2}){0,2}$/),
        origin: z.literal(raw.origin),
        channel: z.literal(raw.channel).optional()
      })
      .parse(JSON.parse(await readFile(buildInfo, 'utf8')));
    raw.ios = {
      ...fields,
      version: info.version,
      build: info.build.includes('.') ? info.build : Number(info.build)
    };
  }
  return updatePlanSchema.parse(raw);
}

const catalog = z.strictObject({
  schemaVersion: z.literal(1),
  downloads: z
    .array(
      z.strictObject({
        ...target,
        version: desktopVersion,
        notes,
        url: z.string(),
        bytes: z.number().int().positive(),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        pkg: z
          .strictObject({
            url: z.string(),
            bytes: z.number().int().positive(),
            sha256: z.string().regex(/^[a-f0-9]{64}$/)
          })
          .optional()
      })
    )
    .max(4)
});

function mergeDesktop(previous, incoming, linux, plan) {
  const current = new Map();
  const key = (item) => [item.platform, item.arch, item.format].join('-');
  for (const item of catalog.parse(previous ?? { schemaVersion: 1, downloads: [] }).downloads) {
    const name = desktopInstallerName(item.version, item);
    if (
      (item.platform === 'linux') !== linux ||
      (item.pkg &&
        (item.platform !== 'darwin' || item.pkg.url !== item.url.replace(/\.dmg$/, '.pkg'))) ||
      current.has(key(item)) ||
      (plan.channel === 'stable' && semver.prerelease(item.version)) ||
      item.url !== desktopDownloadRoot(plan) + 'v' + item.version + '/' + encodeURIComponent(name)
    )
      throw new Error('Invalid existing download catalog');
    current.set(key(item), item);
  }
  for (const item of incoming) {
    const old = current.get(key(item));
    if (
      old &&
      !semver.gt(item.version, old.version) &&
      (item.version !== old.version || item.sha256 !== old.sha256 || item.bytes !== old.bytes)
    )
      throw new Error('Desktop rollback or immutable installer conflict');
    current.set(key(item), item);
  }
  return catalog.parse({ schemaVersion: 1, downloads: [...current.values()] });
}

function checkSignedRelease(old, privateKey, item, channel) {
  if (!old) return;
  if (!privateKey) throw new Error('A signed channel requires its private key');
  const bytes = Buffer.from(old.payload, 'base64');
  if (!verify(null, bytes, createPublicKey(privateKey), Buffer.from(old.signature, 'base64')))
    throw new Error('Invalid existing update feed signature');
  const prior = JSON.parse(bytes.toString('utf8'));
  if (
    prior.schemaVersion !== 1 ||
    prior.channel !== channel ||
    prior.platform !== item.platform ||
    prior.arch !== item.arch ||
    !isDesktopVersion(prior.updateInfo?.version) ||
    (item.version !== prior.updateInfo.version &&
      !semver.gt(item.version, prior.updateInfo.version))
  )
    throw new Error('Invalid signed feed or update rollback');
}

async function checkDesktopBuild(plan, item, privateKey) {
  const directory = resolve(item.directory);
  if (basename(directory) !== 'release') return;
  const work = resolve(directory, '..');
  const record = await readFile(join(work, 'build-info.json'), 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (record === null) return;
  const info = JSON.parse(record);
  const signed = privateKey && item.platform !== 'linux';
  const name = signed
    ? item.platform + '-' + item.arch
    : item.platform === 'linux'
      ? 'linux'
      : 'downloads';
  const url = desktopDownloadRoot(plan) + 'channels/' + plan.channel + '/' + name + '.json';
  if (
    info.version !== plan.desktop.version ||
    info.platform !== item.platform ||
    info.arch !== item.arch ||
    info.distribution !== 'direct' ||
    info.updateChannel !== url
  )
    throw new Error('Desktop build does not match the configured update channel');
  if (signed) {
    const config = JSON.parse(await readFile(join(work, 'desktop-update.json'), 'utf8'));
    if (
      config.feedUrl !== url ||
      !createPublicKey(privateKey).equals(createPublicKey(config.publicKey))
    )
      throw new Error('Release signing key or feed differs from the packaged configuration');
  }
}

async function desktopRelease(plan, privateKey, read, updates, assets) {
  for (const item of plan.desktop.targets) await checkDesktopBuild(plan, item, privateKey);
  const release = await buildDesktopChannel(
    {
      schemaVersion: 1,
      downloadRoot: desktopDownloadRoot(plan),
      channel: plan.channel,
      ...plan.desktop,
      notes: plan.desktop.notes ?? plan.notes
    },
    privateKey
  );
  for (const [name, items] of [
    ['downloads.json', release.downloads],
    ['linux.json', release.linux]
  ]) {
    if (items.length)
      updates.set(name, mergeDesktop(read(name), items, name === 'linux.json', plan));
  }
  for (const item of release.downloads)
    checkSignedRelease(read(`${item.platform}-${item.arch}.json`), privateKey, item, plan.channel);
  for (const { name, data } of release.feeds) updates.set(name, data);
  for (const asset of release.assets)
    assets.push({ ...asset, directories: ['desktop', 'v' + plan.desktop.version] });
  return [...release.downloads, ...release.linux];
}

function releaseHistory(plan, previous, desktop, updates) {
  const now = new Date().toISOString();
  const targets = new Map();
  function add({ version, build, notes, publishedAt }, download) {
    const key = releaseHistoryTargetKey({ version, build }, download);
    targets.set(key, {
      publishedAt: targets.get(key)?.publishedAt ?? publishedAt ?? now,
      version,
      ...(build && { build }),
      ...(notes && { notes }),
      download
    });
  }
  if (previous) {
    for (const record of parseReleaseHistory(previous, plan))
      for (const download of record.downloads) add(record, download);
  }
  for (const item of desktop) {
    const { platform, arch, url, pkg } = item;
    const format = item.format ?? (platform === 'darwin' ? 'dmg' : 'exe');
    add(item, { platform, arch, format, url });
    if (pkg) add(item, { platform, arch, format: 'pkg', url: pkg.url });
  }
  for (const platform of ['android', 'ios', 'macos']) {
    const item = updates.get(platform + '.json');
    if (!item) continue;
    if (platform === 'android')
      add(item, { platform, format: 'apk', url: plan.origin + item.path });
    else add(item, { platform, format: 'store', url: item.url });
  }
  const groups = new Map();
  for (const { download, ...record } of targets.values()) {
    const key = JSON.stringify(record);
    if (!groups.has(key)) groups.set(key, { ...record, downloads: [] });
    groups.get(key).downloads.push(download);
  }
  const records = [...groups.values()]
    .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
    .slice(0, releaseHistoryMaxRecords);
  const history = { schemaVersion: 1, channel: plan.channel, records };
  while (Buffer.byteLength(JSON.stringify(history)) + 1 > releaseHistoryMaxBytes) records.pop();
  parseReleaseHistory(history, plan);
  return history;
}

function compareBuild(a, b) {
  const left = String(a).split('.').map(Number);
  const right = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

function platformManifest(plan, platform, fields, read, updates) {
  const name = platform + '.json';
  const summary = plan[platform].notes ?? plan.notes;
  const schema = platform === 'macos' ? macStoreManifestSchema : mobileUpdateManifestSchema;
  const next = schema.parse({
    schemaVersion: 1,
    platform,
    channel: plan.channel,
    ...fields,
    ...(summary && { notes: summary })
  });
  if (!semver.valid(next.version)) throw new Error('Invalid release version for ' + platform);
  const previous = read(name);
  if (previous) {
    const old = schema.parse(previous);
    if (
      old.platform !== platform ||
      old.channel !== next.channel ||
      semver.lt(next.version, old.version) ||
      ((platform === 'android' || semver.eq(next.version, old.version)) &&
        (compareBuild(next.build, old.build) < 0 ||
          (compareBuild(next.build, old.build) === 0 &&
            (next.version !== old.version || next.sha256 !== old.sha256))))
    )
      throw new Error('Version rollback or conflicting build for ' + platform);
  }
  updates.set(name, next);
  return next;
}

async function androidRelease(plan, work, read, updates, assets) {
  const source = plan.android.apk;
  const info = await lstat(source);
  if (!info.isFile() || info.size > 512 * 1024 * 1024) throw new Error('Invalid Android APK');
  const apk = join(work, 'candidate.apk');
  await copyFile(source, apk);
  const release = await inspectAndroidApk(apk);
  const output = join(work, 'android');
  await stageAndroidApk(apk, release, output);
  const directories = ['mobile', 'android', 'v' + release.version];
  const bytes = (await lstat(apk)).size;
  const manifest = platformManifest(
    plan,
    'android',
    {
      version: release.version,
      build: release.versionCode,
      bytes,
      sha256: release.sha256,
      path: release.path
    },
    read,
    updates
  );
  const checksum = join(output, 'SHA256SUMS.txt');
  assets.push(
    {
      source: join(output, release.filename),
      directories,
      name: release.filename,
      bytes,
      sha256: release.sha256
    },
    { source: checksum, directories, name: 'SHA256SUMS.txt', ...(await digestAsset(checksum)) }
  );
  if (plan.channel === 'stable')
    return () => verifyAndroidRelease(release, plan.origin, work, manifest);
}

async function checkPublicAssets(origin, assets) {
  for (const { directories, name, bytes } of assets) {
    const url = [origin, 'downloads', ...directories, encodeURIComponent(name)].join('/');
    const response = await globalThis.fetch(url, {
      headers: { Range: 'bytes=0-0', 'Accept-Encoding': 'identity' },
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: globalThis.AbortSignal.timeout(30_000)
    });
    if (response.status !== 206 || response.headers.get('content-range') !== 'bytes 0-0/' + bytes) {
      await response.body?.cancel();
      throw new Error('Public download does not match staged length or support Range: ' + name);
    }
    let length = 0;
    for await (const chunk of response.body ?? []) {
      length += chunk.length;
      if (length > 1) break;
    }
    if (length !== 1) throw new Error('Invalid Range response body: ' + name);
  }
}

async function checkPublicMetadata(plan, updates) {
  for (const [name, expected] of updates) {
    const group = name === 'android.json' || name === 'ios.json' ? 'mobile' : 'desktop';
    const url = `${plan.origin}/downloads/${group}/channels/${plan.channel}/${name}`;
    const response = await globalThis.fetch(url, {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: globalThis.AbortSignal.timeout(30_000)
    });
    if (response.status !== 200 || !isDeepStrictEqual(await response.json(), expected))
      throw new Error('Public release metadata differs from staged release: ' + name);
  }
}

export async function publishUpdates({
  downloads,
  plan: input,
  privateKey = null,
  validateAssets,
  verifyOrigin = false
}) {
  const plan = updatePlanSchema.parse(input);
  if (privateKey && !plan.desktop?.targets.some((item) => item.platform !== 'linux'))
    throw new Error('The signing key applies only to macOS and Windows targets');
  const work = await mkdtemp(join(tmpdir(), 'keeco-release-'));
  try {
    return await publishChannel(resolve(downloads), plan.channel, async (read) => {
      const updates = new Map();
      const assets = [];
      for (const platform of ['ios', 'macos']) {
        if (!plan[platform]) continue;
        const { version, build, url } = plan[platform];
        platformManifest(plan, platform, { version, build, url }, read, updates);
      }
      const desktop = plan.desktop
        ? await desktopRelease(plan, privateKey, read, updates, assets)
        : [];
      const verifyAndroid =
        plan.android && (await androidRelease(plan, work, read, updates, assets));
      updates.set('history.json', releaseHistory(plan, read('history.json'), desktop, updates));
      await validateAssets?.(assets);
      return {
        updates,
        assets,
        verifyAssets: verifyOrigin ? () => checkPublicAssets(plan.origin, assets) : undefined,
        verify: async () => {
          if (verifyOrigin) await checkPublicMetadata(plan, updates);
          await verifyAndroid?.();
        }
      };
    });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: {
        downloads: { type: 'string' },
        plan: { type: 'string' },
        'verify-origin': { type: 'boolean' },
        'private-key': { type: 'string' }
      }
    });
    if (!values.downloads || !values.plan)
      throw new Error(
        'Usage: npm run release:updates -- --downloads DIRECTORY --plan FILE [--private-key PEM] [--verify-origin]'
      );
    const plan = await readUpdatePlan(values.plan);
    const privateKey = values['private-key'] ? await readFile(values['private-key']) : null;
    console.log(
      JSON.stringify(
        await publishUpdates({
          downloads: values.downloads,
          plan,
          privateKey,
          verifyOrigin: values['verify-origin']
        })
      )
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

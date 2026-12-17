#!/usr/bin/env node
// Prepare public metadata locally. This command never uploads or changes a live channel.
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import semver from 'semver';
import { isDesktopVersion } from '../../apps/desktop/src/version.ts';

export async function digestAsset(path, signed = false) {
  if (!(await lstat(path)).isFile()) throw new Error('Expected a regular release file');
  const hash = createHash('sha256');
  const signatureHash = signed ? createHash('sha512') : null;
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    signatureHash?.update(chunk);
    bytes += chunk.length;
  }
  if (!bytes) throw new Error('Empty release file');
  return { bytes, sha256: hash.digest('hex'), sha512: signatureHash?.digest('base64') };
}

export function desktopInstallerName(version, { platform, arch, format }) {
  if (platform === 'linux' && ['AppImage', 'deb'].includes(format))
    return `KeeCo-${version}-linux-${arch}.${format}`;
  if (format === undefined && ['darwin', 'win32'].includes(platform))
    return `KeeCo-${version}-${platform === 'darwin' ? 'mac' : 'win'}-${arch}.${platform === 'darwin' ? 'dmg' : 'exe'}`;
  throw new Error('Invalid installer format');
}

/** Plan paths are local build outputs. Acceptance text must describe actual results. */
export async function buildDesktopChannel(plan, privateKey = null) {
  if (plan.candidateName !== undefined && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(plan.candidateName))
    throw new Error('Invalid isolated candidate channel');
  if (
    plan.schemaVersion !== 1 ||
    !['stable', 'beta'].includes(plan.channel) ||
    !isDesktopVersion(plan.version) ||
    (plan.channel === 'stable') !== (semver.prerelease(plan.version) === null) ||
    !Array.isArray(plan.targets) ||
    !plan.targets.length ||
    plan.targets.length > 8 ||
    (plan.notes !== undefined && (typeof plan.notes !== 'string' || plan.notes.length > 2000))
  )
    throw new Error('Invalid channel plan');
  const root = new URL(plan.downloadRoot);
  if (
    root.protocol !== 'https:' ||
    root.username ||
    root.password ||
    root.search ||
    root.hash ||
    root.pathname !== '/downloads/desktop/'
  )
    throw new Error('Invalid public download root');
  const key = privateKey ? createPrivateKey(privateKey) : null;
  if (key && key.asymmetricKeyType !== 'ed25519') throw new Error('Expected Ed25519 release key');
  const seen = new Set();
  const downloads = [];
  const linux = [];
  const feeds = [];
  const assets = [];
  for (const target of plan.targets) {
    const targetKey = [target.platform, target.arch, target.format].filter(Boolean).join('-');
    if (
      !['darwin', 'win32', 'linux'].includes(target.platform) ||
      !['arm64', 'x64'].includes(target.arch) ||
      (target.pkg !== undefined &&
        (target.platform !== 'darwin' || typeof target.pkg !== 'boolean')) ||
      seen.has(targetKey) ||
      typeof target.acceptance !== 'string' ||
      !target.acceptance.trim() ||
      target.acceptance.length > 500
    )
      throw new Error('Invalid target or missing actual acceptance status');
    seen.add(targetKey);
    const names = await readdir(target.directory);
    const installer = desktopInstallerName(plan.version, target);
    const signed = key && target.platform !== 'linux';
    const installerSource =
      target.platform === 'win32' && !signed && !names.includes(installer)
        ? installer.replace(/\.exe$/, '-unsigned.exe')
        : installer;
    if (!names.includes(installerSource)) throw new Error(`Missing installer: ${installer}`);
    const publicFiles = new Map();
    async function asset(name) {
      if (publicFiles.has(name)) return publicFiles.get(name);
      const source = join(target.directory, name === installer ? installerSource : name);
      const actual = await digestAsset(source, signed && !name.endsWith('.blockmap'));
      publicFiles.set(name, actual);
      assets.push({ source, name, bytes: actual.bytes, sha256: actual.sha256 });
      return actual;
    }
    const installerHash = await asset(installer);
    const urlFor = (name) => new URL(`v${plan.version}/${encodeURIComponent(name)}`, root).href;
    let pkg;
    if (target.pkg) {
      const name = installer.replace(/\.dmg$/, '.pkg');
      const { bytes, sha256 } = await asset(name);
      pkg = { url: urlFor(name), bytes, sha256 };
    }
    (target.platform === 'linux' ? linux : downloads).push({
      platform: target.platform,
      arch: target.arch,
      ...(target.format && { format: target.format }),
      version: plan.version,
      url: urlFor(installer),
      bytes: installerHash.bytes,
      sha256: installerHash.sha256,
      ...(pkg && { pkg }),
      ...(plan.notes && { notes: plan.notes }),
      acceptance: target.acceptance
    });
    if (signed) {
      if (!plan.candidateName && target.updateAccepted !== true)
        throw new Error(`Update installation acceptance is required: ${targetKey}`);
      const metadataName = `${plan.channel === 'stable' ? 'latest' : 'beta'}${target.platform === 'darwin' ? '-mac' : ''}.yml`;
      const info = yaml.load(await readFile(join(target.directory, metadataName), 'utf8'));
      if (
        info.version !== plan.version ||
        !Array.isArray(info.files) ||
        !info.files.length ||
        info.packages
      )
        throw new Error('Unexpected builder update metadata');
      const required =
        target.platform === 'darwin' ? installer.replace(/\.dmg$/, '.zip') : installer;
      if (!info.files.some((file) => decodeURIComponent(file.url) === required))
        throw new Error('Missing update payload');
      const verifiedFiles = [];
      for (const file of info.files) {
        const name = decodeURIComponent(file.url);
        if (
          ![installer, required].includes(name) ||
          verifiedFiles.some((f) => f.url === urlFor(name))
        )
          throw new Error('Unexpected update artifact path');
        const actual = await asset(name);
        if (actual.sha512 !== file.sha512 || actual.bytes !== file.size)
          throw new Error(`Update artifact hash mismatch: ${name}`);
        if (name === required && !names.includes(`${name}.blockmap`))
          throw new Error(`Missing blockmap: ${name}`);
        if (names.includes(`${name}.blockmap`)) await asset(`${name}.blockmap`);
        verifiedFiles.push({ url: urlFor(name), sha512: file.sha512, size: file.size });
      }
      const payload = Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          channel: plan.channel,
          platform: target.platform,
          arch: target.arch,
          updateInfo: {
            version: plan.version,
            ...(info.releaseDate && { releaseDate: new Date(info.releaseDate).toISOString() }),
            ...(plan.notes && { releaseNotes: plan.notes }),
            files: verifiedFiles
          }
        })
      );
      feeds.push({
        name: `${targetKey}.json`,
        data: {
          payload: payload.toString('base64'),
          signature: sign(null, payload, key).toString('base64')
        }
      });
    }
  }
  return { downloads, linux, feeds, assets };
}

export async function prepareDesktopChannel({ plan, output, privateKey = null }) {
  const { downloads, linux, feeds, assets } = await buildDesktopChannel(plan, privateKey);
  // All validation precedes writes; the output directory must be new.
  await mkdir(output, { recursive: false });
  const write = (name, data) =>
    writeFile(join(output, name), `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx' });
  if (downloads.length) await write('downloads.json', { schemaVersion: 1, downloads });
  if (linux.length) await write('linux.json', { schemaVersion: 1, downloads: linux });
  for (const feed of feeds) await write(feed.name, feed.data);
  await write('publication-plan.json', {
    schemaVersion: 1,
    version: plan.version,
    channel: plan.channel,
    assetDirectory: `desktop/v${plan.version}/`,
    metadataDirectory: plan.candidateName
      ? `desktop/channels/acceptance/${plan.candidateName}/`
      : `desktop/channels/${plan.channel}/`,
    candidateOnly: Boolean(plan.candidateName),
    assets,
    note: 'Upload and verify immutable assets first. Atomically replace metadata only after HTTPS/hash/Range and installed-update acceptance. publication-plan.json contains local paths and must not be published.'
  });
  return { downloads: downloads.length + linux.length, signedFeeds: feeds.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = (name) => {
    const index = args.indexOf(`--${name}`);
    if (index < 0) return null;
    const next = args[index + 1];
    if (!next || next.startsWith('--')) throw new Error(`Missing value for --${name}`);
    return next;
  };
  if (!option('plan') || !option('output'))
    throw new Error(
      'Usage: desktop-channel.mjs --plan plan.json --output NEW_DIRECTORY [--private-key PRIVATE_FILE]'
    );
  const plan = JSON.parse(await readFile(option('plan'), 'utf8'));
  const privateKey = option('private-key') ? await readFile(option('private-key'), 'utf8') : null;
  console.log(
    JSON.stringify(
      await prepareDesktopChannel({ plan, output: resolve(option('output')), privateKey })
    )
  );
}

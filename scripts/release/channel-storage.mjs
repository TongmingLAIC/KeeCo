import { Buffer } from 'node:buffer';
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  unlink,
  writeFile
} from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { releaseHistoryMaxBytes } from '../../packages/contracts/src/download-publisher.ts';
import { digestAsset } from './desktop-channel.mjs';

function metadataLimit(name) {
  return name === 'history.json' ? releaseHistoryMaxBytes : 32 * 1024;
}

async function entry(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function directory(root, ...segments) {
  let path = root;
  for (const segment of segments) {
    if (!/^[\w.+-]+$/.test(segment) || ['.', '..'].includes(segment))
      throw new Error('Invalid release directory');
    path = join(path, segment);
    const existing = await entry(path);
    if (!existing) {
      await mkdir(path);
      await chmod(path, 0o755);
    } else if (!existing.isDirectory())
      throw new Error('Unexpected link or file in downloads path');
  }
  return path;
}

// Only link a verified, complete copy into a public version path. link() never replaces a file.
async function publishAsset(root, work, { directories, name, source, bytes, sha256 }) {
  if (!/^[a-zA-Z0-9][\w.+-]*$/.test(name)) throw new Error('Invalid release filename');
  const destination = join(await directory(root, ...directories), name);
  const existing = await entry(destination);
  const candidate = existing ? destination : join(work, 'asset');
  if (!existing) await copyFile(source, candidate);
  const digest = await digestAsset(candidate);
  if (digest.sha256 !== sha256 || digest.bytes !== bytes)
    throw new Error(`Changed or conflicting immutable asset: ${name}`);
  if (!existing) {
    await chmod(candidate, 0o644);
    await link(candidate, destination);
    await unlink(candidate);
  }
}

async function atomicLink(work, target, path) {
  const temporary = join(work, 'pointer');
  await symlink(target, temporary);
  await rename(temporary, path);
}

async function snapshot(state, contents) {
  const path = await mkdtemp(join(state, 'snapshot-'));
  for (const [name, text] of contents) {
    await writeFile(join(path, name), text, { flag: 'wx' });
    await chmod(join(path, name), 0o644);
  }
  await chmod(path, 0o755);
  return basename(path);
}

// All public metadata in a channel follows a single pointer, including signed and mobile feeds.
async function openChannel(root, channel, work) {
  const state = await directory(root, '.keeco-updates');
  const pointer = join(state, channel);
  let previous = (await entry(pointer)) && (await readlink(pointer));
  if (
    previous &&
    (!/^snapshot-[A-Za-z0-9]{6}$/.test(previous) ||
      !(await lstat(join(state, previous))).isDirectory())
  )
    throw new Error('Invalid channel pointer');
  const desktop = await directory(root, 'desktop', 'channels', channel);
  const mobile = await directory(root, 'mobile', 'channels', channel);
  const paths = new Map();
  const contents = new Map();
  const unmanaged = new Set();
  for (const name of [
    'history.json',
    'downloads.json',
    'linux.json',
    'macos.json',
    'darwin-arm64.json',
    'darwin-x64.json',
    'win32-arm64.json',
    'win32-x64.json',
    'android.json',
    'ios.json'
  ]) {
    const parent = name === 'android.json' || name === 'ios.json' ? mobile : desktop;
    const path = join(parent, name);
    const target = relative(parent, join(pointer, name));
    paths.set(name, { path, target });
    let info = await entry(path);
    if (!info) continue;
    if (info.isSymbolicLink()) {
      if (!previous || (await readlink(path)) !== target)
        throw new Error(`Unexpected metadata symlink: ${name}`);
      info = await entry(join(state, previous, name));
      if (!info) continue;
    } else {
      unmanaged.add(name);
    }
    if (!info.isFile() || info.size > metadataLimit(name))
      throw new Error(`Invalid metadata: ${name}`);
    const text = await readFile(path, 'utf8');
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data))
      throw new Error(`Invalid metadata: ${name}`);
    contents.set(name, text);
  }
  return {
    read: (name) => (contents.has(name) ? JSON.parse(contents.get(name)) : null),
    async commit({ updates, assets, verifyAssets, verify }) {
      const next = new Map(contents);
      for (const [name, data] of updates) {
        const text = JSON.stringify(data) + '\n';
        if (!paths.has(name) || Buffer.byteLength(text) > metadataLimit(name))
          throw new Error(`Invalid metadata: ${name}`);
        next.set(name, text);
      }
      for (const asset of assets) await publishAsset(root, work, asset);
      await verifyAssets?.();
      const staged = await snapshot(state, next);
      // Adopt legacy regular files without changing any visible contents during migration.
      if (!previous || unmanaged.size) {
        previous = await snapshot(state, contents);
        await atomicLink(work, previous, pointer);
      }
      for (const name of new Set([...unmanaged, ...updates.keys()])) {
        const { target, path } = paths.get(name);
        if (unmanaged.has(name) || !(await entry(path))) await atomicLink(work, target, path);
      }
      await atomicLink(work, staged, pointer);
      try {
        await verify?.();
      } catch (error) {
        await atomicLink(work, previous, pointer);
        for (const name of updates.keys())
          if (!contents.has(name)) await unlink(paths.get(name).path);
        throw error;
      }
    }
  };
}

export async function publishChannel(root, channel, prepare) {
  if (!(await lstat(root)).isDirectory() || !['stable', 'beta'].includes(channel))
    throw new Error('Expected a mounted downloads directory and a valid channel');
  const lock = join(root, '.keeco-publish-lock');
  await mkdir(lock, { mode: 0o700 });
  try {
    const storage = await openChannel(root, channel, lock);
    const release = await prepare(storage.read);
    await storage.commit(release);
    return { channel, updated: [...release.updates.keys()] };
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

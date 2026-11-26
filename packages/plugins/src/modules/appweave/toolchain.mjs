import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, lstat, rename, rm, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extract } from 'tar';
const run = promisify(execFile);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
/** The package manager is named by version, so a checkout never depends on the host default. */
export const PNPM_SPEC = 'pnpm@12.18.0';
const pending = new Map();
export async function sealUpstream(root, commit) {
  const files = {};
  async function visit(directory, prefix = '') {
    for (const name of (await readdir(directory)).sort()) {
      if (['node_modules', '.git', 'keeco-source-seal.json'].includes(name)) continue;
      const path = join(directory, name),
        key = prefix + name;
      if (key === 'tracer-webapp/apps/server/web') continue;
      const info = await lstat(path);
      if (info.isSymbolicLink()) throw Error('appweave_source_symlink');
      if (info.isDirectory()) await visit(path, key + '/');
      else if (info.isFile()) files[key] = hash(await readFile(path));
    }
  }
  await visit(root);
  const bytes = JSON.stringify({ schemaVersion: 1, commit, files }, null, 2);
  await writeFile(join(root, 'keeco-source-seal.json'), bytes, { mode: 0o600 });
  return hash(bytes);
}

/** The shipped archive is the pinned production build: regular files only, bound to the sealed lock.
 *  Only the lock of the sealed Bundle says what is trusted; a caller supplies the archive's path. */
export async function unpackArchive(archive, lock, staging) {
  if (!lock.archive || !/^[a-f0-9]{64}$/.test(lock.archive.sha256))
    throw Error('appweave_archive_unpinned');
  if (hash(await readFile(archive)) !== lock.archive.sha256)
    throw Error('appweave_archive_changed');
  await mkdir(staging, { recursive: true, mode: 0o700 });
  let rejected;
  await extract({
    file: archive,
    cwd: staging,
    preservePaths: false,
    strict: true,
    noMtime: true,
    filter: (_path, entry) => {
      // Links and devices never enter the workspace, whatever an archive claims to be.
      if (entry.type === 'File' || entry.type === 'Directory') return true;
      rejected = entry.type;
      return false;
    }
  });
  if (rejected) throw Error('appweave_archive_entry_invalid');
  const receipt = JSON.parse(await readFile(join(staging, 'keeco-installation.json'), 'utf8'));
  const seal = await readFile(join(staging, 'keeco-source-seal.json'));
  // The seal is verified file by file again whenever the engine loads; this binds the tree to the
  // receipt that the archive hash above authenticated.
  if (
    !/^[a-f0-9]{64}$/.test(receipt.upstreamSeal ?? '') ||
    hash(seal) !== receipt.upstreamSeal ||
    JSON.parse(seal).commit !== lock.commit
  )
    throw Error('appweave_archive_untrusted');
  return receipt.upstreamSeal;
}

/** Development hosts without the vendored archive acquire the same commit from its public source. */
async function acquire(lock, staging, configuration, signal) {
  const exec = (file, args, cwd) => {
    const environment = {
      PATH: configuration.path ?? process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      GIT_TERMINAL_PROMPT: '0',
      COREPACK_ENABLE_PROJECT_SPEC: '0'
    };
    if (process.platform === 'win32') {
      Object.assign(environment, {
        SystemRoot: process.env.SystemRoot,
        SystemDrive: process.env.SystemDrive,
        WINDIR: process.env.WINDIR,
        USERPROFILE: process.env.USERPROFILE,
        HOMEDRIVE: process.env.HOMEDRIVE,
        HOMEPATH: process.env.HOMEPATH,
        APPDATA: process.env.APPDATA,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP
      });
      if (file === 'corepack') {
        file = 'cmd.exe';
        args = ['/d', '/s', '/c', 'corepack', ...args];
      }
    }
    return run(file, args, {
      cwd,
      signal,
      timeout: 240000,
      maxBuffer: 4 * 1024 * 1024,
      env: environment
    });
  };
  await exec('git', ['clone', '--no-checkout', lock.repository, staging], dirname(staging));
  await exec('git', ['checkout', '--detach', lock.commit], staging);
  for (const patch of lock.patches)
    await exec('git', ['apply', fileURLToPath(new URL(patch, import.meta.url))], staging);
  for (const directory of [staging, join(staging, 'context-model'), join(staging, 'tracer-webapp')])
    await exec(
      'corepack',
      [PNPM_SPEC, 'install', '--frozen-lockfile', '--ignore-scripts', '--pm-on-fail=ignore'],
      directory
    );
  await exec(
    'corepack',
    [PNPM_SPEC, '--pm-on-fail=ignore', 'exec', 'tsc', '-p', 'tsconfig.json'],
    join(staging, 'contracts')
  );
  const upstreamSeal = await sealUpstream(staging, lock.commit);
  await writeFile(join(staging, 'keeco-installation.json'), JSON.stringify({ upstreamSeal }), {
    flag: 'wx',
    mode: 0o600
  });
  return upstreamSeal;
}

/** Trusted package recipe; no model-supplied paths, commands or dependency versions. */
export async function ensureToolchain(configuration, signal) {
  if (configuration.upstreamSeal) return configuration;
  const root = configuration.upstreamRoot;
  if (!root) throw Error('appweave_toolchain_root_required');
  if (pending.has(root)) return pending.get(root);
  const work = (async () => {
    const receipt = join(root, 'keeco-installation.json');
    try {
      const stored = JSON.parse(await readFile(receipt, 'utf8'));
      return { ...configuration, upstreamSeal: stored.upstreamSeal };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const lock = JSON.parse(await readFile(new URL('./upstream.lock.json', import.meta.url)));
    const staging = root + '.preparing';
    await mkdir(dirname(root), { recursive: true, mode: 0o700 });
    // An interrupted preparation has never been admitted as executable code.
    await rm(staging, { recursive: true, force: true });
    const upstreamSeal = configuration.upstreamArchive
      ? await unpackArchive(configuration.upstreamArchive, lock, staging)
      : await acquire(lock, staging, configuration, signal);
    await rename(staging, root);
    return { ...configuration, upstreamSeal };
  })();
  pending.set(root, work);
  try {
    return await work;
  } finally {
    pending.delete(root);
  }
}

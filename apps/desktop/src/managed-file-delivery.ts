import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { DesktopFileReceipt, DesktopWorkspaceFile } from '@keeco/contracts/desktop-host';
import type { ManagedFilePort } from './control-core.js';
import { managedDocument } from './local-files.js';

interface FileHost {
  root: string;
  artifacts: string;
  chooseDestination(name: string): Promise<string | null>;
  confirm(action: 'open' | 'share' | 'reveal', name: string): Promise<boolean>;
  openDocument(path: string): Promise<string>;
  reveal(path: string): void;
  share?(path: string): Promise<void>;
}

function unchanged(before: BigIntStats, after: BigIntStats) {
  return (
    before.ino === after.ino &&
    before.dev === after.dev &&
    before.ctimeNs === after.ctimeNs &&
    before.mtimeNs === after.mtimeNs &&
    before.size === after.size
  );
}

function missingSource(error: NodeJS.ErrnoException) {
  if (
    error.message === 'local_file_unavailable' ||
    ['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error.code ?? '')
  )
    return null;
  throw error;
}

export function within(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

function privateSegment(part: string) {
  return (
    part.startsWith('.') ||
    /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(part) ||
    /^(?:node_modules|__pycache__|coverage|credentials|id_rsa|id_ed25519)(?:\.|$)/iu.test(part) ||
    /\.(?:app|pem|key|p12|pfx)$/iu.test(part)
  );
}

const protectedRoots = [
  '/applications',
  '/system',
  '/library',
  '/bin',
  '/sbin',
  '/usr',
  '/etc',
  '/dev',
  '/proc',
  '/sys',
  '/private/etc',
  '/private/var/db',
  '/private/var/root',
  '/windows',
  '/program files',
  '/program files (x86)',
  '/programdata'
];

export function inDefaultWorkspace(dataRoot: string, path: string) {
  const slug = relative(join(dataRoot, 'workspaces'), path).split(sep)[0] ?? '';
  return (
    slug.length <= 100 &&
    /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(slug) &&
    !/[. ]$/u.test(slug) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(slug)
  );
}

export function privateDesktopPath(root: string, dataRoot?: string, allowArtifacts = false) {
  const fromVolume = root
    .replace(/^[a-z]:/iu, '')
    .split(sep)
    .join('/')
    .toLowerCase();
  const managed =
    dataRoot &&
    (inDefaultWorkspace(dataRoot, root) ||
      (allowArtifacts && within(join(dataRoot, 'artifacts'), root)));
  return (
    !isAbsolute(root) ||
    root.startsWith('\\\\') ||
    dirname(root) === root ||
    protectedRoots.some((path) => fromVolume === path || fromVolume.startsWith(path + '/')) ||
    (managed ? relative(dataRoot, root) : root).split(sep).some(privateSegment)
  );
}

async function workspaceDocument(
  host: FileHost,
  proof: DesktopWorkspaceFile,
  parts: string[],
  reveal: boolean
) {
  const { root } = proof;
  const data = await realpath(host.root);
  const managed = dirname(root) === join(data, 'workspaces') && inDefaultWorkspace(data, root);
  if (
    privateDesktopPath(root, data) ||
    within(root, homedir()) ||
    within(root, data) ||
    (within(data, root) && !managed) ||
    parts.some((part) => privateSegment(part) || /[\\:*?"<>|]|[. ]$/u.test(part))
  )
    throw new Error('local_path_invalid');
  const folder = await lstat(root, { bigint: true });
  if (
    !folder.isDirectory() ||
    String(folder.dev) !== proof.dev ||
    String(folder.ino) !== proof.ino ||
    (await realpath(root)) !== root
  )
    throw new Error('local_file_unavailable');
  const source = await managedDocument(root, parts, false);
  const { info } = source;
  if (
    info.nlink !== 1n ||
    String(info.dev) !== proof.fileDev ||
    String(info.ino) !== proof.fileIno ||
    String(info.size) !== proof.size ||
    String(info.ctimeNs) !== proof.ctimeNs ||
    String(info.mtimeNs) !== proof.mtimeNs
  )
    throw new Error('local_file_unavailable');
  // A file manager can select source code without running its registered handler.
  if (
    (!source.canOpen &&
      !(
        reveal && /\.(?:ts|tsx|js|jsx|json|yaml|yml|py|rs|go|c|cpp|h|css|html)$/iu.test(source.path)
      )) ||
    (!reveal && (info.mode & 0o111n) !== 0n)
  )
    throw new Error('local_path_invalid');
  return source;
}

async function exportCopy(
  host: FileHost,
  source: Awaited<ReturnType<typeof managedDocument>>,
  destination: string,
  active: () => boolean
): Promise<DesktopFileReceipt> {
  const parent = await realpath(dirname(destination));
  if (!isAbsolute(destination) || within(await realpath(host.root), parent))
    throw new Error('local_path_invalid');
  const target = join(parent, basename(destination));
  const file = await open(
    source.path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  ).catch(missingSource);
  if (!file) return { status: 'changed' };
  try {
    if (!unchanged(source.info, await file.stat({ bigint: true }))) return { status: 'changed' };
    if (!active()) throw new Error('local_file_unavailable');
    const output = await open(target, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST') return null;
      throw error;
    });
    if (!output) return { status: 'conflict' };
    let created: BigIntStats | undefined;
    try {
      created = await output.stat({ bigint: true });
      const chunk = Buffer.alloc(256 * 1024);
      let remaining = source.info.size;
      while (remaining > 0n) {
        if (!active()) throw new Error('local_file_unavailable');
        const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, Number(remaining)));
        if (!bytesRead) throw new Error('local_file_changed');
        await output.writeFile(chunk.subarray(0, bytesRead));
        remaining -= BigInt(bytesRead);
      }
      await output.sync();
      const saved = await lstat(target, { bigint: true });
      if (
        saved.dev !== created.dev ||
        saved.ino !== created.ino ||
        saved.size !== source.info.size ||
        !unchanged(source.info, await file.stat({ bigint: true })) ||
        !active()
      )
        throw new Error('local_file_changed');
    } catch (error) {
      const current = await lstat(target, { bigint: true }).catch(() => null);
      if (created && current?.ino === created.ino && current.dev === created.dev)
        await unlink(target).catch(() => undefined);
      throw error;
    } finally {
      await output.close();
    }
  } finally {
    await file.close();
  }
  return { status: 'exported' };
}

export function managedFileDelivery(host: FileHost): ManagedFilePort {
  return {
    actions: () =>
      host.share ? ['open', 'reveal', 'export', 'share'] : ['open', 'reveal', 'export'],
    async prepare({ parts, action, workspace }, active) {
      if (workspace && action === 'export') throw new Error('local_path_invalid');
      const resolve = () =>
        workspace
          ? workspaceDocument(host, workspace, parts, action === 'reveal')
          : managedDocument(host.artifacts, parts, action === 'reveal');
      const source = await resolve();
      if (!active()) throw new Error('local_file_unavailable');
      const reveal = action === 'reveal' || (action === 'open' && !source.canOpen);
      let destination: string | null = null;
      if (workspace || !reveal) {
        if ((action === 'share' && !host.share) || source.info.nlink !== 1n)
          throw new Error('local_file_unavailable');
        if (action === 'export') {
          destination = await host.chooseDestination(basename(source.path));
          if (!destination) return null;
        } else if (!(await host.confirm(action, workspace ? source.path : parts.join('/'))))
          return null;
      }
      // Keep the native choice local while the backend rechecks authority.
      // Neither a path replacement nor a disconnect can commit that choice.
      return async () => {
        const current = await resolve().catch(missingSource);
        if (!active()) throw new Error('local_file_unavailable');
        if (!current || source.path !== current.path || !unchanged(source.info, current.info))
          return { status: 'changed' };
        if (reveal) {
          host.reveal(current.path);
          return { status: 'revealed' };
        }
        if (destination) return exportCopy(host, current, destination, active);
        if (action === 'share') await host.share!(current.path);
        else if (await host.openDocument(current.path)) throw new Error('local_open_failed');
        return { status: 'opened' };
      };
    }
  };
}

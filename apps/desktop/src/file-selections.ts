import { randomBytes } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, join, normalize, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  desktopOriginalChunkBytes,
  desktopOriginalFileSchema,
  type DesktopOriginalFile
} from '@keeco/contracts/desktop-host';
import type { ControlFileSelectionPort } from './control-core.js';
import { inDefaultWorkspace, privateDesktopPath, within } from './managed-file-delivery.js';
import { CONTROL_MAX_LINE_BYTES } from './protocol.js';
import type { SafeStorageLike } from './vault.js';

type Selection = NonNullable<ReturnType<ControlFileSelectionPort['resolve']>>;
interface OriginalHost {
  dataRoot: string;
  privateRoots: string[];
  active(): boolean;
  confirm(path: string): Promise<boolean>;
  scope?(path: string): Promise<string>;
}

function checkPath(path: string, dataRoot: string) {
  if (
    privateDesktopPath(path, dataRoot, true) ||
    normalize(path) !== path ||
    path.startsWith('//') ||
    (sep === '\\' && (!/^[a-z]:\\/iu.test(path) || path.slice(2).includes(':'))) ||
    path
      .split(sep)
      .some(
        (part) =>
          /^(?:id_dsa|id_ecdsa|secrets?|private[-_]?key|keychains|login data|cookies|host-control|folder-grants|desktop-settings)(?:\.|$)/iu.test(
            part
          ) || /\.(?:keychain(?:-db)?|kdbx?|ppk|jks|keystore)$/iu.test(part)
      )
  )
    throw new Error('local_path_invalid');
}

function selection(input: unknown) {
  if (
    !input ||
    typeof input !== 'object' ||
    !('path' in input) ||
    typeof input.path !== 'string' ||
    input.path.length > 32_767 ||
    !('name' in input) ||
    typeof input.name !== 'string' ||
    !('size' in input) ||
    typeof input.size !== 'number' ||
    !Number.isSafeInteger(input.size) ||
    !('lastModified' in input) ||
    typeof input.lastModified !== 'number' ||
    !Number.isSafeInteger(input.lastModified) ||
    basename(input.path).normalize('NFC') !== input.name.normalize('NFC')
  )
    throw new Error('local_path_invalid');
  return { path: input.path };
}

function identity(info: BigIntStats): DesktopOriginalFile['original'] {
  if (!info.isFile() || info.nlink !== 1n || info.ino === 0n) throw new Error('local_path_invalid');
  return {
    dev: String(info.dev),
    ino: String(info.ino),
    size: String(info.size),
    mtimeNs: String(info.mtimeNs),
    ctimeNs: String(info.ctimeNs)
  };
}

async function parentIdentity(path: string) {
  const info = await lstat(dirname(path), { bigint: true });
  if (!info.isDirectory() || info.ino === 0n) throw new Error('local_path_invalid');
  return { dev: String(info.dev), ino: String(info.ino) };
}

async function inspect(
  file: { path: string },
  host: Pick<OriginalHost, 'dataRoot' | 'privateRoots'>
): Promise<DesktopOriginalFile> {
  const data = await realpath(host.dataRoot);
  const path = await realpath(file.path);
  checkPath(path, data);
  if (path.normalize('NFC') !== file.path.normalize('NFC')) throw new Error('local_path_invalid');
  const visible =
    inDefaultWorkspace(data, dirname(path)) || within(join(data, 'artifacts'), dirname(path));
  const roots = await Promise.all([...new Set(host.privateRoots)].map((root) => realpath(root)));
  for (const root of [data, ...roots]) {
    // The fallback data root can itself be nested inside Electron userData.
    if (visible && within(root, data)) continue;
    if (within(root.normalize('NFC').toLowerCase(), path.normalize('NFC').toLowerCase()))
      throw new Error('local_path_invalid');
  }
  const parent = await parentIdentity(path);
  const info = await lstat(path, { bigint: true });
  const original = identity(info);
  if ((await realpath(path)) !== path || !isDeepStrictEqual(parent, await parentIdentity(path)))
    throw new Error('local_file_changed');
  return desktopOriginalFileSchema.parse({ path, name: basename(path), parent, original });
}

async function readChunk(file: DesktopOriginalFile, offset: number, length: number) {
  function check(info: BigIntStats) {
    if (!isDeepStrictEqual(identity(info), file.original)) throw new Error('local_file_changed');
  }
  const checkPath = async () => {
    if (
      (await realpath(file.path)) !== file.path ||
      (file.parent && !isDeepStrictEqual(file.parent, await parentIdentity(file.path)))
    )
      throw new Error('local_file_changed');
    check(await lstat(file.path, { bigint: true }));
  };
  await checkPath();
  const handle = await open(
    file.path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    check(await handle.stat({ bigint: true }));
    const bytes = Buffer.alloc(length);
    let position = 0;
    while (position < length) {
      const result = await handle.read(bytes, position, length - position, offset + position);
      if (!result.bytesRead) throw new Error('local_file_changed');
      position += result.bytesRead;
    }
    check(await handle.stat({ bigint: true }));
    await checkPath();
    return bytes;
  } finally {
    await handle.close();
  }
}

export class FileSelections implements ControlFileSelectionPort {
  private readonly entries = new Map<
    string,
    {
      file: Selection;
      expiresAt: number;
      expiry: NodeJS.Timeout;
      pending?: { host: OriginalHost; resolved: boolean };
    }
  >();
  private prompts = Promise.resolve();

  constructor(
    private readonly scoped?: {
      storage: SafeStorageLike;
      startAccess(bookmark: string): () => void;
      roots(): Pick<OriginalHost, 'dataRoot' | 'privateRoots'>;
    }
  ) {}

  add(path: string): string {
    return this.issue({ path, name: basename(path) });
  }

  async authorize(input: unknown, host: OriginalHost) {
    if (!host.active()) throw new Error('host_ipc_denied');
    const file = selection(input);
    checkPath(file.path, host.dataRoot);
    if (!!host.scope !== !!this.scoped) throw new Error('local_file_denied');
    const original = await inspect(file, host);
    if (!host.active()) throw new Error('host_ipc_denied');
    return { token: this.issue(original, host) };
  }

  async confirmOriginalFile(token: string, active: () => boolean) {
    const entry = this.entries.get(token);
    if (!entry?.pending?.resolved) return null;
    this.entries.delete(token);
    clearTimeout(entry.expiry);
    const { file } = entry;
    const { host } = entry.pending;
    const available = () => active() && host.active();
    const task = this.prompts.then(async () => {
      if (entry.expiresAt <= Date.now() || !available()) return null;
      const inspectSelection = async () => {
        const current = await inspect(file, host);
        return available() &&
          file.path === current.path &&
          isDeepStrictEqual(file.parent, current.parent)
          ? current
          : null;
      };
      if (!(await inspectSelection())) return null;
      if (!host.scope && !(await host.confirm(file.path))) return null;
      const bookmark = await host.scope?.(file.path);
      if (!available() || (this.scoped && !bookmark)) return null;
      const close = bookmark && this.scoped ? this.scoped.startAccess(bookmark) : undefined;
      try {
        const current = await inspectSelection();
        if (!current) return null;
        return bookmark ? this.seal(current, bookmark) : current;
      } finally {
        close?.();
      }
    });
    this.prompts = task.then(
      () => {},
      () => {}
    );
    return task;
  }

  private seal(file: DesktopOriginalFile, bookmark: string): DesktopOriginalFile {
    if (!this.scoped?.storage.isEncryptionAvailable()) throw new Error('local_file_denied');
    const grant = JSON.stringify({ purpose: 'original-file', file, bookmark });
    const scopedGrant = this.scoped.storage.encryptString(grant).toString('base64url');
    const result = desktopOriginalFileSchema.parse({ ...file, scopedGrant });
    if (Buffer.byteLength(JSON.stringify(result)) > CONTROL_MAX_LINE_BYTES - 256)
      throw new Error('local_file_denied');
    return result;
  }

  private async withGrant<T>(file: DesktopOriginalFile, work: (bookmark: string) => Promise<T>) {
    const { scopedGrant, ...selected } = file;
    if (
      !this.scoped ||
      file.pending ||
      !scopedGrant ||
      !this.scoped.storage.isEncryptionAvailable()
    )
      throw new Error('local_file_denied');
    const receipt: unknown = JSON.parse(
      this.scoped.storage.decryptString(Buffer.from(scopedGrant, 'base64url'))
    );
    if (
      !receipt ||
      typeof receipt !== 'object' ||
      !('purpose' in receipt) ||
      receipt.purpose !== 'original-file' ||
      !('file' in receipt) ||
      !isDeepStrictEqual(receipt.file, selected) ||
      !('bookmark' in receipt) ||
      typeof receipt.bookmark !== 'string' ||
      !receipt.bookmark
    )
      throw new Error('local_file_denied');
    const close = this.scoped.startAccess(receipt.bookmark);
    try {
      return await work(receipt.bookmark);
    } finally {
      close();
    }
  }

  async refreshOriginalFile(file: DesktopOriginalFile): Promise<DesktopOriginalFile> {
    return this.withGrant(file, async (bookmark) => {
      const current = await inspect({ path: file.path }, this.scoped!.roots());
      if (
        current.path !== file.path ||
        current.name !== file.name ||
        (file.parent
          ? !isDeepStrictEqual(file.parent, current.parent)
          : file.original.dev !== current.original.dev ||
            file.original.ino !== current.original.ino)
      )
        throw new Error('local_file_changed');
      return this.seal(current, bookmark);
    });
  }

  async readOriginalChunk(file: DesktopOriginalFile, offset: number): Promise<Buffer> {
    const size = Number(file.original.size);
    if (
      !Number.isSafeInteger(size) ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= size
    )
      throw new Error('local_file_denied');
    return this.withGrant(file, () =>
      readChunk(file, offset, Math.min(desktopOriginalChunkBytes, size - offset))
    );
  }

  private issue(file: Selection, host?: OriginalHost) {
    const token = 'fsel_' + randomBytes(16).toString('hex');
    const ttl = file.original ? 60_000 : 600_000;
    this.entries.set(token, {
      file,
      expiresAt: Date.now() + ttl,
      expiry: setTimeout(() => this.entries.delete(token), ttl).unref(),
      ...(host && { pending: { host, resolved: false } })
    });
    return token;
  }

  resolve(token: string): Selection | null {
    const entry = this.entries.get(token);
    if (!entry || entry.pending?.resolved) return null;
    if (entry.pending && entry.expiresAt > Date.now() && entry.pending.host.active()) {
      entry.pending.resolved = true;
      return { ...entry.file, pending: true };
    }
    clearTimeout(entry.expiry);
    this.entries.delete(token);
    if (entry.expiresAt <= Date.now() || entry.pending) return null;
    return entry.file;
  }
}

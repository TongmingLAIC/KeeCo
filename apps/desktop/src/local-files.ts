import { createHash, randomBytes } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  stat as fsStat,
  type FileHandle
} from 'node:fs/promises';
import { basename, dirname, extname, join, parse, win32 } from 'node:path';
import {
  isPrivateArtifactPathSegment,
  type DesktopLocalEntry,
  type DesktopLocalFilePage,
  type DesktopLocalFolder,
  type DesktopLocalFolderChoice
} from '@keeco/contracts/desktop-host';

import type { FolderDecision } from './local-folder-trust.js';

const documentExtensions = new Set(
  '.txt .md .csv .tsv .pdf .docx .xlsx .pptx .odt .ods .odp .rtf .png .jpg .jpeg .gif .webp .bmp .heic .tif .tiff .mp3 .wav .m4a .mp4 .mov .webm'.split(
    ' '
  )
);

export async function openManagedDocument(
  directory: string,
  parts: string[],
  reveal: boolean,
  host: { openDocument(path: string): Promise<string>; reveal(path: string): void }
): Promise<'opened' | 'revealed'> {
  const { path, canOpen } = await managedDocument(directory, parts, reveal);
  if (!reveal && canOpen) {
    if (await host.openDocument(path)) throw new Error('local_open_failed');
    return 'opened';
  }
  host.reveal(path);
  return 'revealed';
}

export async function managedDocument(directory: string, parts: string[], allowDirectory: boolean) {
  if (
    !parts.length ||
    parts.some((part) => !validSegment(part) || isPrivateArtifactPathSegment(part))
  )
    throw new Error('local_path_invalid');
  if (!(await lstat(directory)).isDirectory()) throw new Error('local_file_unavailable');
  let path = await realpath(directory);
  for (const part of parts.slice(0, -1)) {
    path = join(path, part);
    if (!(await lstat(path)).isDirectory()) throw new Error('local_file_unavailable');
  }
  path = join(path, parts.at(-1)!);
  const info = await lstat(path, { bigint: true });
  if (
    !(info.isFile() || (allowDirectory && info.isDirectory())) ||
    (await realpath(path)).normalize('NFC') !== path.normalize('NFC')
  )
    throw new Error('local_file_unavailable');
  return {
    path,
    info,
    canOpen: info.isFile() && documentExtensions.has(extname(path).toLowerCase())
  };
}

function validSegment(name: unknown): name is string {
  if (
    typeof name !== 'string' ||
    !name ||
    name === '.' ||
    name === '..' ||
    name.includes('\0') ||
    basename(name) !== name
  )
    return false;
  return (
    process.platform !== 'win32' ||
    (!/[:<>"/\\|?*]|[. ]$/u.test(name) &&
      !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(name))
  );
}

async function identifyFolder(path: string) {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory() || (await realpath(path)) !== path)
    throw new Error('local_folder_changed');
  return folderIdentity(path, stat);
}

function folderIdentity(path: string, stat: BigIntStats) {
  return createHash('sha256')
    .update(JSON.stringify([path, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]))
    .digest('hex');
}

async function reference(handle: FileHandle, stat: BigIntStats) {
  const ref =
    process.platform === 'darwin'
      ? `/.vol/${stat.dev}/${stat.ino}`
      : process.platform === 'linux'
        ? `/proc/${process.pid}/fd/${handle.fd}`
        : undefined;
  if (!ref) return undefined;
  const actual = await fsStat(ref, { bigint: true }).catch(() => undefined);
  return actual?.dev === stat.dev && actual.ino === stat.ino ? ref : undefined;
}

/** A Windows drive and a UNC share each have their own root. Finder mounts
 * external volumes under /Volumes; the startup volume is browsed from /. */
export async function localVolume(path: string, platform: NodeJS.Platform = process.platform) {
  const windows = platform === 'win32';
  let root = windows ? win32.parse(path).root : '/';
  const mount = platform === 'darwin' && path.match(/^\/Volumes\/[^/]+/u)?.[0];
  if (mount) {
    const [device, parent] = await Promise.all([lstat(mount), lstat('/Volumes')]);
    if (device.dev !== parent.dev) root = mount;
  }
  return {
    volumeId: createHash('sha256')
      .update(windows ? root.toLowerCase().replace(/\\$/u, '') : root)
      .digest('hex'),
    isVolumeRoot: windows ? win32.relative(root, path) === '' : path === root
  };
}

type OpenFolder = Required<DesktopLocalFolder> & {
  path: string;
  identity: string;
  listing?: { id: string; path: string; entries: DesktopLocalEntry[] };
  release: (() => void) | undefined;
};

/** Paths come from the native chooser. File operations accept only names relative to the live handle. */
export class LocalFiles {
  private readonly folders = new Map<string, OpenFolder>();

  constructor(
    private readonly host: {
      remembered(identity: string): boolean;
      remember(identity: string, trusted: boolean): Promise<void>;
      confirm(path: string): Promise<FolderDecision>;
      openDocument?(reference: string): Promise<string>;
      reveal(path: string): void;
    }
  ) {}

  async select(selected: string, release?: () => void): Promise<DesktopLocalFolderChoice | null> {
    try {
      const path = await realpath(selected);
      const identity = await identifyFolder(path);
      const previous = [...this.folders.values()].find((item) => item.path === path);
      if (previous?.identity === identity) {
        release?.();
        return this.view(previous);
      }
      const volume = await localVolume(path);
      const remembered = Boolean(this.host.openDocument) && this.host.remembered(identity);
      const decision = !this.host.openDocument
        ? 'browse'
        : remembered
          ? 'trust'
          : await this.host.confirm(path);
      if (decision === 'cancel') {
        release?.();
        return null;
      }
      if ((await identifyFolder(path)) !== identity) throw new Error('local_folder_changed');
      const trusted = decision === 'trust';
      if (trusted && !remembered) await this.host.remember(identity, true);
      const folder = {
        path,
        identity,
        trusted,
        token: randomBytes(24).toString('hex'),
        name: basename(path) || parse(path).root,
        parentName: basename(dirname(path)) || parse(path).root,
        ...volume,
        release
      };
      if (previous) this.close(previous.token);
      this.folders.set(folder.token, folder);
      return { ...this.view(folder), ...(previous && { replacedToken: previous.token }) };
    } catch (error) {
      release?.();
      throw error;
    }
  }

  close(token?: string) {
    if (token === undefined) {
      for (const key of this.folders.keys()) this.close(key);
      return;
    }
    const folder = this.folders.get(token);
    this.folders.delete(token);
    folder?.release?.();
  }

  private view({
    token,
    name,
    trusted,
    volumeId,
    isVolumeRoot,
    parentName,
    path
  }: OpenFolder): DesktopLocalFolder {
    return { token, name, trusted, volumeId, isVolumeRoot, parentName, path };
  }

  private async folder(token: string) {
    const folder = this.folders.get(token);
    if (
      !folder ||
      (await identifyFolder(folder.path)) !== folder.identity ||
      this.folders.get(token) !== folder
    )
      throw new Error('local_folder_changed');
    return folder;
  }

  async setTrust(token: string, trusted: boolean) {
    const folder = await this.folder(token);
    if (trusted && !this.host.openDocument) return this.view(folder);
    if (trusted && !folder.trusted && (await this.host.confirm(folder.path)) !== 'trust')
      return this.view(folder);
    await this.folder(token);
    await this.host.remember(folder.identity, trusted);
    folder.trusted = trusted;
    return this.view(folder);
  }

  private async resolve(token: string, segments: string[]) {
    const folder = await this.folder(token);
    if (!Array.isArray(segments) || !segments.every(validSegment))
      throw new Error('local_path_invalid');
    const path = join(folder.path, ...segments);
    // Links/junctions are visible in the list but cannot redirect an operation outside the grant.
    if ((await realpath(path)) !== path) throw new Error('local_path_link');
    return { path, folder };
  }

  async list(token: string, segments: string[]): Promise<DesktopLocalEntry[]> {
    const { path } = await this.resolve(token, segments);
    const entries = await readdir(path, { withFileTypes: true });
    await this.resolve(token, segments);
    return entries.map((entry) => {
      const name = entry.name;
      const kind = entry.isSymbolicLink()
        ? 'link'
        : entry.isDirectory()
          ? 'directory'
          : entry.isFile() && documentExtensions.has(extname(name).toLowerCase())
            ? 'document'
            : 'file';
      return { name, kind };
    });
  }

  private async withDirectory<T>(
    folder: OpenFolder,
    segments: string[],
    visit: (ref: string, info: BigIntStats) => Promise<T>
  ): Promise<T> {
    const handles: FileHandle[] = [];
    try {
      const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
      let directory = await open(folder.path, flags);
      handles.push(directory);
      let info = await directory.stat({ bigint: true });
      if (folderIdentity(folder.path, info) !== folder.identity)
        throw new Error('local_folder_changed');
      for (const part of segments) {
        const parent = await reference(directory, info);
        if (!parent) throw new Error('local_files_unavailable');
        directory = await open(join(parent, part), flags);
        handles.push(directory);
        info = await directory.stat({ bigint: true });
      }
      const ref = await reference(directory, info);
      if (!ref || this.folders.get(folder.token) !== folder)
        throw new Error('local_folder_changed');
      return await visit(ref, info);
    } finally {
      await Promise.all(handles.map((handle) => handle.close()));
    }
  }

  async listPage(
    token: string,
    segments: string[],
    cursor?: NonNullable<DesktopLocalFilePage['next']>
  ): Promise<DesktopLocalFilePage> {
    const { folder, path } = await this.resolve(token, segments);
    let listing = folder.listing;
    if (cursor === undefined) {
      listing = { id: randomBytes(16).toString('hex'), path, entries: [] };
      folder.listing = listing;
      const entries = await this.list(token, segments);
      const names = new Intl.Collator(undefined, { numeric: true });
      entries.sort(
        (a, b) =>
          Number(b.kind === 'directory') - Number(a.kind === 'directory') ||
          names.compare(a.name, b.name)
      );
      listing.entries = entries;
    } else if (
      !listing ||
      !cursor ||
      listing.path !== path ||
      listing.id !== cursor.snapshot ||
      !Number.isSafeInteger(cursor.offset) ||
      cursor.offset < 0 ||
      cursor.offset >= listing.entries.length
    ) {
      throw new Error('local_listing_changed');
    }
    const offset = cursor?.offset ?? 0;
    const end = offset + 200;
    const page = listing.entries.slice(offset, end);
    const metadata = async (ref: string) => {
      for (let index = 0; index < page.length; index += 24) {
        await Promise.all(
          page.slice(index, index + 24).map(async (entry, i) => {
            const info = await lstat(join(ref, entry.name)).catch(() => undefined);
            if (!info || info.isSymbolicLink()) return;
            page[index + i] = {
              ...entry,
              ...(info.isFile() ? { sizeBytes: info.size } : {}),
              modifiedAt: info.mtime.toISOString()
            };
          })
        );
      }
      await this.resolve(token, segments);
    };
    if (process.platform === 'win32') await metadata(path);
    else await this.withDirectory(folder, segments, metadata);
    return {
      entries: page,
      next: end < listing.entries.length ? { snapshot: listing.id, offset: end } : null
    };
  }

  async revealFolder(token: string, segments: string[]) {
    const { path } = await this.resolve(token, segments);
    if (!(await lstat(path)).isDirectory()) throw new Error('local_folder_changed');
    await this.resolve(token, segments);
    this.host.reveal(path);
  }

  async createFolder(
    token: string,
    segments: string[],
    name: string,
    confirm: (path: string) => Promise<boolean>
  ) {
    if (
      !validSegment(name) ||
      !name.trim() ||
      name.length > 255 ||
      /[\\/]/u.test(name) ||
      [...name].some((char) => char.charCodeAt(0) < 32)
    )
      throw new Error('local_path_invalid');
    const { folder, path } = await this.resolve(token, segments);
    if (!folder.trusted) throw new Error('local_folder_untrusted');
    return this.withDirectory(folder, segments, async (ref, info) => {
      if (!(await confirm(join(path, name)))) return false;
      await this.resolve(token, segments);
      const observed = await lstat(path, { bigint: true });
      if (
        observed.ino !== info.ino ||
        observed.dev !== info.dev ||
        this.folders.get(token) !== folder ||
        !folder.trusted
      )
        throw new Error('local_folder_changed');
      await mkdir(join(ref, name), { mode: 0o700 });
      return true;
    });
  }

  async read(token: string, segments: string[]) {
    if (!segments.length) throw new Error('local_path_invalid');
    const { folder, path } = await this.resolve(token, segments);
    const expected = await lstat(path, { bigint: true });
    if (!expected.isFile()) throw new Error('local_file_unavailable');
    // Windows lacks a directory-relative open via Node. Bind the read to the
    // checked file identity before reading and check it again before returning.
    const file =
      process.platform === 'win32'
        ? await open(path, constants.O_RDONLY)
        : await this.withDirectory(folder, segments.slice(0, -1), (parent) =>
            open(
              join(parent, segments.at(-1)!),
              constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
            )
          );
    try {
      const info = await file.stat({ bigint: true });
      if (!info.isFile() || expected.ino !== info.ino || expected.dev !== info.dev)
        throw new Error('local_file_changed');
      await this.resolve(token, segments);
      const max = 30 * 1024 * 1024;
      if (info.size > BigInt(max)) throw new Error('local_file_too_large');
      // One extra byte detects growth without an unbounded readFile allocation.
      const bytes = Buffer.alloc(Number(info.size) + 1);
      let length = 0;
      while (length < bytes.length) {
        const read = await file.read(bytes, length, bytes.length - length, length);
        if (!read.bytesRead) break;
        length += read.bytesRead;
      }
      const after = await file.stat({ bigint: true });
      const current = await lstat(path, { bigint: true });
      await this.resolve(token, segments);
      if (
        !current.isFile() ||
        current.dev !== info.dev ||
        current.ino !== info.ino ||
        after.size !== info.size ||
        after.mtimeNs !== info.mtimeNs ||
        after.ctimeNs !== info.ctimeNs ||
        length !== Number(info.size)
      )
        throw new Error('local_file_changed');
      return {
        bytes: new Uint8Array(bytes.subarray(0, length)),
        sizeBytes: length,
        modifiedAt: new Date(Number(info.mtimeMs)).toISOString()
      };
    } finally {
      await file.close();
    }
  }

  async open(token: string, segments: string[]): Promise<'opened' | 'revealed'> {
    if (!segments.length) throw new Error('local_path_invalid');
    const { path, folder } = await this.resolve(token, segments);
    const info = await lstat(path);
    if (!info.isFile()) throw new Error('local_file_unavailable');
    await this.resolve(token, segments);
    if (
      process.platform !== 'win32' &&
      folder.trusted &&
      this.host.openDocument &&
      documentExtensions.has(extname(path).toLowerCase())
    ) {
      const files: FileHandle[] = [];
      try {
        const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
        const root = await open(folder.path, flags | constants.O_DIRECTORY);
        files.push(root);
        let stat = await root.stat({ bigint: true });
        if (folderIdentity(folder.path, stat) !== folder.identity)
          throw new Error('local_folder_changed');
        // Resolve every component relative to a pinned directory. Darwin's file-ID
        // path also lets Launch Services open the original inode through the handoff.
        let ref = await reference(root, stat);
        for (const [index, name] of segments.entries()) {
          if (!ref) break;
          const file = await open(
            join(ref, name),
            flags | (index < segments.length - 1 ? constants.O_DIRECTORY : 0)
          );
          files.push(file);
          stat = await file.stat({ bigint: true });
          ref = await reference(file, stat);
        }
        if (ref && stat.isFile() && this.folders.get(token) === folder && folder.trusted) {
          if (await this.host.openDocument(ref)) throw new Error('local_open_failed');
          return 'opened';
        }
      } finally {
        await Promise.all(files.map((file) => file.close()));
      }
      await this.resolve(token, segments);
    }
    this.host.reveal(path);
    return 'revealed';
  }
}

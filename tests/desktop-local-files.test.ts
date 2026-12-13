import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import type { DesktopLocalFiles } from '@keeco/contracts';
import type { FolderDecision } from '../apps/desktop/src/local-folder-trust.js';
import { HOST_IPC } from '../apps/desktop/src/protocol.js';
import { LocalFiles, localVolume, openManagedDocument } from '../apps/desktop/src/local-files.js';

let base: string;
let selected: string;
const trusted = new Set<string>();
const host = {
  remembered: (key: string) => trusted.has(key),
  remember: async (key: string, enabled: boolean) => {
    if (enabled) trusted.add(key);
    else trusted.delete(key);
  },
  confirm: vi.fn(async (_path: string): Promise<FolderDecision> => 'browse'),
  reveal: vi.fn(),
  openDocument: vi.fn(async (_reference: string) => '')
};
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'keeco-local-files-')));
  selected = join(base, 'chosen');
  await mkdir(join(selected, 'subfolder'), { recursive: true });
  await writeFile(join(selected, 'subfolder', 'note.txt'), 'local document');
  trusted.clear();
  vi.clearAllMocks();
  host.confirm.mockResolvedValue('browse');
});
afterEach(async () => {
  await rm(base, { force: true, recursive: true });
});

it('opens and reveals real managed documents inside the configured directory', async () => {
  const parts = ['subfolder', 'note.txt'];
  const path = join(selected, ...parts);
  expect(await openManagedDocument(selected, parts, false, host)).toBe('opened');
  expect(host.openDocument).toHaveBeenCalledWith(path);
  expect(await openManagedDocument(selected, parts, true, host)).toBe('revealed');
  expect(host.reveal).toHaveBeenCalledWith(path);
  expect(await openManagedDocument(selected, ['subfolder'], true, host)).toBe('revealed');
  expect(host.reveal).toHaveBeenLastCalledWith(join(selected, 'subfolder'));
  await mkdir(join(selected, '.blobs'));
  await writeFile(join(selected, '.blobs', 'private.txt'), 'internal bytes');
  await expect(
    openManagedDocument(selected, ['.blobs', 'private.txt'], true, host)
  ).rejects.toThrow('local_path_invalid');
  await expect(openManagedDocument(selected, ['..', 'note.txt'], false, host)).rejects.toThrow(
    'local_path_invalid'
  );
});

it.skipIf(process.platform === 'win32')(
  'rejects a symlink in a managed document path',
  async () => {
    const outside = join(base, 'outside.txt');
    await writeFile(outside, 'unrelated document');
    await symlink(outside, join(selected, 'copy.txt'));
    await expect(openManagedDocument(selected, ['copy.txt'], false, host)).rejects.toThrow(
      'local_file_unavailable'
    );
    expect(host.openDocument).not.toHaveBeenCalled();
  }
);

it('browses only the selected folder and reveals files until the native prompt approves trust', async () => {
  const files = new LocalFiles(host);
  const release = vi.fn();
  const { token, trusted, path } = (await files.select(selected, release))!;
  expect(trusted).toBe(false);
  expect(path).toBe(selected);
  expect(host.confirm).toHaveBeenCalledWith(selected);
  expect(await files.list(token, [])).toEqual([{ name: 'subfolder', kind: 'directory' }]);
  expect(await files.list(token, ['subfolder'])).toEqual([{ name: 'note.txt', kind: 'document' }]);
  const note = ['subfolder', 'note.txt'];
  expect((await files.setTrust(token, true)).trusted).toBe(false);
  expect(await files.open(token, note)).toBe('revealed');
  expect(host.openDocument).not.toHaveBeenCalled();
  host.confirm.mockResolvedValue('trust');
  expect((await files.setTrust(token, true)).trusted).toBe(true);
  if (process.platform === 'win32') {
    expect(await files.open(token, note)).toBe('revealed');
  } else {
    expect(await files.open(token, note)).toBe('opened');
    expect(host.openDocument).toHaveBeenCalledOnce();
  }
  await writeFile(join(selected, 'run.cmd'), 'fixture');
  expect(await files.open(token, ['run.cmd'])).toBe('revealed');
  files.close(token);
  expect(release).toHaveBeenCalledOnce();
  await expect(files.open(token, note)).rejects.toThrow('local_folder_changed');
});

it('remembers trust for the same folder across opens and can revoke it', async () => {
  host.confirm.mockResolvedValueOnce('trust');
  const first = new LocalFiles(host);
  const old = (await first.select(selected))!;
  first.close(old.token);
  const second = new LocalFiles(host);
  const root = (await second.select(selected))!;
  expect(root.trusted).toBe(true);
  expect(host.confirm).toHaveBeenCalledOnce();
  await second.setTrust(root.token, false);
  expect(await second.open(root.token, ['subfolder', 'note.txt'])).toBe('revealed');
  second.close(root.token);
  expect((await second.select(selected))!.trusted).toBe(false);
  expect(host.confirm).toHaveBeenCalledTimes(2);
});

it.skipIf(process.platform === 'win32')(
  'previews bounded bytes without importing or launching the local file',
  async () => {
    const files = new LocalFiles(host);
    const { token } = (await files.select(selected))!;
    const result = await files.read(token, ['subfolder', 'note.txt']);
    expect(Buffer.from(result.bytes).toString()).toBe('local document');
    expect(result.sizeBytes).toBe(Buffer.byteLength('local document'));
    expect(host.openDocument).not.toHaveBeenCalled();
    await symlink(join(base, 'chosen', 'subfolder', 'note.txt'), join(selected, 'link.txt'));
    await expect(files.read(token, ['link.txt'])).rejects.toThrow('local_path_link');
    await expect(files.read(token, ['..', 'note.txt'])).rejects.toThrow('local_path_invalid');
    files.close(token);
    await expect(files.read(token, ['subfolder', 'note.txt'])).rejects.toThrow(
      'local_folder_changed'
    );
  }
);

it('invalidates stale handles and does not inherit trust when the selected folder is replaced', async () => {
  host.confirm.mockResolvedValueOnce('trust');
  const files = new LocalFiles(host);
  const actual = (await files.select(selected))!;
  await rename(selected, join(base, 'previous'));
  await mkdir(selected);
  await expect(files.list(actual.token, [])).rejects.toThrow('local_folder_changed');
  expect((await files.select(selected))!.trusted).toBe(false);
  await expect(files.setTrust(actual.token, false)).rejects.toThrow('local_folder_changed');
});

it('keeps parent paths and directory links outside the selected root inaccessible', async () => {
  const files = new LocalFiles(host);
  const { token } = (await files.select(selected))!;
  await expect(files.list(token, ['..'])).rejects.toThrow('local_path_invalid');
  await expect(files.list(token, [base])).rejects.toThrow('local_path_invalid');
  await symlink(base, join(selected, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await expect(files.list(token, ['linked'])).rejects.toThrow('local_path_link');
});

it.each([
  ['darwin', [], true],
  ['win32', [], true],
  ['linux', [], false]
])(
  'exposes the native folder picker only on desktop main windows (%s, %j)',
  async (platform, argv, available) => {
    const invoke = vi.fn();
    let bridge: { localFiles?: DesktopLocalFiles } | undefined;
    runInNewContext(
      await readFile(new URL('../apps/desktop/src/preload.cjs', import.meta.url), 'utf8'),
      {
        process: { platform, argv, isMainFrame: true },
        location: new URL('http://127.0.0.1:43210/'),
        require: () => ({
          ipcRenderer: { invoke },
          contextBridge: {
            exposeInMainWorld: (_name: string, api: typeof bridge) => {
              bridge = api;
            }
          }
        })
      }
    );
    expect(Boolean(bridge?.localFiles)).toBe(available);
    if (available) {
      await bridge!.localFiles!.choose();
      expect(invoke).toHaveBeenCalledWith(HOST_IPC.chooseLocalFolder);
    }
  }
);

it('retains independent grants, reuses a selected root and releases only the closed root', async () => {
  const files = new LocalFiles(host);
  const firstRelease = vi.fn(),
    secondRelease = vi.fn(),
    duplicateRelease = vi.fn();
  const first = (await files.select(selected, firstRelease))!;
  host.confirm.mockResolvedValueOnce('trust');
  const second = (await files.select(join(selected, 'subfolder'), secondRelease))!;
  const again = (await files.select(selected, duplicateRelease))!;
  expect(first.trusted).toBe(false);
  expect(second.trusted).toBe(true);
  expect(again.token).toBe(first.token);
  expect(duplicateRelease).toHaveBeenCalledOnce();
  expect(firstRelease).not.toHaveBeenCalled();
  expect(host.confirm).toHaveBeenCalledTimes(2);
  expect(await files.open(first.token, ['subfolder', 'note.txt'])).toBe('revealed');
  expect(await files.open(second.token, ['note.txt'])).toBe(
    process.platform === 'win32' ? 'revealed' : 'opened'
  );
  files.close(first.token);
  expect(firstRelease).toHaveBeenCalledOnce();
  expect(secondRelease).not.toHaveBeenCalled();
  expect(await files.list(second.token, [])).toHaveLength(1);
  files.close();
  expect(secondRelease).toHaveBeenCalledOnce();
});

it('groups startup volumes, drive letters and UNC shares by the root that covers them', async () => {
  expect((await localVolume('/', 'darwin')).isVolumeRoot).toBe(true);
  expect((await localVolume('/Users/example', 'darwin')).volumeId).toBe(
    (await localVolume('/', 'darwin')).volumeId
  );
  const drive = await localVolume('C:\\', 'win32');
  expect(drive.isVolumeRoot).toBe(true);
  expect(await localVolume('c:\\Users\\example', 'win32')).toEqual({
    ...drive,
    isVolumeRoot: false
  });
  expect((await localVolume('D:\\', 'win32')).volumeId).not.toBe(drive.volumeId);
  const share = await localVolume('\\\\Server\\Share', 'win32');
  expect(share.isVolumeRoot).toBe(true);
  expect(await localVolume('\\\\server\\share\\Notes', 'win32')).toEqual({
    ...share,
    isVolumeRoot: false
  });
});

it('releases a canceled selection and preserves the already open folder and trust choice', async () => {
  const files = new LocalFiles(host);
  const first = (await files.select(selected))!;
  const release = vi.fn();
  host.confirm.mockResolvedValue('cancel');
  expect(await files.select(join(selected, 'subfolder'), release)).toBeNull();
  expect(release).toHaveBeenCalledOnce();
  expect((await files.setTrust(first.token, true)).trusted).toBe(false);
  expect(await files.list(first.token, [])).toHaveLength(1);
  expect(trusted.size).toBe(0);
});

it('pages one sorted snapshot and retains it when a directory changes between pages', async () => {
  const files = new LocalFiles(host);
  const { token } = (await files.select(selected))!;
  await Promise.all(
    Array.from({ length: 205 }, (_, index) =>
      writeFile(join(selected, 'note' + index + '.txt'), 'note')
    )
  );
  const first = await files.listPage(token, []);
  if (process.platform !== 'win32') {
    expect(first.entries.find((entry) => entry.kind !== 'directory')).toMatchObject({
      sizeBytes: expect.any(Number),
      modifiedAt: expect.any(String)
    });
  }
  expect(first.entries).toHaveLength(200);
  expect(first.entries.slice(0, 3).map((x) => x.name)).toEqual([
    'subfolder',
    'note0.txt',
    'note1.txt'
  ]);
  await writeFile(join(selected, 'another.txt'), 'more');
  const next = await files.listPage(token, [], first.next!);
  expect(next.entries.map((x) => x.name)).toEqual(
    Array.from({ length: 6 }, (_, i) => 'note' + (i + 199) + '.txt')
  );
  expect(next.next).toBeNull();
  await files.listPage(token, []);
  await expect(files.listPage(token, [], first.next!)).rejects.toThrow('local_listing_changed');
});

it.skipIf(process.platform === 'win32')(
  'hands the original document contents to the system through a stable reference',
  async () => {
    const files = new LocalFiles(host);
    host.confirm.mockResolvedValueOnce('trust');
    const { token } = (await files.select(selected))!;
    host.openDocument.mockImplementationOnce(async (reference) => {
      expect(reference).not.toBe(join(selected, 'subfolder', 'note.txt'));
      expect(await readFile(reference, 'utf8')).toBe('local document');
      return '';
    });
    expect(await files.open(token, ['subfolder', 'note.txt'])).toBe('opened');
  }
);

it('reveals files when the platform cannot dispatch a stable reference', async () => {
  const { openDocument: _openDocument, ...revealOnly } = host;
  const files = new LocalFiles(revealOnly);
  const folder = (await files.select(selected))!;
  expect((await files.setTrust(folder.token, true)).trusted).toBe(false);
  expect(await files.open(folder.token, ['subfolder', 'note.txt'])).toBe('revealed');
  expect(host.reveal).toHaveBeenCalledOnce();
});

it.skipIf(process.platform === 'win32')(
  'creates only a new directory inside the confirmed live folder',
  async () => {
    const files = new LocalFiles(host);
    const root = (await files.select(selected))!;
    const confirm = vi.fn(async (_path: string) => true);
    await expect(files.createFolder(root.token, [], 'Drafts', confirm)).rejects.toThrow(
      'local_folder_untrusted'
    );
    expect(confirm).not.toHaveBeenCalled();
    host.confirm.mockResolvedValue('trust');
    await files.setTrust(root.token, true);
    await files.createFolder(root.token, ['subfolder'], 'Drafts', confirm);
    expect(confirm).toHaveBeenCalledWith(join(selected, 'subfolder', 'Drafts'));
    await expect(files.list(root.token, ['subfolder', 'Drafts'])).resolves.toEqual([]);
    await expect(
      files.createFolder(root.token, ['subfolder'], 'note.txt', confirm)
    ).rejects.toMatchObject({ code: 'EEXIST' });
    await expect(files.createFolder(root.token, [], '../outside', confirm)).rejects.toThrow(
      'local_path_invalid'
    );
    await expect(files.createFolder(root.token, [], 'Cancelled', async () => false)).resolves.toBe(
      false
    );
    await expect(
      files.createFolder(root.token, [], 'Stale', async () => {
        files.close(root.token);
        return true;
      })
    ).rejects.toThrow('local_folder_changed');
    expect(await readFile(join(selected, 'subfolder', 'note.txt'), 'utf8')).toBe('local document');
  }
);

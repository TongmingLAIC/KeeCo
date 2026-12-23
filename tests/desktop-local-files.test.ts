import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import type { DesktopFileDelivery, DesktopLocalFiles } from '@keeco/contracts';
import type { FolderDecision } from '../apps/desktop/src/local-folder-trust.js';
import { HOST_IPC } from '../apps/desktop/src/protocol.js';
import { LocalFiles, localVolume, openManagedDocument } from '../apps/desktop/src/local-files.js';
import { managedFileDelivery } from '../apps/desktop/src/managed-file-delivery.js';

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

function fileDelivery() {
  const confirm = vi.fn(async () => true);
  const share = vi.fn(async (_path: string) => {});
  const chooseDestination = vi.fn(async (_name: string): Promise<string | null> =>
    join(base, 'copy.txt')
  );
  const handlers = { ...host, root: selected, artifacts: selected, confirm, chooseDestination };
  const delivery = managedFileDelivery({ ...handlers, share });
  const deliver = async (input: DesktopFileDelivery, active = () => true) => {
    const commit = await delivery.prepare(input, active);
    return commit ? commit() : { status: 'cancelled' };
  };
  return { handlers, delivery, deliver, share };
}

async function workspaceFile(name = '资料/report.txt', root = join(base, 'workspace')) {
  const parts = name.split('/');
  const file = join(root, ...parts);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, 'external file');
  const folder = await lstat(root, { bigint: true });
  const info = await lstat(file, { bigint: true });
  const workspace = {
    root,
    dev: String(folder.dev),
    ino: String(folder.ino),
    fileDev: String(info.dev),
    fileIno: String(info.ino),
    size: String(info.size),
    mtimeNs: String(info.mtimeNs),
    ctimeNs: String(info.ctimeNs)
  };
  return { file, target: { workspace, parts } };
}

it.each(['open', 'reveal', 'share'] as const)(
  'confirms and hands the original external workspace file to %s only after commit',
  async (action) => {
    const { handlers, delivery, deliver, share } = fileDelivery();
    const { file, target } = await workspaceFile();
    const handler = { open: host.openDocument, reveal: host.reveal, share }[action];
    handlers.confirm.mockResolvedValueOnce(false);
    await expect(deliver({ ...target, action })).resolves.toEqual({ status: 'cancelled' });
    expect(handlers.confirm).toHaveBeenCalledWith(action, file);
    const commit = await delivery.prepare({ ...target, action }, () => true);
    expect(handler).not.toHaveBeenCalled();
    await expect(commit!()).resolves.toEqual({
      status: action === 'reveal' ? 'revealed' : 'opened'
    });
    expect(handler).toHaveBeenCalledExactlyOnceWith(file);
    expect(handlers.chooseDestination).not.toHaveBeenCalled();
  }
);

it('hands off only a verified project under the default workspace in a private data root', async () => {
  selected = join(base, '.keeco');
  const { deliver, handlers } = fileDelivery();
  const workspaces = join(selected, 'workspaces');
  const project = join(workspaces, '项目 A');
  const { file, target } = await workspaceFile('资料/report.txt', project);
  await expect(deliver({ ...target, action: 'open' })).resolves.toEqual({ status: 'opened' });
  expect(host.openDocument).toHaveBeenCalledWith(file);
  for (const root of [
    workspaces,
    join(selected, 'private'),
    join(project, '资料'),
    join(workspaces, '.hidden')
  ]) {
    const unsafe = await workspaceFile('secret.txt', root);
    await expect(deliver({ ...unsafe.target, action: 'open' })).rejects.toThrow();
  }
  const secret = await workspaceFile('credentials.txt', project);
  await expect(deliver({ ...secret.target, action: 'open' })).rejects.toThrow();
  expect(handlers.confirm).toHaveBeenCalledTimes(1);
});

it('refuses stale workspace proofs, non-documents, credentials and export before confirmation', async () => {
  const { handlers, deliver } = fileDelivery();
  const { target } = await workspaceFile();
  const { workspace, parts } = target;
  for (const field of ['dev', 'ino', 'fileDev', 'fileIno', 'size', 'mtimeNs', 'ctimeNs']) {
    await expect(
      deliver({ action: 'open', parts, workspace: { ...workspace, [field]: '999999' } })
    ).rejects.toThrow();
  }
  await expect(deliver({ ...target, action: 'export' })).rejects.toThrow();
  for (const name of [
    '.ssh/note.txt',
    'credentials.txt',
    'tool.exe',
    'tool.command',
    'mail.lnk',
    'app.desktop',
    'spoof\u202E.txt'
  ]) {
    const unsafe = await workspaceFile(name);
    await expect(deliver({ ...unsafe.target, action: 'share' })).rejects.toThrow();
  }
  const privateFile = await workspaceFile('private.txt', selected);
  await expect(deliver({ ...privateFile.target, action: 'open' })).rejects.toThrow();
  expect(handlers.confirm).not.toHaveBeenCalled();
  expect(handlers.chooseDestination).not.toHaveBeenCalled();
});

it('allows an external source file to be selected in the file manager without opening it', async () => {
  const { deliver } = fileDelivery();
  const { file, target } = await workspaceFile('src/main.ts');
  await expect(deliver({ ...target, action: 'open' })).rejects.toThrow();
  await expect(deliver({ ...target, action: 'reveal' })).resolves.toEqual({ status: 'revealed' });
  expect(host.reveal).toHaveBeenCalledWith(file);
  expect(host.openDocument).not.toHaveBeenCalled();
});

it('refuses workspace substitution and redirection after confirmation', async () => {
  const { delivery, share } = fileDelivery();
  const { file, target } = await workspaceFile();
  const prepare = () => delivery.prepare({ ...target, action: 'share' }, () => true);
  const commit = await prepare();
  await rename(target.workspace.root, join(base, 'old'));
  await workspaceFile();
  await expect(commit!()).resolves.toEqual({ status: 'changed' });
  await expect(prepare()).rejects.toThrow();
  const updated = await workspaceFile();
  const swap = await delivery.prepare({ ...updated.target, action: 'share' }, () => true);
  await rename(dirname(file), join(base, 'folder'));
  await symlink(
    join(base, 'folder'),
    dirname(file),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  await expect(swap!()).resolves.toEqual({ status: 'changed' });
  expect(share).not.toHaveBeenCalled();
});

it('does not hand off hard links or executable files disguised as documents', async () => {
  const { handlers, deliver } = fileDelivery();
  const { file } = await workspaceFile();
  await link(file, join(base, 'second.txt'));
  const hardLink = await workspaceFile();
  await expect(deliver({ ...hardLink.target, action: 'share' })).rejects.toThrow();
  if (process.platform !== 'win32') {
    const disguised = await workspaceFile('launcher.txt');
    await chmod(disguised.file, 0o755);
    const executable = await workspaceFile('launcher.txt');
    await expect(deliver({ ...executable.target, action: 'open' })).rejects.toThrow();
  }
  expect(handlers.confirm).not.toHaveBeenCalled();
});

it('exports only a new user-selected copy and refuses private or redirected content', async () => {
  const { handlers, deliver } = fileDelivery();
  const parts = ['subfolder', 'note.txt'];
  const copy = () => deliver({ action: 'export', parts });
  handlers.chooseDestination.mockResolvedValueOnce(null);
  await expect(copy()).resolves.toEqual({ status: 'cancelled' });
  handlers.chooseDestination.mockResolvedValueOnce(join(selected, 'forbidden.txt'));
  await expect(copy()).rejects.toThrow('local_path_invalid');
  const contents = Buffer.alloc(600_000, 37);
  await writeFile(join(selected, ...parts), contents);
  await expect(copy()).resolves.toEqual({ status: 'exported' });
  expect(handlers.chooseDestination).toHaveBeenCalledWith('note.txt');
  await writeFile(join(selected, ...parts), 'new version');
  await expect(copy()).resolves.toEqual({ status: 'conflict' });
  expect((await readFile(join(base, 'copy.txt'))).equals(contents)).toBe(true);
  for (const bad of [['.revisions', 'old.txt'], ['..', 'copy.txt'], ['subfolder']])
    await expect(deliver({ action: 'export', parts: bad })).rejects.toThrow();
  expect(handlers.chooseDestination).toHaveBeenCalledTimes(4);
});

it.each(['share', 'export', 'reveal', 'open'] as const)(
  'postpones %s until commit and rechecks the confirmed file',
  async (action) => {
    const { delivery, share } = fileDelivery();
    const parts = ['subfolder', 'note.txt'];
    const commit = await delivery.prepare({ parts, action }, () => true);
    expect(commit).toBeTypeOf('function');
    await writeFile(join(selected, ...parts), 'modified during authorization');
    await expect(commit!()).resolves.toEqual({ status: 'changed' });
    expect(host.reveal).not.toHaveBeenCalled();
    expect(host.openDocument).not.toHaveBeenCalled();
    expect(share).not.toHaveBeenCalled();
    await expect(readFile(join(base, 'copy.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  }
);

it('requires a live confirmation before handoff and never reports sharing as sent', async () => {
  const { handlers, deliver: handoff, share } = fileDelivery();
  const parts = ['subfolder', 'note.txt'];
  const file = join(selected, ...parts);
  let connected = true;
  const deliver = (action: 'share' | 'open' | 'reveal') =>
    handoff({ action, parts }, () => connected);
  expect(managedFileDelivery(handlers).actions()).not.toContain('share');
  await expect(deliver('reveal')).resolves.toEqual({ status: 'revealed' });
  expect(host.reveal).toHaveBeenCalledWith(file);
  handlers.confirm.mockResolvedValueOnce(false);
  await expect(deliver('open')).resolves.toEqual({ status: 'cancelled' });
  expect(host.openDocument).not.toHaveBeenCalled();
  handlers.confirm.mockResolvedValueOnce(false);
  await expect(deliver('share')).resolves.toEqual({ status: 'cancelled' });
  handlers.confirm.mockImplementationOnce(async () => {
    await rename(file, join(selected, 'previous.txt'));
    await writeFile(file, 'replacement');
    return true;
  });
  await expect(deliver('share')).resolves.toEqual({ status: 'changed' });
  handlers.confirm.mockImplementationOnce(async () => {
    await rename(file, join(selected, 'disappeared.txt'));
    return true;
  });
  await expect(deliver('share')).resolves.toEqual({ status: 'changed' });
  await writeFile(file, 'available again');
  handlers.confirm.mockImplementationOnce(async () => {
    connected = false;
    return true;
  });
  await expect(deliver('share')).rejects.toThrow('local_file_unavailable');
  expect(share).not.toHaveBeenCalled();
  connected = true;
  await expect(deliver('share')).resolves.toEqual({ status: 'opened' });
  expect(share).toHaveBeenCalledWith(file);
  await expect(deliver('open')).resolves.toEqual({ status: 'opened' });
  expect(host.openDocument).toHaveBeenCalledWith(file);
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

it('previews bounded bytes without importing or launching the local file', async () => {
  const files = new LocalFiles(host);
  const { token } = (await files.select(selected))!;
  const result = await files.read(token, ['subfolder', 'note.txt']);
  expect(Buffer.from(result.bytes).toString()).toBe('local document');
  expect(result.sizeBytes).toBe(Buffer.byteLength('local document'));
  expect(host.openDocument).not.toHaveBeenCalled();
  await symlink(base, join(selected, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  await expect(files.read(token, ['link', 'chosen', 'subfolder', 'note.txt'])).rejects.toThrow(
    'local_path_link'
  );
  await expect(files.read(token, ['..', 'note.txt'])).rejects.toThrow('local_path_invalid');
  await truncate(join(selected, 'subfolder', 'note.txt'), 30 * 1024 * 1024 + 1);
  await expect(files.read(token, ['subfolder', 'note.txt'])).rejects.toThrow(
    'local_file_too_large'
  );
  files.close(token);
  await expect(files.read(token, ['subfolder', 'note.txt'])).rejects.toThrow(
    'local_folder_changed'
  );
});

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
  ['linux', [], true],
  ['freebsd', [], false]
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
      await bridge!.localFiles!.read!('token', ['note.txt']);
      expect(invoke).toHaveBeenCalledWith(HOST_IPC.readLocalFile, 'token', ['note.txt']);
      expect(bridge!.localFiles!.supportsDocumentOpen).toBe(platform === 'darwin');
      expect(bridge!.localFiles!).not.toHaveProperty('share');
      expect(bridge!.localFiles!).not.toHaveProperty('export');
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
  expect(first.entries.find((entry) => entry.kind !== 'directory')).toMatchObject({
    sizeBytes: expect.any(Number),
    modifiedAt: expect.any(String)
  });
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

import {
  link,
  lstat,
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
import { basename, dirname, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { desktopOriginalFileSchema, type DesktopLocalFiles } from '@keeco/contracts';
import { desktopOriginalChunkBytes } from '@keeco/contracts/desktop-host';
import { HostKeyProvider } from '../apps/api/src/host-key-provider.js';
import { HostControlSession } from '../apps/desktop/src/control-core.js';
import { FileSelections } from '../apps/desktop/src/file-selections.js';
import { registerLocalFiles } from '../apps/desktop/src/local-files-ipc.js';
import { CONTROL_MAX_LINE_BYTES, HOST_IPC } from '../apps/desktop/src/protocol.js';
import { createSenderGuard } from '../apps/desktop/src/window-security.js';

const native = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, input: unknown) => Promise<{ token: string }>>(),
  showMessageBox: vi.fn(async () => ({ response: 1 }))
}));
vi.mock('electron', () => ({
  app: {},
  ipcMain: { handle: native.handlers.set.bind(native.handlers) },
  dialog: { showMessageBox: native.showMessageBox }
}));

let base: string;
let file: { path: string; name: string; size: number; lastModified: number };
let selections: FileSelections;
const host = {
  dataRoot: '',
  privateRoots: [] as string[],
  active: vi.fn(() => true),
  confirm: vi.fn(async (_path: string) => true)
};
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'keeco-original-')));
  const path = join(base, '会话原件.txt');
  await writeFile(path, 'selected');
  const info = await lstat(path, { bigint: true });
  file = {
    path,
    name: basename(path),
    size: Number(info.size),
    lastModified: Number(info.mtimeMs)
  };
  await mkdir(join(base, 'private-data'));
  host.privateRoots = [join(base, 'private-data')];
  host.dataRoot = join(base, 'private-data', '.keeco');
  await mkdir(host.dataRoot);
  selections = new FileSelections();
});
afterEach(async () => {
  native.handlers.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await rm(base, { recursive: true, force: true });
});

it('accepts only a browser File and sends the native path privately to the main process', async () => {
  const disk = new File(['selected'], file.name, { lastModified: file.lastModified });
  const memory = new File(['clipboard'], 'paste.txt');
  const frame = { parent: null, url: 'http://127.0.0.1:43210/' };
  const window = {
    isDestroyed: () => false,
    webContents: { mainFrame: frame, isDestroyed: () => false, isCrashed: () => false }
  };
  const owner = () => window as unknown as ReturnType<Parameters<typeof registerLocalFiles>[2]>;
  registerLocalFiles(
    createSenderGuard(owner, () => 'http://127.0.0.1:43210'),
    () => undefined,
    owner,
    () => 'zh-CN',
    {
      selections,
      available: () => true,
      dataRoot: () => host.dataRoot,
      privateRoots: () => host.privateRoots
    }
  );
  const invoke = vi.fn((channel: string, input: unknown) =>
    native.handlers.get(channel)!({ sender: window.webContents, senderFrame: frame }, input)
  );
  let bridge!: DesktopLocalFiles;
  runInNewContext(await readFile('apps/desktop/src/preload.cjs', 'utf8'), {
    process: { platform: process.platform, isMainFrame: true },
    location: new URL('http://127.0.0.1:43210/'),
    require: () => ({
      contextBridge: {
        exposeInMainWorld: (_name: string, api: { localFiles: DesktopLocalFiles }) => {
          bridge = api.localFiles;
        }
      },
      ipcRenderer: { invoke },
      webUtils: {
        getPathForFile(value: File) {
          if (value === disk) return file.path;
          if (value === memory) return '';
          throw new TypeError('invalid File');
        }
      }
    })
  });
  await expect(bridge.authorizeOriginal!(file.path as unknown as File)).rejects.toThrow();
  expect(await bridge.authorizeOriginal!(memory)).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
  const result = await bridge.authorizeOriginal!(disk);
  expect(invoke).toHaveBeenCalledWith(HOST_IPC.authorizeOriginal, file);
  expect(result).toEqual({ token: expect.stringMatching(/^fsel_[a-f0-9]{32}$/) });
  const provider = new HostKeyProvider({ transport: await control(selections) });
  expect(await provider.resolveOriginalFile(result!.token)).toMatchObject({ pending: true });
  expect(native.showMessageBox).not.toHaveBeenCalled();
  expect(await provider.confirmOriginalFile(result!.token)).toMatchObject({ path: file.path });
  expect(native.showMessageBox).toHaveBeenCalledWith(
    window,
    expect.objectContaining({
      detail: expect.stringContaining(file.path),
      defaultId: 0,
      cancelId: 0
    })
  );
  native.showMessageBox.mockResolvedValueOnce({ response: 0 });
  const denied = (await bridge.authorizeOriginal!(disk))!;
  await provider.resolveOriginalFile(denied.token);
  expect(await provider.confirmOriginalFile(denied.token)).toBeNull();
  expect(await provider.confirmOriginalFile(denied.token)).toBeNull();
  native.showMessageBox.mockImplementationOnce(async () => {
    frame.url = 'https://example.org/';
    return { response: 1 };
  });
  const stale = (await bridge.authorizeOriginal!(disk))!;
  await provider.resolveOriginalFile(stale.token);
  expect(await provider.confirmOriginalFile(stale.token)).toBeNull();
  expect(selections.resolve(result!.token)).toBeNull();
  await expect(bridge.authorizeOriginal!(disk)).rejects.toThrow('host_ipc_denied');
});

async function control(files: FileSelections) {
  const nonce = 'a'.repeat(32);
  const channel = new HostControlSession({
    nonce,
    files,
    hostInfo: {
      appVersion: 'test',
      platform: process.platform,
      arch: process.arch,
      packaged: false,
      protocol: 1
    },
    vault: { status: vi.fn(), list: vi.fn(), get: vi.fn(), put: vi.fn(), remove: vi.fn() }
  });
  const request = async (op: string, data: Record<string, unknown>) => {
    const { reply } = await channel.handleLine(
      JSON.stringify({ v: 1, id: 'request', op, ...data })
    );
    expect(Buffer.byteLength(reply!)).toBeLessThan(CONTROL_MAX_LINE_BYTES);
    const response = JSON.parse(reply!);
    if (!response.ok) throw new Error(response.error.code);
    return response.result;
  };
  await request('hello', { nonce });
  return { request, close: async () => channel.close() };
}

it('exchanges a selection for pending metadata once before a separate one-use confirmation', async () => {
  const { request } = await control(selections);
  const proof = await selections.authorize(file, host);
  expect(await request('file.confirmOriginal', proof)).toBeNull();
  const granted = desktopOriginalFileSchema.parse(await request('file.resolve', proof));
  const info = await lstat(file.path, { bigint: true });
  const parent = await lstat(dirname(file.path), { bigint: true });
  expect(granted).toEqual({
    name: file.name,
    path: file.path,
    parent: { dev: String(parent.dev), ino: String(parent.ino) },
    pending: true,
    original: {
      dev: String(info.dev),
      ino: String(info.ino),
      size: String(info.size),
      ctimeNs: String(info.ctimeNs),
      mtimeNs: String(info.mtimeNs)
    }
  });
  expect(await request('file.resolve', proof)).toBeNull();
  expect(await request('file.refreshOriginal', { file: granted })).toBeNull();
  await expect(request('file.readOriginalChunk', { file: granted, offset: 0 })).rejects.toThrow(
    'original_file_unavailable'
  );
  expect(host.confirm).not.toHaveBeenCalled();
  expect(await request('file.confirmOriginal', proof)).toEqual({ ...granted, pending: undefined });
  expect(await request('file.confirmOriginal', proof)).toBeNull();
  expect(host.confirm).toHaveBeenCalledOnce();
  const legacy = await request('file.resolve', { token: selections.add(file.path) });
  expect(desktopOriginalFileSchema.safeParse(legacy).success).toBe(false);
});

it('opens a sealed MAS grant per chunk after restart and releases access on every exit', async () => {
  const content = Buffer.alloc(desktopOriginalChunkBytes + 5, 129);
  const folder = join(base, 'selected');
  await mkdir(folder);
  file.path = join(folder, file.name);
  await writeFile(file.path, content);
  file.size = content.length;
  file.lastModified = Number((await lstat(file.path, { bigint: true })).mtimeMs);
  const close = vi.fn();
  const scope = vi.fn(async (_path: string) => 'os-bookmark');
  const receipts = new Map<string, string>();
  const storage = {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((text: string) => {
      const key = 'sealed-' + receipts.size;
      receipts.set(key, text);
      return Buffer.from(key);
    }),
    decryptString: (data: Buffer) => {
      return receipts.get(data.toString())!;
    }
  };
  const scoped = { storage, roots: () => host, startAccess: vi.fn((_bookmark: string) => close) };
  const original = new FileSelections(scoped);
  const issuer = new HostKeyProvider({ transport: await control(original) });
  scope.mockRejectedValueOnce(new Error('local_file_denied'));
  const denied = await original.authorize(file, { ...host, scope });
  await issuer.resolveOriginalFile(denied.token);
  expect(scope).not.toHaveBeenCalled();
  expect(await issuer.confirmOriginalFile(denied.token)).toBeNull();
  expect(storage.encryptString).not.toHaveBeenCalled();
  const { token } = await original.authorize(file, { ...host, scope });
  const pending = await issuer.resolveOriginalFile(token);
  expect(pending?.pending).toBe(true);
  expect(pending?.scopedGrant).toBeUndefined();
  const proof = desktopOriginalFileSchema.parse(await issuer.confirmOriginalFile(token));
  expect(scope).toHaveBeenCalledWith(file.path);
  expect(scoped.startAccess).toHaveBeenCalledWith('os-bookmark');
  expect(close).toHaveBeenCalledOnce();
  expect(proof.scopedGrant).toBe(Buffer.from('sealed-0').toString('base64url'));
  expect(JSON.stringify(proof)).not.toContain('os-bookmark');
  const reader = new HostKeyProvider({ transport: await control(new FileSelections(scoped)) });
  const first = await reader.readOriginalChunk(proof, 0);
  const last = await reader.readOriginalChunk(proof, first.length);
  expect(first.length).toBe(desktopOriginalChunkBytes);
  expect(Buffer.concat([first, last]).equals(content)).toBe(true);
  expect(close).toHaveBeenCalledTimes(3);
  await expect(reader.readOriginalChunk(proof, file.size)).rejects.toThrow();
  await expect(reader.readOriginalChunk({ ...proof, name: 'another.txt' }, 0)).rejects.toThrow(
    'original_file_unavailable'
  );
  expect(scoped.startAccess).toHaveBeenCalledTimes(3);
  const replacement = join(folder, 'replacement.txt');
  await writeFile(replacement, 'replaced');
  await rename(replacement, file.path);
  await expect(reader.readOriginalChunk(proof, 0)).rejects.toThrow('original_file_unavailable');
  const current = desktopOriginalFileSchema.parse(await reader.refreshOriginalFile(proof));
  expect(current.original.size).toBe('8');
  expect(Buffer.from(await reader.readOriginalChunk(current, 0)).toString()).toBe('replaced');
  await rename(folder, join(base, 'previous'));
  await mkdir(folder);
  await writeFile(file.path, 'wrong folder');
  expect(await reader.refreshOriginalFile(current)).toBeNull();
  expect(scope).toHaveBeenCalledTimes(2);
  expect(host.confirm).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(scoped.startAccess.mock.calls.length);
  const invalidReader = new HostKeyProvider({
    transport: { request: async () => ({ offset: 0, data: 'YQ==' }), close: vi.fn() }
  });
  await expect(invalidReader.readOriginalChunk(proof, 0)).rejects.toThrow('Invalid original file');
});

it('rejects stale callers and expired tokens', async () => {
  const other = await selections.authorize(file, host);
  host.active.mockReturnValueOnce(false);
  expect(selections.resolve(other.token)).toBeNull();
  const expired = await selections.authorize(file, host);
  const waiting = await selections.authorize(file, host);
  selections.resolve(waiting.token);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60001);
  expect(selections.resolve(expired.token)).toBeNull();
  expect(await selections.confirmOriginalFile(waiting.token, () => true)).toBeNull();
  expect(host.confirm).not.toHaveBeenCalled();
});

it('tracks the selected path when the file changes before or during authorization', async () => {
  await writeFile(file.path, 'edited before selection reached the host');
  host.confirm.mockImplementationOnce(async () => {
    await writeFile(file.path, 'changed');
    return true;
  });
  const changed = await selections.authorize(file, host);
  expect(selections.resolve(changed.token)?.original?.size).toBe('40');
  expect(await selections.confirmOriginalFile(changed.token, () => true)).toMatchObject({
    path: file.path,
    original: { size: '7' }
  });
});

it('does not prompt for credentials, private host storage, linked files or directories', async () => {
  for (const path of [
    join(base, '.env.local'),
    join(base, 'credentials.json'),
    join(host.privateRoots[0]!, 'db')
  ]) {
    await writeFile(path, 'selected');
    await expect(
      selections.authorize({ ...file, path, name: basename(path) }, host)
    ).rejects.toThrow('local_path_invalid');
  }
  const alias = join(base, 'alias');
  await symlink(host.privateRoots[0]!, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await expect(
    selections.authorize({ ...file, path: join(alias, 'db'), name: 'db' }, host)
  ).rejects.toThrow('local_path_invalid');
  await expect(
    selections.authorize({ ...file, path: base, name: basename(base) }, host)
  ).rejects.toThrow('local_path_invalid');
  await link(file.path, join(base, 'other.txt'));
  await expect(selections.authorize(file, host)).rejects.toThrow('local_path_invalid');
  expect(host.confirm).not.toHaveBeenCalled();
});

it('admits visible project files and artifacts inside the data root without granting private storage', async () => {
  for (const relative of [
    'workspaces/项目 1/src/notes.txt',
    'artifacts/report.pdf',
    'artifacts/.revisions/report.pdf',
    'workspaces/项目 1/.env',
    'workspaces/项目 1/credentials.json',
    'workspaces/not-a-project.txt',
    'vault/key.bin'
  ]) {
    const path = join(host.dataRoot, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'selected');
    const stats = await lstat(path, { bigint: true });
    const result = selections.authorize(
      { ...file, path, name: basename(path), lastModified: Number(stats.mtimeMs) },
      host
    );
    if (relative.endsWith('notes.txt') || relative === 'artifacts/report.pdf') {
      expect(selections.resolve((await result).token)?.path).toBe(path);
    } else await expect(result).rejects.toThrow('local_path_invalid');
  }
  expect(host.confirm).not.toHaveBeenCalled();
});

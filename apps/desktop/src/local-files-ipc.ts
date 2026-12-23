import { app, dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { desktopText, type DesktopLanguage } from './localization.js';
import type { LocalFiles } from './local-files.js';
import type { FileSelections } from './file-selections.js';
import { HOST_IPC } from './protocol.js';

export function registerLocalFiles(
  guard: (event: IpcMainInvokeEvent) => boolean,
  service: () => LocalFiles | undefined,
  window: () => BrowserWindow | null,
  language: () => DesktopLanguage,
  originals: {
    selections: FileSelections;
    dataRoot(): string;
    privateRoots(): string[];
    available(): boolean;
  }
) {
  ipcMain.handle(HOST_IPC.authorizeOriginal, async (event, input: unknown) => {
    const owner = window();
    const frame = event.senderFrame;
    if (!owner || !frame || !guard(event) || !originals.available())
      throw new Error('host_ipc_denied');
    const origin = new URL(frame.url).origin;
    const active = () =>
      originals.available() &&
      window() === owner &&
      !owner.isDestroyed() &&
      !owner.webContents.isDestroyed() &&
      !owner.webContents.isCrashed() &&
      owner.webContents.mainFrame === frame &&
      guard(event) &&
      new URL(frame.url).origin === origin;
    const accessDetails = () =>
      desktopText(
        '当前本机账号将保留对这个路径的只读权限。会话会读取这里的最新文件，包括保存后替换的内容。KeeCo 不会复制原件，也不会获得同一文件夹中其他文件的权限。',
        language()
      );
    try {
      return await originals.selections.authorize(input, {
        active,
        dataRoot: originals.dataRoot(),
        privateRoots: originals.privateRoots(),
        confirm: async (path) => {
          const result = await dialog.showMessageBox(owner, {
            type: 'question',
            message: desktopText('允许 KeeCo 只读引用这份原文件？', language()),
            detail: path + '\n\n' + accessDetails(),
            buttons: [desktopText('取消', language()), desktopText('允许读取', language())],
            defaultId: 0,
            cancelId: 0
          });
          return result.response === 1;
        },
        ...(process.mas && {
          scope: async (path: string) => {
            const picked = await dialog.showOpenDialog(owner, {
              title: desktopText('请再次选择同一份文件以授权读取', language()),
              message:
                desktopText('请再次选择同一份文件以授权读取', language()) + '\n' + accessDetails(),
              buttonLabel: desktopText('允许读取', language()),
              defaultPath: path,
              properties: ['openFile', 'noResolveAliases'],
              securityScopedBookmarks: true
            });
            const bookmark = picked.bookmarks?.[0];
            if (
              !active() ||
              picked.canceled ||
              !bookmark ||
              picked.filePaths[0]?.normalize('NFC') !== path.normalize('NFC')
            )
              throw new Error('local_file_denied');
            return bookmark;
          }
        })
      });
    } catch (error) {
      if (
        error instanceof Error &&
        /^local_(file_changed|file_denied|path_invalid)$/.test(error.message)
      )
        throw error;
      throw new Error('local_files_unavailable', { cause: error });
    }
  });
  let busy = false;
  let confirmCaller: (() => boolean) | undefined;
  function handle<Args extends unknown[], Result>(
    channel: string,
    action: (files: LocalFiles, ...args: Args) => Promise<Result> | Result
  ) {
    const exclusive =
      channel === HOST_IPC.chooseLocalFolder ||
      channel === HOST_IPC.trustLocalFolder ||
      channel === HOST_IPC.createLocalFolder;
    ipcMain.handle(channel, async (event, ...args: Args) => {
      const files = service();
      if (!guard(event) || !files) throw new Error('host_ipc_denied');
      if (exclusive && busy) throw new Error('local_files_busy');
      if (exclusive) {
        busy = true;
        confirmCaller = () => guard(event) && service() === files;
      }
      try {
        const result = await action(files, ...args);
        if (!guard(event)) {
          if (
            channel === HOST_IPC.chooseLocalFolder &&
            result &&
            typeof result === 'object' &&
            'token' in result &&
            typeof result.token === 'string'
          ) {
            files.close(result.token);
          }
          throw new Error('host_ipc_denied');
        }
        return result;
      } catch (error) {
        if (
          channel === HOST_IPC.createLocalFolder &&
          (error as NodeJS.ErrnoException)?.code === 'EEXIST'
        )
          throw new Error('local_name_exists', { cause: error });
        // OS errors include absolute host paths.
        if (
          error instanceof Error &&
          /^local_(folder_changed|path_link|open_failed|file_too_large|file_changed)$/.test(
            error.message
          )
        )
          throw error;
        throw new Error('local_files_unavailable', { cause: error });
      } finally {
        if (exclusive) {
          busy = false;
          confirmCaller = undefined;
        }
      }
    });
  }
  handle(HOST_IPC.chooseLocalFolder, async (files) => {
    const parent = window();
    if (!parent) return null;
    const result = await dialog.showOpenDialog(parent, {
      title: desktopText('打开本机文件夹', language()),
      properties: ['openDirectory'],
      securityScopedBookmarks: process.mas === true
    });
    const selected = result.filePaths[0];
    if (result.canceled || !selected) return null;
    const bookmark = result.bookmarks?.[0];
    if (process.mas && !bookmark) throw new Error('local_files_unavailable');
    const stop = bookmark ? app.startAccessingSecurityScopedResource(bookmark) : undefined;
    return files.select(selected, stop ? () => stop() : undefined);
  });
  handle(HOST_IPC.listLocalFolder, (files, token: string, parts: string[]) =>
    files.list(token, parts)
  );
  handle(
    HOST_IPC.listLocalFolderPage,
    (files, token: string, parts: string[], cursor?: Parameters<LocalFiles['listPage']>[2]) =>
      files.listPage(token, parts, cursor)
  );
  handle(HOST_IPC.trustLocalFolder, (files, token: string, trusted: boolean) => {
    if (typeof trusted !== 'boolean') throw new Error('invalid_trust');
    return files.setTrust(token, trusted);
  });
  handle(HOST_IPC.openLocalFile, (files, token: string, parts: string[]) =>
    files.open(token, parts)
  );
  handle(HOST_IPC.revealLocalFolder, (files, token: string, parts: string[]) =>
    files.revealFolder(token, parts)
  );
  handle(HOST_IPC.createLocalFolder, (files, token: string, parts: string[], name: string) =>
    files.createFolder(token, parts, name, async (path) => {
      const parent = window();
      if (!parent) return false;
      const result = await dialog.showMessageBox(parent, {
        type: 'question',
        message: desktopText('在此位置新建文件夹？', language()),
        detail: path,
        buttons: [desktopText('取消', language()), desktopText('新建文件夹', language())],
        defaultId: 1,
        cancelId: 0
      });
      return result.response === 1 && window() === parent && confirmCaller?.() === true;
    })
  );
  handle(HOST_IPC.readLocalFile, (files, token: string, parts: string[]) =>
    files.read(token, parts)
  );
  // Releasing a handle must also work during an outstanding list or dialog.
  ipcMain.handle(HOST_IPC.closeLocalFolder, (event, token: unknown) => {
    if (!guard(event) || typeof token !== 'string') throw new Error('host_ipc_denied');
    service()?.close(token);
  });
}

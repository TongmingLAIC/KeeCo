/* global process */
/**
 * Sandboxed preload bridge.
 *
 * This file is intentionally CommonJS (`.cjs`): Electron requires CommonJS
 * preload scripts while `sandbox: true`, and ESM preloads are not available in
 * the sandboxed renderer. The build copies it next to `main.js`; it is not
 * compiled by tsc.
 *
 * The bridge is deliberately tiny: status reads, native menu navigation, a data-root picker, revealing
 * the data root, file-selection tokens and browsing a user-selected folder.
 * The renderer cannot invoke generic IPC, run commands or supply an absolute host path.
 */
'use strict';

// The sandboxed preload has no module loader: CommonJS `require` is the only
// way to reach `electron`, and the `require` free variable is the sandbox's
// own, not Node's. Both rules are therefore disabled for this one line.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = Object.freeze({
  acquireCaptureWakeLock: 'keeco-host:acquire-capture-wake-lock',
  releaseCaptureWakeLock: 'keeco-host:release-capture-wake-lock',
  getLanguage: 'keeco-host:get-language',
  setLanguage: 'keeco-host:set-language',
  getUpdate: 'keeco-host:get-update',
  checkUpdate: 'keeco-host:check-update',
  downloadUpdate: 'keeco-host:download-update',
  installUpdate: 'keeco-host:install-update',
  updateChanged: 'keeco-host:update-changed',
  getStatus: 'keeco-host:get-status',
  getPerformance: 'keeco-host:get-performance',
  getWindowActivity: 'keeco-host:get-window-activity',
  windowActivityChanged: 'keeco-host:window-activity-changed',
  getCacheStorage: 'keeco-host:get-cache-storage',
  clearCaches: 'keeco-host:clear-caches',
  statusChanged: 'keeco-host:status-changed',
  navigate: 'keeco-host:navigate',
  menuReady: 'keeco-host:menu-ready',
  chooseDataRoot: 'keeco-host:choose-data-root',
  revealDataRoot: 'keeco-host:reveal-data-root',
  chooseLocalFolder: 'keeco-host:choose-local-folder',
  listLocalFolder: 'keeco-host:list-local-folder',
  listLocalFolderPage: 'keeco-host:list-local-folder-page',
  trustLocalFolder: 'keeco-host:trust-local-folder',
  openLocalFile: 'keeco-host:open-local-file',
  createLocalFolder: 'keeco-host:create-local-folder',
  revealLocalFolder: 'keeco-host:reveal-local-folder',
  readLocalFile: 'keeco-host:read-local-file',
  closeLocalFolder: 'keeco-host:close-local-folder',
  pickFiles: 'keeco-host:pick-files'
});

function sanitizePickOptions(options) {
  if (options === null || typeof options !== 'object') return {};
  const result = {};
  if (typeof options.multiple === 'boolean') result.multiple = options.multiple;
  if (Array.isArray(options.accept)) {
    result.accept = options.accept
      .filter((entry) => typeof entry === 'string' && /^[A-Za-z0-9]{1,10}$/.test(entry))
      .slice(0, 16);
  }
  return result;
}

const localFiles = {
  ...(process.platform === 'darwin'
    ? {
        read: (token, parts) => ipcRenderer.invoke(CHANNELS.readLocalFile, token, parts),
        createFolder: (token, parts, name) =>
          ipcRenderer.invoke(CHANNELS.createLocalFolder, token, parts, name)
      }
    : {}),
  revealFolder: (token, parts) => ipcRenderer.invoke(CHANNELS.revealLocalFolder, token, parts),
  supportsDocumentOpen: process.platform === 'darwin',
  listPage: (token, parts, cursor) =>
    ipcRenderer.invoke(CHANNELS.listLocalFolderPage, token, parts, cursor),
  choose: () => ipcRenderer.invoke(CHANNELS.chooseLocalFolder),
  list: (token, parts) => ipcRenderer.invoke(CHANNELS.listLocalFolder, token, parts),
  setTrust: (token, trusted) => ipcRenderer.invoke(CHANNELS.trustLocalFolder, token, trusted),
  open: (token, parts) => ipcRenderer.invoke(CHANNELS.openLocalFile, token, parts),
  close: (token) => ipcRenderer.invoke(CHANNELS.closeLocalFolder, token)
};

const api = {
  ...(['darwin', 'win32'].includes(process.platform) ? { localFiles } : {}),
  getLanguage: () => ipcRenderer.invoke(CHANNELS.getLanguage),
  setLanguage: (language) => {
    if (language !== 'zh-CN' && language !== 'en-US')
      return Promise.reject(new Error('invalid_language'));
    return ipcRenderer.invoke(CHANNELS.setLanguage, language);
  },
  getUpdate: () => ipcRenderer.invoke(CHANNELS.getUpdate),
  checkUpdate: () => ipcRenderer.invoke(CHANNELS.checkUpdate),
  downloadUpdate: () => ipcRenderer.invoke(CHANNELS.downloadUpdate),
  installUpdate: () => ipcRenderer.invoke(CHANNELS.installUpdate),
  onUpdate: (listener) => {
    if (typeof listener !== 'function') return () => {};
    const wrapped = (_event, state) => listener(state);
    ipcRenderer.on(CHANNELS.updateChanged, wrapped);
    return () => ipcRenderer.removeListener(CHANNELS.updateChanged, wrapped);
  },
  version: 1,
  onNavigate: (listener) => {
    if (typeof listener !== 'function') return () => {};
    const wrapped = (_event, path) => {
      if (typeof path === 'string') listener(path);
    };
    ipcRenderer.on(CHANNELS.navigate, wrapped);
    ipcRenderer.send(CHANNELS.menuReady, true);
    return () => {
      ipcRenderer.removeListener(CHANNELS.navigate, wrapped);
      ipcRenderer.send(CHANNELS.menuReady, false);
    };
  },
  getWindowActivity: () => ipcRenderer.invoke(CHANNELS.getWindowActivity),
  onWindowActivity: (listener) => {
    if (typeof listener !== 'function') return () => {};
    const wrapped = (_event, state) => listener(state);
    ipcRenderer.on(CHANNELS.windowActivityChanged, wrapped);
    return () => ipcRenderer.removeListener(CHANNELS.windowActivityChanged, wrapped);
  },
  getPerformance: () => ipcRenderer.invoke(CHANNELS.getPerformance),
  getCacheStorage: () => ipcRenderer.invoke(CHANNELS.getCacheStorage),
  clearCaches: () => ipcRenderer.invoke(CHANNELS.clearCaches),
  acquireCaptureWakeLock: () => ipcRenderer.invoke(CHANNELS.acquireCaptureWakeLock),
  releaseCaptureWakeLock: (id) => {
    if (!Number.isSafeInteger(id) || id < 0)
      return Promise.reject(new Error('invalid_capture_lock'));
    return ipcRenderer.invoke(CHANNELS.releaseCaptureWakeLock, id);
  },
  getStatus: () => ipcRenderer.invoke(CHANNELS.getStatus),
  onStatus: (listener) => {
    if (typeof listener !== 'function') return () => {};
    const wrapped = (_event, status) => {
      try {
        listener(status);
      } catch {
        // Renderer listener failures must not break the host bridge.
      }
    };
    ipcRenderer.on(CHANNELS.statusChanged, wrapped);
    return () => {
      ipcRenderer.removeListener(CHANNELS.statusChanged, wrapped);
    };
  },
  chooseDataRoot: () => ipcRenderer.invoke(CHANNELS.chooseDataRoot),
  revealDataRoot: () => ipcRenderer.invoke(CHANNELS.revealDataRoot),
  pickFiles: (options) => ipcRenderer.invoke(CHANNELS.pickFiles, sanitizePickOptions(options))
};

contextBridge.exposeInMainWorld('keecoHost', Object.freeze(api));

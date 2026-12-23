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
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const CHANNELS = Object.freeze({
  startupAction: 'keeco-host:startup-action',
  startupProgress: 'keeco-host:startup-progress',
  setStartupDark: 'keeco-host:set-startup-dark',
  nativeBrowserPages: 'keeco-host:native-browser-pages',
  nativeBrowserPagesChanged: 'keeco-host:native-browser-pages-changed',
  nativeBrowserPresent: 'keeco-host:native-browser-present',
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
  focusWindow: 'keeco-host:focus-window',
  setCompanion: 'keeco-host:set-companion',
  companionIntent: 'keeco-host:companion-intent',
  windowActivityChanged: 'keeco-host:window-activity-changed',
  getCacheStorage: 'keeco-host:get-cache-storage',
  clearCaches: 'keeco-host:clear-caches',
  statusChanged: 'keeco-host:status-changed',
  navigate: 'keeco-host:navigate',
  menuReady: 'keeco-host:menu-ready',
  chooseDataRoot: 'keeco-host:choose-data-root',
  revealDataRoot: 'keeco-host:reveal-data-root',
  chooseLocalFolder: 'keeco-host:choose-local-folder',
  authorizeOriginal: 'keeco-host:authorize-original',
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
  authorizeOriginal: async (file) => {
    const path = webUtils.getPathForFile(file);
    if (path === '') return null;
    const { name, size, lastModified } = file;
    const result = await ipcRenderer.invoke(CHANNELS.authorizeOriginal, {
      path,
      name,
      size,
      lastModified
    });
    if (typeof result?.token !== 'string' || !/^fsel_[a-f0-9]{32}$/.test(result.token))
      throw new Error('local_files_unavailable');
    return { token: result.token };
  },
  read: (token, parts) => ipcRenderer.invoke(CHANNELS.readLocalFile, token, parts),
  ...(process.platform === 'darwin'
    ? {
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
  nativeBrowser: Object.freeze({
    kind: 'webview',
    pages: () => ipcRenderer.invoke(CHANNELS.nativeBrowserPages),
    onPages: (listener) => {
      if (typeof listener !== 'function') return () => {};
      const wrapped = (_event, pages) => listener(pages);
      ipcRenderer.on(CHANNELS.nativeBrowserPagesChanged, wrapped);
      return () => ipcRenderer.removeListener(CHANNELS.nativeBrowserPagesChanged, wrapped);
    },
    present: (input) => ipcRenderer.invoke(CHANNELS.nativeBrowserPresent, input)
  }),
  ...(['darwin', 'win32', 'linux'].includes(process.platform) ? { localFiles } : {}),
  setStartupDark: (dark) => {
    if (typeof dark !== 'boolean') return Promise.reject(new Error('invalid_theme'));
    return ipcRenderer.invoke(CHANNELS.setStartupDark, dark);
  },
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
  focusWindow: () => ipcRenderer.invoke(CHANNELS.focusWindow),
  setCompanion: (snapshot) => ipcRenderer.invoke(CHANNELS.setCompanion, snapshot),
  onCompanionIntent: (listener) => {
    if (typeof listener !== 'function') return () => {};
    const wrapped = (_event, intent) => listener(intent);
    ipcRenderer.on(CHANNELS.companionIntent, wrapped);
    return () => ipcRenderer.removeListener(CHANNELS.companionIntent, wrapped);
  },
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

if (
  process.isMainFrame &&
  globalThis.location.protocol === 'http:' &&
  globalThis.location.hostname === '127.0.0.1'
) {
  contextBridge.exposeInMainWorld('keecoHost', Object.freeze(api));
}

function bindLogSearch(dialog) {
  const search = dialog.querySelector('input[type="search"]');
  const count = dialog.querySelector('[data-log-matches]');
  const output = dialog.querySelector('pre');
  const arrows = [...dialog.querySelectorAll('[data-log-move]')];
  let positions = [];
  let active = 0;
  const showMatch = () => {
    globalThis.CSS.highlights.delete('startup-match');
    count.hidden = !search.value;
    count.textContent = !search.value
      ? ''
      : positions.length
        ? `${active + 1} / ${positions.length}`
        : count.dataset.noMatch;
    for (const arrow of arrows) arrow.disabled = positions.length < 2;
    if (!positions.length) return;
    const range = globalThis.document.createRange();
    range.setStart(output.firstChild, positions[active]);
    range.setEnd(output.firstChild, positions[active] + search.value.length);
    globalThis.CSS.highlights.set('startup-match', new globalThis.Highlight(range));
    const hit = range.getBoundingClientRect();
    const viewport = output.getBoundingClientRect();
    if (hit.top < viewport.top || hit.bottom > viewport.bottom)
      output.scrollTop += hit.top - viewport.top - output.clientHeight / 2;
  };
  const find = () => {
    const pattern = search.value ? new RegExp(RegExp.escape(search.value), 'giu') : null;
    positions = pattern
      ? Array.from(output.textContent.matchAll(pattern), (match) => match.index)
      : [];
    active = 0;
    showMatch();
  };
  const move = (direction) => {
    if (!positions.length) return;
    active = (active + direction + positions.length) % positions.length;
    showMatch();
  };
  search.addEventListener('input', find);
  for (const arrow of arrows)
    arrow.addEventListener('click', () => move(Number(arrow.dataset.logMove)));
  dialog.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      search.focus();
      search.select();
    } else if (event.target === search && event.key === 'Enter') {
      event.preventDefault();
      move(event.shiftKey ? -1 : 1);
    }
  });
  dialog.addEventListener('close', () => {
    search.value = '';
    find();
    output.textContent = '';
  });
}

if (process.isMainFrame && globalThis.location.protocol === 'data:') {
  globalThis.addEventListener(
    'DOMContentLoaded',
    () => {
      const stage = globalThis.document.querySelector('[data-startup-stage]');
      const track = globalThis.document.querySelector('[data-startup-track]');
      if (stage && track)
        ipcRenderer.on(CHANNELS.startupProgress, (_event, progress) => {
          stage.textContent = progress.label;
          Array.from(track.children).forEach((row, index) => {
            const state =
              index < progress.index ? 'done' : index > progress.index ? 'pending' : 'working';
            row.dataset.state = state;
            if (index === progress.index) row.setAttribute('aria-current', 'step');
            else row.removeAttribute('aria-current');
            row.querySelector('[data-step-state]').textContent = track.dataset[state];
            row.querySelector('[data-step-detail]').textContent =
              index === progress.index ? progress.detail : '';
            row.querySelector('[data-step-time]').textContent = progress.times[index];
          });
        });
      const page = globalThis.document.querySelector('[data-startup-recovery]');
      if (!page) return;
      page.querySelector('h1').focus();
      const dialog = page.querySelector('dialog');
      bindLogSearch(dialog);
      page.addEventListener('click', async (event) => {
        const button = event.target.closest('button[data-startup-action]');
        if (!event.isTrusted || !button || button.hasAttribute('aria-busy')) return;
        const action = button.dataset.startupAction;
        const feedback = button.closest('dialog, main').querySelector('.feedback');
        button.setAttribute('aria-busy', 'true');
        const result = await ipcRenderer.invoke(CHANNELS.startupAction, action).catch(() => false);
        const ok = action === 'log' ? typeof result?.text === 'string' : result === true;
        button.removeAttribute('aria-busy');
        if (action === 'log' && ok) {
          const output = dialog.querySelector('pre');
          output.textContent = result.text;
          dialog.querySelector('[data-log-truncated]').hidden = !result.truncated;
          dialog.querySelector('.feedback').textContent = '';
          button.focus();
          dialog.showModal();
          output.scrollTop = output.scrollHeight;
        }
        if (!ok && action === 'copy') page.querySelector('details').open = true;
        feedback.textContent = ok ? button.dataset.success : button.dataset.failure;
      });
    },
    { once: true }
  );
}

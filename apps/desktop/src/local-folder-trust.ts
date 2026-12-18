import { BrowserWindow } from 'electron';
import { desktopText, type DesktopLanguage } from './localization.js';

export type FolderDecision = 'browse' | 'trust' | 'cancel';

function escapeHtml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** The desktop host owns both the prompt and the decision to grant trust. */
export function confirmLocalFolder(
  parent: BrowserWindow,
  path: string,
  language: DesktopLanguage
): Promise<FolderDecision> {
  const title = desktopText('是否信任此文件夹？', language);
  const cancel = desktopText('取消', language);
  const prompt = new BrowserWindow({
    parent,
    modal: true,
    title,
    width: 448,
    height: 280,
    useContentSize: true,
    frame: false,
    show: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    autoHideMenuBar: true,
    webPreferences: {
      partition: 'keeco-local-folder-trust',
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false
    }
  });
  const detail = desktopText(
    '仅浏览时，可以查看文件名并在系统文件管理器中定位文件。信任后，点击文档会用默认应用打开原文件。选择适用于此文件夹及其子文件夹。',
    language
  );
  const html = `<!doctype html><html lang="${language}"><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <title>${title}</title><style>
    :root { color-scheme: light dark; font: 14px/1.5 system-ui,sans-serif; }
    * { box-sizing: border-box; }
    body { height: 100vh; margin: 0; padding: 20px 24px; display: grid; grid-template-rows: auto minmax(0,1fr) auto; gap: 8px; }
    header,footer { display: flex; align-items: center; gap: 8px; }
    header { justify-content: space-between; }
    h1 { margin: 0; font-size: 17px; } p { margin: 8px 0; }
    main { overflow: auto; }
    .path { overflow-wrap: anywhere; white-space: pre-wrap; margin-top: 0; font-weight: 500; }
    footer { margin-top: auto; padding-top: 8px; justify-content: flex-end; }
    button { font: inherit; color: ButtonText; background: ButtonFace; border: 1px solid GrayText;
      border-radius: 6px; padding: 4px 12px; cursor: pointer; }
    button[data-choice="trust"] { color: #fff; background: #3264d6; border-color: transparent; }
    button[data-choice="trust"]:hover { background: #2a55b8; }
    button:focus-visible { outline: 2px solid Highlight; outline-offset: 2px; }
    .close { border: 0; background: transparent; color: inherit; font-size: 22px; line-height: 1;
      width: 30px; height: 30px; padding: 0; }
    .close:hover { background: ButtonFace; }
    </style><body><header><h1>${title}</h1>
    <button class="close" data-choice="cancel" aria-label="${cancel}" title="${cancel}">×</button></header>
    <main><p class="path" dir="auto">${escapeHtml(path)}</p><p>${detail}</p></main>
    <footer><button data-choice="browse" autofocus>${desktopText('仅浏览', language)}</button>
    <button data-choice="trust">${desktopText('信任此文件夹', language)}</button></footer></body></html>`;
  return new Promise((resolve, reject) => {
    let decision: FolderDecision = 'cancel';
    const dismiss = () => {
      if (!prompt.isDestroyed()) prompt.destroy();
    };
    const source = parent.webContents;
    parent.on('hide', dismiss);
    parent.on('closed', dismiss);
    source.on('did-navigate', dismiss);
    source.on('render-process-gone', dismiss);
    prompt.once('closed', () => {
      parent.off('hide', dismiss);
      parent.off('closed', dismiss);
      source.off('did-navigate', dismiss);
      source.off('render-process-gone', dismiss);
      resolve(decision);
    });
    prompt.webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') {
        event.preventDefault();
        dismiss();
      }
    });
    prompt.webContents.once('render-process-gone', dismiss);
    void prompt
      .loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
      .then(async () => {
        if (prompt.isDestroyed()) return;
        const choice = prompt.webContents.executeJavaScript(`new Promise(resolve => {
        document.addEventListener('click', event => {
          if (event.isTrusted && event.target instanceof HTMLButtonElement)
            resolve(event.target.dataset.choice);
        });
      })`);
        prompt.show();
        const selected: unknown = await choice;
        if (selected === 'browse' || selected === 'trust') decision = selected;
        dismiss();
      })
      .catch((error: unknown) => {
        if (!prompt.isDestroyed()) {
          reject(error);
          dismiss();
        }
      });
  });
}

import { nativeTheme, shell, WebContentsView, type BrowserWindow } from 'electron';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DesktopSettings } from './config-bootstrap.js';
import { startupPosterUrl } from './startup-page.js';
import { readStartupPromotion } from './startup-promotion.js';

// The isolated document has no preload. It can return a choice, never a URL.
// A detached view can defer image.decode() until after its first paint.
const prepare = `document.images[0].complete && document.images[0].naturalWidth > 0 &&
  navigator.onLine && !matchMedia('(forced-colors: active), (prefers-color-scheme: dark)').matches`;
const interact = `new Promise(resolve => {
  const dismiss = () => resolve('dismiss');
  const skip = document.querySelector('.keeco-promo-skip');
  const label = skip.querySelector('span');
  const deadline = performance.now() + 5000;
  const tick = () => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return dismiss();
    label.textContent = Math.ceil(remaining / 1000) + ' s';
    setTimeout(tick, Math.min(remaining, 1000));
  };
  skip.addEventListener('click', event => { if (event.isTrusted) dismiss(); });
  document.querySelector('.keeco-promo-more').addEventListener('click', event => {
    if (event.isTrusted) resolve('more');
  });
  addEventListener('keydown', event => { if (event.key === 'Escape') dismiss(); });
  addEventListener('offline', dismiss);
  matchMedia('(forced-colors: active), (prefers-color-scheme: dark)').addEventListener('change', dismiss);
  tick();
})`;

export function startStartupPoster(
  window: BrowserWindow,
  assets: string,
  platform: string,
  previous: DesktopSettings['startupPromotion'],
  preview: boolean,
  shown: (id: string) => void
): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort();
  const visible = () =>
    !signal.aborted &&
    !window.isDestroyed() &&
    window.isVisible() &&
    !window.isMinimized() &&
    !nativeTheme.shouldUseDarkColors;
  if (!visible()) return cancel;

  let view: WebContentsView | undefined;
  let attached = false;
  let timer = setTimeout(cancel, 1500);
  const portrait = () => {
    const { width, height } = window.getContentBounds();
    return height >= width;
  };
  const tall = portrait();
  const resize = () => {
    if (!visible() || tall !== portrait()) return cancel();
    const { width, height } = window.getContentBounds();
    view?.setBounds({ x: 0, y: 0, width, height });
  };
  const focus = () => {
    if (attached && window.isFocused()) view?.webContents.focus();
  };
  window.once('closed', cancel);
  window.once('hide', cancel);
  window.once('minimize', cancel);
  window.on('resize', resize);
  signal.addEventListener(
    'abort',
    () => {
      clearTimeout(timer);
      window.off('closed', cancel);
      window.off('hide', cancel);
      window.off('minimize', cancel);
      window.off('resize', resize);
      if (!view) return;
      if (attached && !window.isDestroyed()) {
        window.webContents.off('focus', focus);
        window.contentView.removeChildView(view);
        if (window.isFocused() && !window.webContents.isDestroyed()) window.webContents.focus();
      }
      if (!view.webContents.isDestroyed()) view.webContents.close();
      view = undefined;
    },
    { once: true }
  );

  async function present() {
    const product = await readStartupPromotion(assets, platform, previous, { preview });
    if (!product || !visible()) return;
    const [image, styles] = await Promise.all([
      readFile(
        join(assets, 'startup', product.id + (tall ? '-tall.webp' : '-wide.webp')),
        'base64'
      ),
      readFile(join(assets, 'keeco-startup.css'), 'utf8')
    ]);
    if (!image || !styles || !visible()) return;
    view = new WebContentsView({
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
    });
    const contents = view.webContents;
    contents.once('render-process-gone', cancel);
    contents.once('destroyed', cancel);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    resize();
    await contents.loadURL(startupPosterUrl(product.name, image, tall, styles));
    if (!visible() || !(await contents.executeJavaScript(prepare)) || !visible()) return;
    clearTimeout(timer);
    window.contentView.addChildView(view);
    attached = true;
    window.webContents.on('focus', focus);
    focus();
    timer = setTimeout(cancel, 5000);
    shown(product.id);
    const choice: unknown = await contents.executeJavaScript(interact);
    if (!signal.aborted && choice === 'more') {
      cancel();
      await shell.openExternal(product.url);
    }
  }

  // Missing assets and a failed or unresponsive view must not delay startup.
  void present().then(cancel, cancel);
  return cancel;
}

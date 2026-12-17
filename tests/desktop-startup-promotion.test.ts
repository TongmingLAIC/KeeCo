import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { HOST_IPC, type DesktopHostBridge } from '../apps/desktop/src/protocol.js';
import { startupPageUrl } from '../apps/desktop/src/startup-page.js';
import { readStartupPromotion } from '../apps/desktop/src/startup-promotion.js';

it('selects one product id per launch and caps packaged impressions to one per day', async () => {
  const shown = { id: 'compute', shownAt: 1000 };
  const tomorrow = shown.shownAt + 86_400_000;
  expect(await readStartupPromotion('public', 'darwin', undefined)).toBe('klein');
  expect(await readStartupPromotion('public', 'win32', undefined)).toBe('compute');
  expect(await readStartupPromotion('public', 'win32', shown, { now: tomorrow - 1 })).toBeNull();
  expect(await readStartupPromotion('public', 'win32', shown, { now: tomorrow })).toBe('zhiyu');
  expect(await readStartupPromotion('public', 'win32', shown, { now: 1001, preview: true })).toBe(
    'zhiyu'
  );
});

it('leaves the initial document brand-only and lets the workspace request its poster', async () => {
  const url = startupPageUrl('zh-CN', { logo: 'test', controls: '', recoveryStyles: '' }, 'body{}');
  const html = decodeURIComponent(url.slice(url.indexOf(',') + 1));
  expect(html).toContain('keeco-startup-mark');
  expect(html).not.toContain('keeco-promo');
  const invoke = vi.fn(async (channel: string) =>
    channel === HOST_IPC.getStartupPromotion ? 'klein' : undefined
  );
  const exposeInMainWorld = vi.fn();
  runInNewContext(readFileSync('apps/desktop/src/preload.cjs', 'utf8'), {
    process: { isMainFrame: true },
    location: new URL('http://127.0.0.1:43210/'),
    require: () => ({ contextBridge: { exposeInMainWorld }, ipcRenderer: { invoke } })
  });
  const bridge: DesktopHostBridge = exposeInMainWorld.mock.calls[0]![1];
  expect(await bridge.getStartupPromotion!()).toBe('klein');
  await bridge.startupPromotionShown!();
  expect(invoke.mock.calls).toEqual([
    [HOST_IPC.getStartupPromotion],
    [HOST_IPC.startupPromotionShown]
  ]);
});

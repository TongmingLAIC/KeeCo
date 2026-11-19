import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { Menu, screen } from 'electron';
import { desktopCompanionCommandSchema } from '@keeco/contracts';
import { companionAnchor, companionBounds } from '../apps/desktop/src/companion-window-geometry.js';
import { CompanionWindow } from '../apps/desktop/src/companion-window.js';

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  const screen = Object.assign(new EventEmitter(), {
    getCursorScreenPoint: vi.fn(() => ({ x: 0, y: 0 })),
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 800 } }),
    getDisplayNearestPoint: () => screen.getPrimaryDisplay(),
    getDisplayMatching: () => screen.getPrimaryDisplay()
  });
  class BrowserWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      isCrashed: () => false,
      getZoomFactor: vi.fn(() => 1)
    });
    bounds = { x: 0, y: 0, width: 336, height: 156 };
    destroyed = false;
    visible = false;
    showInactive = vi.fn(() => {
      this.visible = true;
      this.emit('show');
    });
    show = vi.fn(() => {
      this.visible = true;
      this.emit('show');
    });
    focus = vi.fn();
    setIgnoreMouseEvents = vi.fn();
    isVisible() {
      return this.visible;
    }
    getContentBounds() {
      return this.bounds;
    }
    hide = vi.fn(() => {
      this.visible = false;
      this.emit('hide');
    });
    loadURL = vi.fn(async () => {});
    getBounds() {
      return this.bounds;
    }
    setBounds(bounds: typeof this.bounds) {
      this.bounds = bounds;
      // Native notifications arrive after setBounds returns, including on macOS.
      setTimeout(() => this.emit('move'), 0);
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
    }
  }
  return {
    BrowserWindow,
    screen,
    Menu: {
      buildFromTemplate: vi.fn((items) => ({ items, popup: vi.fn(), closePopup: vi.fn() }))
    }
  };
});
const controllers: CompanionWindow[] = [];
afterEach(() => {
  controllers.splice(0).forEach((controller) => controller.dispose());
  vi.clearAllTimers();
  vi.useRealTimers();
});
function world(language: 'zh-CN' | 'en-US' = 'zh-CN') {
  const save = vi.fn(async () => {});
  const open = vi.fn();
  const controller = new CompanionWindow(
    { enabled: true, quiet: false },
    {
      origin: 'http://127.0.0.1:4310',
      language: () => language,
      preload: '/preload.cjs',
      save,
      open,
      changed: vi.fn(),
      failed: vi.fn()
    }
  );
  controller.applyNotificationPolicy(false);
  controllers.push(controller);
  return { controller, save, open };
}
it('clamps disconnected displays and narrow work areas without hiding controls', () => {
  for (const area of [
    { x: -1920, y: 0, width: 1920, height: 1040 },
    { x: 0, y: 40, width: 320, height: 480 }
  ]) {
    const bounds = companionBounds({ x: 8000, y: -8000 }, area);
    expect(bounds.x).toBeGreaterThanOrEqual(area.x);
    expect(bounds.y).toBeGreaterThanOrEqual(area.y);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(area.x + area.width);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(area.y + area.height);
  }
  expect(
    companionAnchor(
      { x: 900, y: 400, width: 336, height: 156 },
      { x: 0, y: 0, width: 1200, height: 800 }
    )
  ).toEqual({ x: 864, y: 400 });
});
it('opens without focus theft, reuses the renderer, and hides without destroying it', async () => {
  const { controller, open } = world();
  await controller.start();
  const window = controller.window!;
  expect(window.showInactive).toHaveBeenCalledOnce();
  expect(window.focus).not.toHaveBeenCalled();
  await controller.command({ action: 'open', route: '/session/companion' });
  expect(open).toHaveBeenCalledWith('/session/companion');
  expect(window.focus).not.toHaveBeenCalled();
  expect(window.getBounds().width).toBe(336);
  await controller.command({ action: 'hide' });
  expect(controller.snapshot()).toEqual({ enabled: false, quiet: false });
  expect(window.isDestroyed()).toBe(false);
  await controller.command({ action: 'show' });
  expect(controller.window).toBe(window);
  expect(window.loadURL).toHaveBeenCalledOnce();
});
it('does not claim a preference was saved when persistence fails', async () => {
  const { controller, save } = world();
  await controller.start();
  save.mockRejectedValueOnce(new Error('disk_full'));
  await expect(controller.command({ action: 'hide' })).rejects.toThrow('disk_full');
  expect(controller.snapshot().enabled).toBe(true);
  await controller.command({ action: 'hide' });
  expect(controller.snapshot().enabled).toBe(false);
  expect(desktopCompanionCommandSchema.safeParse({ action: 'quiet', value: true }).success).toBe(
    false
  );
});
it('refuses generic URLs, traversal, extra properties and invalid commands', async () => {
  const { controller, open } = world();
  for (const route of [
    'https://example.org',
    '//example.org',
    '/settings/../admin',
    '/session/not-an-id',
    '/session/019a1440-0000-7000-8000-000000000001?meeting=1&redirect=https://example.org',
    '/session/019a1440-0000-7000-8000-000000000001?meeting=0',
    'file:///etc/passwd'
  ]) {
    await expect(controller.command({ action: 'open', route })).rejects.toThrow();
  }
  expect(
    desktopCompanionCommandSchema.safeParse({ action: 'show', shell: 'anything' }).success
  ).toBe(false);
  await expect(controller.command({ action: 'expand' })).rejects.toThrow();
  expect(open).not.toHaveBeenCalled();
  await controller.command({ action: 'open', route: '/session/companion' });
  for (const route of [
    '/session',
    '/session/agenda?event=019a1440-0000-7000-8000-000000000001',
    '/?homeTab=todos',
    '/session/019a1440-0000-7000-8000-000000000001?meeting=1'
  ]) {
    await controller.command({ action: 'open', route });
    expect(open).toHaveBeenLastCalledWith(route);
  }
  expect(open).toHaveBeenCalledWith('/session/companion');
});
it('hides on native close and disposes display listeners on application quit', async () => {
  const { controller } = world();
  await controller.start();
  const event = { preventDefault: vi.fn() };
  (controller.window as unknown as EventEmitter).emit('close', event);
  await vi.waitFor(() => expect(controller.snapshot().enabled).toBe(false));
  expect(event.preventDefault).toHaveBeenCalledOnce();
  controller.dispose();
  await expect(controller.command({ action: 'show' })).rejects.toThrow('companion_window_closed');
});

it('does not feed asynchronous programmatic move events back into saving and positioning', async () => {
  vi.useFakeTimers();
  const { controller, save } = world();
  await controller.start();
  const window = controller.window!;
  const initial = { ...window.getBounds() };
  const setBounds = vi.spyOn(window, 'setBounds');
  await vi.advanceTimersByTimeAsync(2400);
  expect(save).not.toHaveBeenCalled();
  expect(setBounds).not.toHaveBeenCalled();
  await controller.command({ action: 'open', route: '/session/companion' });
  await vi.advanceTimersByTimeAsync(1200);
  expect(window.getBounds()).toEqual(initial);
  expect(setBounds).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

it('saves a native drag where released, then remains still after display notifications', async () => {
  vi.useFakeTimers();
  const { controller, save } = world();
  await controller.start();
  const window = controller.window!;
  const dragged = { x: 800, y: 60, width: 336, height: 156 };
  window.emit('will-move', { preventDefault: vi.fn() }, dragged);
  window.setBounds(dragged);
  await vi.advanceTimersByTimeAsync(2400);
  expect(save).toHaveBeenCalledExactlyOnceWith({
    enabled: true,
    quiet: false,
    anchor: { x: 800, y: 60 }
  });
  expect(window.getBounds()).toEqual(dragged);
  const setBounds = vi.spyOn(window, 'setBounds');
  screen.emit('display-metrics-changed');
  screen.emit('display-metrics-changed');
  await vi.advanceTimersByTimeAsync(1200);
  expect(setBounds).not.toHaveBeenCalled();
  // Opening the main conversation must not replace the anchor.
  await controller.command({ action: 'open', route: '/session/companion' });
  await vi.advanceTimersByTimeAsync(1200);
  expect(window.getBounds()).toEqual(dragged);
  expect(save).toHaveBeenCalledTimes(1);
});

it('does not fight a position correction from the window manager', async () => {
  vi.useFakeTimers();
  const { controller, save } = world();
  await controller.start();
  const window = controller.window!;
  const adjusted = { ...window.getBounds(), x: 900 };
  window.setBounds(adjusted);
  await vi.advanceTimersByTimeAsync(2400);
  expect(window.getBounds()).toEqual(adjusted);
  expect(save).not.toHaveBeenCalled();
});

it('follows a pointer gesture, saves only the drop, and preserves it when opening the main conversation', async () => {
  const { controller, save } = world();
  await controller.start();
  const initial = controller.window!.getBounds();
  await controller.command({ action: 'drag', phase: 'start', x: 1000, y: 700 });
  await controller.command({ action: 'drag', phase: 'move', x: 880, y: 640 });
  expect(controller.window!.getBounds()).toEqual({
    ...initial,
    x: initial.x - 120,
    y: initial.y - 60
  });
  expect(save).not.toHaveBeenCalled();
  await controller.command({ action: 'drag', phase: 'end', x: 850, y: 600 });
  const dropped = { ...initial, x: initial.x - 150, y: initial.y - 100 };
  expect(controller.window!.getBounds()).toEqual(dropped);
  expect(save).toHaveBeenCalledOnce();
  await controller.command({ action: 'open', route: '/session/companion' });
  expect(controller.window!.getBounds()).toEqual(dropped);
  await controller.command({ action: 'drag', phase: 'move', x: 200, y: 200 });
  expect(controller.window!.getBounds()).toEqual(dropped);
});

it('clamps pointer movement and cancels without saving; failed drops restore saved position', async () => {
  const { controller, save } = world();
  await controller.start();
  const initial = controller.window!.getBounds();
  await controller.command({ action: 'drag', phase: 'start', x: 1000, y: 700 });
  await controller.command({ action: 'drag', phase: 'move', x: -9000, y: -9000 });
  expect(controller.window!.getBounds()).toEqual({ ...initial, x: 0, y: 0 });
  await controller.command({ action: 'drag', phase: 'cancel', x: -9000, y: -9000 });
  expect(controller.window!.getBounds()).toEqual(initial);
  expect(save).not.toHaveBeenCalled();
  await controller.command({ action: 'drag', phase: 'start', x: 1000, y: 700 });
  save.mockRejectedValueOnce(new Error('disk_full'));
  await expect(
    controller.command({ action: 'drag', phase: 'end', x: 800, y: 600 })
  ).rejects.toThrow('disk_full');
  expect(controller.window!.getBounds()).toEqual(initial);
});

it('uses a native menu outside renderer bounds and returns only the selected action', async () => {
  const { controller, save, open } = world();
  await controller.start();
  const original = controller.window!.getBounds();
  const choice = controller.showMenu();
  const menu: Menu = vi.mocked(Menu.buildFromTemplate).mock.results.at(-1)!.value;
  expect(menu.items.map((item) => [item.id, item.label])).toEqual([
    ['open', '打开会话'],
    ['settings', '常驻会话设置'],
    ['hide', '隐藏KeeCo']
  ]);
  expect(menu.popup).toHaveBeenCalledWith(expect.objectContaining({ window: controller.window }));
  const settled = vi.fn();
  void choice.then(settled);
  (menu.items[1]!.click as () => void)();
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  vi.mocked(menu.popup).mock.calls[0]![0]!.callback?.();
  expect(await choice).toBe('settings');
  expect(save).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  expect(controller.window!.getBounds()).toEqual(original);
  controller.applyNotificationPolicy(true);
  const cancelled = controller.showMenu();
  const second = vi.mocked(Menu.buildFromTemplate).mock.results.at(-1)!.value;
  expect(second.items[1]!.id).toBe('settings');
  vi.mocked(second.popup).mock.calls[0]![0]!.callback?.();
  expect(await cancelled).toBeNull();
});

it('dismisses a pending native menu when its window is disposed', async () => {
  const { controller } = world();
  await controller.start();
  const choice = controller.showMenu();
  const menu = vi.mocked(Menu.buildFromTemplate).mock.results.at(-1)!.value;
  controller.dispose();
  expect(await choice).toBeNull();
  expect(menu.closePopup).toHaveBeenCalledOnce();
});

it('passes clicks through empty and hidden regions and recovers when the pointer returns', async () => {
  vi.useFakeTimers();
  const { controller } = world();
  await controller.start();
  const window = controller.window!;
  const bounds = window.getContentBounds();
  const cursor = vi.mocked(screen.getCursorScreenPoint);
  const character = { x: 200, y: 12, width: 132, height: 132 };
  const panel = { x: 6, y: 8, width: 186, height: 76 };
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
  controller.setHitRegions([character]);
  cursor.mockReturnValue({ x: bounds.x + 210, y: bounds.y + 30 });
  await vi.advanceTimersByTimeAsync(250);
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true });
  controller.setHitRegions([character, panel]);
  cursor.mockReturnValue({ x: bounds.x + 40, y: bounds.y + 30 });
  await vi.advanceTimersByTimeAsync(50);
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true });
  controller.setHitRegions([character]);
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
  cursor.mockReturnValue({ x: bounds.x + 196, y: bounds.y + 30 });
  await vi.advanceTimersByTimeAsync(50);
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
  cursor.mockReturnValue({ x: bounds.x + 210, y: bounds.y + 30 });
  await vi.advanceTimersByTimeAsync(50);
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true });
  window.webContents.emit('did-start-loading');
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
});

it('preserves drag and native menu interaction outside visible regions', async () => {
  vi.useFakeTimers();
  const { controller } = world();
  await controller.start();
  const window = controller.window!;
  vi.mocked(screen.getCursorScreenPoint).mockReturnValue({ x: -2000, y: -2000 });
  await controller.command({ action: 'drag', phase: 'start', x: 1000, y: 700 });
  await vi.advanceTimersByTimeAsync(50);
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true });
  await controller.command({ action: 'drag', phase: 'end', x: 1000, y: 700 });
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
  const choice = controller.showMenu();
  await vi.advanceTimersByTimeAsync(50);
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true });
  const menu = vi.mocked(Menu.buildFromTemplate).mock.results.at(-1)!.value;
  vi.mocked(menu.popup).mock.calls[0]![0]!.callback?.();
  await choice;
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
});

it('uses display-independent coordinates with zoom and stops polling hidden or disposed windows', async () => {
  vi.useFakeTimers();
  const { controller } = world();
  await controller.start();
  const window = controller.window!;
  window.setBounds({ x: -1200, y: -400, width: 336, height: 156 });
  vi.mocked(window.webContents.getZoomFactor).mockReturnValue(1.5);
  vi.mocked(screen.getCursorScreenPoint).mockReturnValue({ x: -1035, y: -355 });
  controller.setHitRegions([{ x: 100, y: 20, width: 20, height: 20 }]);
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true });
  await controller.command({ action: 'hide' });
  vi.mocked(screen.getCursorScreenPoint).mockClear();
  await vi.advanceTimersByTimeAsync(100);
  expect(screen.getCursorScreenPoint).not.toHaveBeenCalled();
  await controller.command({ action: 'show' });
  expect(window.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
  controller.dispose();
  vi.mocked(screen.getCursorScreenPoint).mockClear();
  await vi.advanceTimersByTimeAsync(100);
  expect(screen.getCursorScreenPoint).not.toHaveBeenCalled();
});

it('slows the passthrough poll while the cursor is away and recovers near the window', async () => {
  vi.useFakeTimers();
  const { controller } = world();
  await controller.start();
  const cursor = vi.mocked(screen.getCursorScreenPoint);
  cursor.mockReturnValue({ x: -3000, y: -3000 });
  vi.mocked(screen.getCursorScreenPoint).mockClear();
  await vi.advanceTimersByTimeAsync(120);
  expect(screen.getCursorScreenPoint).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  expect(screen.getCursorScreenPoint).toHaveBeenCalled();
  vi.mocked(screen.getCursorScreenPoint).mockClear();
  await vi.advanceTimersByTimeAsync(50);
  expect(screen.getCursorScreenPoint).not.toHaveBeenCalled();
  cursor.mockReturnValue({ x: 20, y: 20 });
  await vi.advanceTimersByTimeAsync(200);
  // The pointer entered the window area: the near cadence resumes and keeps polling.
  vi.mocked(screen.getCursorScreenPoint).mockClear();
  await vi.advanceTimersByTimeAsync(50);
  expect(screen.getCursorScreenPoint).toHaveBeenCalled();
});

it('rejects malformed or excessive hit regions', () => {
  const { controller } = world();
  for (const value of [
    null,
    [{ x: NaN, y: 0, width: 10, height: 10 }],
    [{ x: 0, y: 0, width: -1, height: 10 }],
    Array.from({ length: 17 }, () => ({ x: 0, y: 0, width: 1, height: 1 }))
  ]) {
    expect(() => controller.setHitRegions(value)).toThrow();
  }
});

it('uses the main window language for the native companion menu', async () => {
  const { controller } = world('en-US');
  await controller.start();
  const result = controller.showMenu();
  const menu: Menu = vi.mocked(Menu.buildFromTemplate).mock.results.at(-1)!.value;
  expect(menu.items.map((item) => item.label)).toEqual([
    'Open conversation',
    'Companion settings',
    'Hide desktop companion'
  ]);
  controller.dispose();
  await expect(result).resolves.toBeNull();
});

// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import { expect, it, vi } from 'vitest';
import { confirmLocalFolder } from '../apps/desktop/src/local-folder-trust.js';

const construct = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ BrowserWindow: construct }));

function openPrompt() {
  const parent = Object.assign(new EventEmitter(), { webContents: new EventEmitter() });
  const contents = Object.assign(new EventEmitter(), {
    executeJavaScript: vi.fn(() => new Promise(() => {}))
  });
  let closed = false;
  const windowEvents = new EventEmitter();
  const prompt = Object.assign(windowEvents, {
    webContents: contents,
    loadURL: vi.fn<BrowserWindow['loadURL']>().mockResolvedValue(undefined),
    show: vi.fn(),
    isDestroyed: () => closed,
    destroy() {
      closed = true;
      windowEvents.emit('closed');
    }
  });
  construct.mockImplementation(function () {
    return prompt;
  });
  const decision = confirmLocalFolder(
    parent as unknown as BrowserWindow,
    '/local/<folder>',
    'zh-CN'
  );
  return { parent, contents, prompt, decision };
}

it('distinguishes the trust action while keeping browse first and focused by default', async () => {
  const { prompt, decision } = openPrompt();
  const [url] = prompt.loadURL.mock.calls[0]!;
  const html = decodeURIComponent(url.slice(url.indexOf(',') + 1));
  const page = new DOMParser().parseFromString(html, 'text/html');
  document.body.replaceChildren(...page.querySelectorAll('style, footer'));
  const buttons = [...document.querySelectorAll('footer button')];
  expect(buttons.map((button) => button.getAttribute('data-choice'))).toEqual(['browse', 'trust']);
  expect(buttons.map((button) => button.hasAttribute('autofocus'))).toEqual([true, false]);
  expect(getComputedStyle(buttons[1]!).backgroundColor).not.toBe(
    getComputedStyle(buttons[0]!).backgroundColor
  );
  prompt.destroy();
  expect(await decision).toBe('cancel');
});

it('treats Escape as cancellation and releases listeners on the parent', async () => {
  const { parent, contents, prompt, decision } = openPrompt();
  await vi.waitFor(() => expect(prompt.show).toHaveBeenCalledOnce());
  const preventDefault = vi.fn();
  contents.emit('before-input-event', { preventDefault }, { type: 'keyDown', key: 'Escape' });
  expect(await decision).toBe('cancel');
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(prompt.isDestroyed()).toBe(true);
  expect(parent.listenerCount('hide')).toBe(0);
  expect(parent.webContents.listenerCount('did-navigate')).toBe(0);
});

it.each(['cancel', 'browse', 'trust'] as const)(
  'returns the explicit %s button choice',
  async (choice) => {
    const { contents, decision } = openPrompt();
    contents.executeJavaScript.mockResolvedValueOnce(choice);
    expect(await decision).toBe(choice);
  }
);

import { afterEach, describe, expect, it, vi } from 'vitest';
import { canReadClipboardText, copyTextToClipboard, readTextFromClipboard } from './copyText';

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('checks paste availability without reading and propagates a denied request', async () => {
  vi.stubGlobal('navigator', {});
  expect(canReadClipboardText()).toBe(false);
  const denied = new DOMException('Denied', 'NotAllowedError');
  const readText = vi.fn().mockResolvedValueOnce(' invitation ').mockRejectedValueOnce(denied);
  vi.stubGlobal('navigator', { clipboard: { readText } });
  expect(canReadClipboardText()).toBe(true);
  expect(readText).not.toHaveBeenCalled();
  await expect(readTextFromClipboard()).resolves.toBe(' invitation ');
  await expect(readTextFromClipboard()).rejects.toBe(denied);
});

describe('copyTextToClipboard', () => {
  it('writes through the clipboard API when it is available', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    await expect(copyTextToClipboard('面试评价正文')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('面试评价正文');
  });

  it('falls back to a document copy when the clipboard API rejects', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
    const execCommand = vi.fn().mockReturnValue(true);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: execCommand
    });

    await expect(copyTextToClipboard('面试评价正文')).resolves.toBe(true);
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(document.body.querySelector('textarea')).toBeNull();
  });

  it('rejects blank text without touching the clipboard', async () => {
    const writeText = vi.fn();
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    await expect(copyTextToClipboard('   ')).resolves.toBe(false);
    expect(writeText).not.toHaveBeenCalled();
  });

  it('keeps fallback selection inside the active dialog and restores its copy button', async () => {
    vi.stubGlobal('navigator', {});
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const button = document.createElement('button');
    dialog.append(button);
    document.body.append(dialog);
    button.focus();
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: () => {
        const field = dialog.querySelector('textarea');
        return (
          field &&
          document.activeElement === field &&
          field.value.slice(field.selectionStart, field.selectionEnd) === 'full value'
        );
      }
    });
    await expect(copyTextToClipboard('full value')).resolves.toBe(true);
    expect(document.activeElement).toBe(button);
    expect(dialog.querySelector('textarea')).toBeNull();
  });

  it('removes the temporary field even when document copy throws', async () => {
    vi.stubGlobal('navigator', {});
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: () => {
        throw new Error('Copy unavailable');
      }
    });
    await expect(copyTextToClipboard('text')).resolves.toBe(false);
    expect(document.body.querySelector('textarea')).toBeNull();
  });
  it('returns focus to the originating field after a fallback copy', async () => {
    vi.stubGlobal('navigator', {});
    Object.defineProperty(document, 'execCommand', { configurable: true, value: () => true });
    const input = document.createElement('input');
    input.value = 'keep this draft';
    document.body.append(input);
    input.focus();
    input.setSelectionRange(2, 7);
    await expect(copyTextToClipboard('copy value')).resolves.toBe(true);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('keep this draft');
    expect(input.selectionStart).toBe(2);
    expect(input.selectionEnd).toBe(7);
  });
});

it('starts deferred clipboard writing during the gesture and returns failure for cancelled data', async () => {
  const { copyDeferredTextToClipboard } = await import('./copyText');
  class Item {
    constructor(readonly data: Record<string, Promise<Blob>>) {}
  }
  const write = vi.fn(async (items: Item[]) => {
    await items[0]!.data['text/plain'];
  });
  vi.stubGlobal('ClipboardItem', Item);
  vi.stubGlobal('navigator', { clipboard: { write } });
  let resolve!: (value: string) => void;
  const content = new Promise<string>((done) => {
    resolve = done;
  });
  const controller = new AbortController();
  const result = copyDeferredTextToClipboard(content, controller.signal);
  expect(write).toHaveBeenCalledTimes(1);
  controller.abort();
  resolve('discarded selection');
  await expect(result).resolves.toBe(false);
  await expect(
    copyDeferredTextToClipboard(Promise.resolve('copied'), new AbortController().signal)
  ).resolves.toBe(true);
  write.mockRejectedValueOnce(new Error('NotAllowedError'));
  await expect(
    copyDeferredTextToClipboard(Promise.resolve('denied'), new AbortController().signal)
  ).resolves.toBe(false);
});

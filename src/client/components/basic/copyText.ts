export function canReadClipboardText(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function';
}

export async function readTextFromClipboard(): Promise<string> {
  if (!canReadClipboardText()) throw new Error('Clipboard reading unavailable');
  return navigator.clipboard.readText();
}

/** Call during the user gesture; deferred data preserves WebKit clipboard activation. */
export function copyDeferredTextToClipboard(
  content: Promise<string>,
  signal: AbortSignal
): Promise<boolean> {
  if (
    typeof ClipboardItem === 'undefined' ||
    typeof navigator === 'undefined' ||
    !navigator.clipboard?.write
  )
    return Promise.resolve(false);
  const blob = content.then((text) => {
    signal.throwIfAborted();
    return new Blob([text], { type: 'text/plain' });
  });
  void blob.catch(() => {});
  try {
    return navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]).then(
      () => true,
      () => false
    );
  } catch {
    return Promise.resolve(false);
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  const value = text.trim();
  if (!value) return false;

  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Some browsers expose clipboard.writeText but still reject without a
      // secure permissioned context. Fall through to a document copy.
    }
  }

  if (typeof document === 'undefined') return false;

  const activeElement =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const selection = document.getSelection();
  const ranges = selection
    ? Array.from({ length: selection.rangeCount }, (_, index) =>
        selection.getRangeAt(index).cloneRange()
      )
    : [];
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '0';
  // A modal's focus trap clears a selection made outside the dialog.
  const container = activeElement?.closest('[role="dialog"], dialog[open]') ?? document.body;
  container.append(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    if (document.activeElement !== textarea) return false;
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
    activeElement?.focus({ preventScroll: true });
    if (selection && ranges.length) {
      selection.removeAllRanges();
      ranges.forEach((range) => selection.addRange(range));
    }
  }
}

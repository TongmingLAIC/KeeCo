import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ResourceCodeBlock } from './ResourceCodeBlock';
import { codeHighlightMaxChars } from './codeHighlight';

const shiki = vi.hoisted(() => ({
  createHighlighter: vi.fn(async () => ({
    loadLanguage: vi.fn(async () => {}),
    codeToHtml: vi.fn(
      () =>
        '<pre class="shiki"><code><span style="--shiki-light:#111">const</span> value</code></pre>'
    )
  })),
  createJavaScriptRegexEngine: vi.fn(() => ({}))
}));
vi.mock('shiki', () => shiki);

afterEach(() => {
  cleanup();
});

it('stays plain text for unknown languages and oversized sources', async () => {
  render(<ResourceCodeBlock code="plain" language="weirdlang" />);
  render(<ResourceCodeBlock code={'x'.repeat(codeHighlightMaxChars + 1)} language="ts" />);
  await new Promise((resolve) => setTimeout(resolve, 50));
  // This test runs before any highlighting case, so Shiki must never load.
  expect(shiki.createHighlighter).not.toHaveBeenCalled();
  expect(screen.getAllByText('plain')).toHaveLength(1);
  expect(document.querySelector('code.codeBlockLines span')).toBeNull();
});

it('paints plain text first and swaps in Shiki markup when the grammar loads', async () => {
  render(<ResourceCodeBlock code="const value = 1" language="ts" />);
  // The plain source is visible before the async highlight resolves.
  expect(screen.getByText('const value = 1')).toBeTruthy();
  const code = await waitFor(() => {
    const element = document.querySelector('code.codeBlockLines span')?.closest('code');
    expect(element).toBeTruthy();
    return element as HTMLElement;
  });
  expect(code.textContent).toBe('const value');
});

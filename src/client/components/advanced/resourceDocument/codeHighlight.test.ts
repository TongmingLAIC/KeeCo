import { describe, expect, it, vi } from 'vitest';
import {
  codeHighlightMaxChars,
  highlightCodeSource,
  shikiCodeFragment,
  shikiLanguageFromName
} from './codeHighlight';

const shiki = vi.hoisted(() => ({
  createHighlighter: vi.fn(),
  createJavaScriptRegexEngine: vi.fn()
}));
vi.mock('shiki', () => shiki);

describe('shikiLanguageFromName', () => {
  it('maps common filenames, extensions and code-fence ids to Shiki languages', () => {
    expect(shikiLanguageFromName('main.tsx')).toBe('tsx');
    expect(shikiLanguageFromName('style.css')).toBe('css');
    expect(shikiLanguageFromName('deploy.yml')).toBe('yaml');
    expect(shikiLanguageFromName('script.sh')).toBe('shellscript');
    expect(shikiLanguageFromName('graphql')).toBe('graphql');
    expect(shikiLanguageFromName('Dockerfile')).toBe('dockerfile');
    expect(shikiLanguageFromName('ts')).toBe('typescript');
    expect(shikiLanguageFromName('C++')).toBe('cpp');
  });

  it('returns null for unknown languages so they stay plain text', () => {
    expect(shikiLanguageFromName('data.bin')).toBeNull();
    expect(shikiLanguageFromName('')).toBeNull();
    expect(shikiLanguageFromName('mermaid')).toBeNull();
  });
});

describe('highlightCodeSource', () => {
  // The module caches one highlighter; rewire its methods per case instead of
  // recreating it, mirroring the shared-instance behavior in production.
  const highlighter = {
    loadLanguage: vi.fn(async () => {}),
    codeToHtml: vi.fn(() => '<pre class="shiki"><code><span>value</span></code></pre>')
  };

  it('never imports Shiki for oversized sources', async () => {
    const oversized = 'x'.repeat(codeHighlightMaxChars + 1);
    await expect(highlightCodeSource(oversized, 'typescript')).resolves.toBeNull();
    expect(shiki.createHighlighter).not.toHaveBeenCalled();
  });

  it('returns null for unknown languages without importing Shiki', async () => {
    await expect(highlightCodeSource('hello', '')).resolves.toBeNull();
    expect(shiki.createHighlighter).not.toHaveBeenCalled();
  });

  it('renders dual-theme HTML when Shiki produces it', async () => {
    shiki.createHighlighter.mockResolvedValue(highlighter);
    await expect(highlightCodeSource('value', 'typescript')).resolves.toBe(
      '<pre class="shiki"><code><span>value</span></code></pre>'
    );
    expect(highlighter.loadLanguage).toHaveBeenCalledWith('typescript');
  });

  it('keeps plain text when the grammar fails to load', async () => {
    highlighter.loadLanguage.mockRejectedValueOnce(new Error('grammar unavailable'));
    await expect(highlightCodeSource('value', 'ruby')).resolves.toBeNull();
  });
});

describe('shikiCodeFragment', () => {
  it('extracts the code children from the Shiki pre wrapper', () => {
    expect(shikiCodeFragment('<pre><code><span>a</span>\nb</code></pre>')).toBe(
      '<span>a</span>\nb'
    );
  });

  it('passes through HTML without the expected wrapper', () => {
    expect(shikiCodeFragment('<span>a</span>')).toBe('<span>a</span>');
  });
});

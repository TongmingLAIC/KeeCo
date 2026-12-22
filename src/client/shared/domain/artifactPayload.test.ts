import { describe, expect, it } from 'vitest';
import { artifactImageType, artifactKind, formatByteSize } from './artifactPayload';

describe('artifactKind', () => {
  it('prefers the stored file extension and falls back to the media type', () => {
    expect(artifactKind('page.HTML')).toBe('html');
    expect(artifactKind('chart.svg', 'text/plain')).toBe('svg');
    expect(artifactKind('photo.jpeg')).toBe('image');
    expect(artifactKind('notes.md')).toBe('markdown');
    expect(artifactKind('data.csv')).toBe('text');
    expect(artifactKind('config.yaml')).toBe('text');
    expect(artifactKind('report.docx')).toBe('word');
    expect(artifactKind('budget.xlsx')).toBe('sheet');
    expect(artifactKind('deck.pptx')).toBe('slides');
    expect(artifactKind(undefined, 'application/pdf')).toBe('pdf');
    expect(artifactKind('export', 'text/html; charset=utf-8')).toBe('html');
    expect(artifactKind('blob', 'image/svg+xml')).toBe('svg');
    expect(artifactKind('archive.zip', 'application/zip')).toBe('other');
    expect(artifactKind()).toBe('other');
  });
  it('displays image bytes with a declared or extension-derived image type only', () => {
    expect(artifactImageType('a.svg')).toBe('image/svg+xml');
    expect(artifactImageType('a.jpg')).toBe('image/jpeg');
    expect(artifactImageType('a.webp', 'image/webp')).toBe('image/webp');
    expect(artifactImageType('a.png', 'text/html')).toBe('image/png');
  });
  it('formats sizes for people', () => {
    expect(formatByteSize(42)).toBe('42 B');
    expect(formatByteSize(4269)).toBe('4.2 KB');
    expect(formatByteSize(2 * 1024 * 1024)).toBe('2.0 MB');
    expect(formatByteSize(1_048_064)).toBe('1.0 MB');
    expect(formatByteSize(8 * 1024 ** 3)).toBe('8.0 GB');
    expect(formatByteSize(320 * 1024 ** 3)).toBe('320.0 GB');
    expect(formatByteSize(Number.NaN)).toBe('');
  });
});

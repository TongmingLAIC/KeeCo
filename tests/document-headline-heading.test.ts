import { expect, it } from 'vitest';
import { deliveredDocumentHeadline } from '../packages/execution-plane/src/document-headline.js';

it('uses the first heading when the copy has no h1', () => {
  expect(deliveredDocumentHeadline(undefined, '引言\n\n## 季度复盘\n\n正文')).toBe('季度复盘');
});

it('still reads an h1 and a structured title', () => {
  expect(deliveredDocumentHeadline(undefined, '# 2026-11-25 日报\n\n正文')).toBe('2026-11-25 日报');
  expect(deliveredDocumentHeadline({ title: '观测周报' }, '')).toBe('观测周报');
});

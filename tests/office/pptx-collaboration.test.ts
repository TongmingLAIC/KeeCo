import '../../packages/office/src/node-platform.js';
import {
  applyCommands,
  createPresentation,
  openDocument,
  type DocumentCommand
} from '@keeco/office-kernel';
import { createNodeHost } from '@keeco/office-kernel/node-host';
import { expect, it } from 'vitest';
import {
  isSlideObjectEditBatch,
  rebaseSlideCommands,
  summarizeSlideHumanEdits
} from '../../packages/office/src/pptx-collaboration.js';

const host = createNodeHost();
const base = createPresentation('原始标题');
const slide = openDocument(base, host).model.slides[0]!;
const title = slide.elements[0]!.elementId;
const body = slide.elements[1]!.elementId;
const text = (elementId: string, value: string): DocumentCommand => ({
  type: 'setTextBody',
  elementId,
  paragraphs: [{ runs: [{ text: value }] }]
});
const edit = (source: Uint8Array, ...commands: DocumentCommand[]) =>
  applyCommands(openDocument(source, host), commands, host).output;

it('applies edits to a different object on the same slide without losing the human text or formatting', () => {
  const head = edit(base, text(title, '人工标题'), {
    type: 'setElementStyle',
    elementId: title,
    bold: true,
    textColor: '#3855aa'
  });
  const commands = [text(body, '模型补充内容')];
  const rebased = rebaseSlideCommands(base, head, commands);
  expect(rebased).toEqual(commands);
  const saved = openDocument(edit(head, ...(rebased as DocumentCommand[])), host);
  expect(saved.model.slides[0]!.elements).toMatchObject([
    { elementId: title, text: '人工标题', bold: true, textColor: '#3855AA' },
    { elementId: body, text: '模型补充内容' }
  ]);
  const summary = summarizeSlideHumanEdits(base, head);
  expect(summary.notice).toContain('untrusted');
  expect(summary.changes).toMatchObject([
    { slideId: slide.slideId, page: 1, elementId: title, before: '原始标题', after: '人工标题' }
  ]);
});

it('rejects the entire batch on a format-only conflict, unknown target, or structural change', () => {
  const head = edit(base, { type: 'setElementStyle', elementId: title, bold: true });
  expect(
    rebaseSlideCommands(base, head, [text(body, '独立'), text(title, '碰撞')])
  ).toBeUndefined();
  expect(summarizeSlideHumanEdits(base, head)).toMatchObject({
    inspect: true,
    changes: [{ elementId: title }]
  });
  expect(rebaseSlideCommands(base, head, [text('missing', '无效')])).toBeUndefined();
  expect(
    rebaseSlideCommands(base, head, [{ ...text(body, '无效'), slideId: 'wrong' }])
  ).toBeUndefined();
  const deleted = edit(base, { type: 'deleteElement', elementId: title });
  expect(rebaseSlideCommands(base, deleted, [text(body, '已换结构')])).toBeUndefined();
  expect(
    isSlideObjectEditBatch([text(title, '标题'), { type: 'deleteElement', elementId: body }])
  ).toBe(false);
  expect(isSlideObjectEditBatch([{ type: 'replaceAllText', find: '标题' }])).toBe(false);
});

it('bounds the human edit summary and falls back to inspection for unknown files', () => {
  const huge = edit(base, {
    ...text(body, '超长😀'.repeat(1200)),
    allowOverflow: true
  } as DocumentCommand);
  const summary = summarizeSlideHumanEdits(base, huge);
  expect(summary.inspect).toBe(true);
  expect(summary.changes[0]?.after).toContain('超长😀');
  expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThanOrEqual(4096);
  const invalid = new Uint8Array([1, 2, 3]);
  expect(summarizeSlideHumanEdits(invalid, base)).toMatchObject({ changes: [], inspect: true });
  expect(rebaseSlideCommands(base, invalid, [text(title, '标题')])).toBeUndefined();
});

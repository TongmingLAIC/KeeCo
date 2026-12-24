import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  applyCommands,
  exportUnmodified,
  inspectDocument,
  openDocument,
  verifyUnmodifiedExport
} from '../../packages/office-kernel/src/document.js';
import { utf8Decode } from '../../packages/office-kernel/src/bytes.js';
import { parseZip, rawCompressedEqual } from '../../packages/office-kernel/src/zip.js';
import { c1Presentation, titleElementId } from './fixtures.js';
import { testHost } from './host.js';

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

test('F0-01 unmodified open/inspect/export keeps the whole-file hash', () => {
  const source = c1Presentation();
  const opened = openDocument(source, testHost);
  const inspect = inspectDocument(opened);
  expect(inspect.slides.length).toBe(2);
  expect(inspect.slides[0]?.elements[0]?.text ?? '').toMatch(/季度总结/);
  const exported = exportUnmodified(opened);
  expect(sha256(exported)).toBe(sha256(source));
  expect(verifyUnmodifiedExport(opened, exported).f0).toBe('pass');
});

test('F1-01 editing one run raw-copies every other ZIP entry', () => {
  const source = c1Presentation();
  const opened = openDocument(source, testHost);
  const elementId = titleElementId(inspectDocument(opened));
  const candidate = applyCommands(
    opened,
    [
      {
        type: 'replaceTextRange',
        elementId,
        range: { startScalar: 0, endScalar: 4 },
        expectedText: '季度总结',
        text: '季度复盘',
        stylePolicy: 'inheritRangeStart'
      }
    ],
    testHost
  );
  expect(candidate.certificate.f1).toBe('pass');
  expect(candidate.certificate.f2).toBe('pass');
  expect(candidate.certificate.status).toBe('preserved');
  const before = parseZip(source);
  const after = parseZip(candidate.output);
  const slide2 = before.entries.find((item) => item.name === 'ppt/slides/slide2.xml');
  const slide2After = after.entries.find((item) => item.name === 'ppt/slides/slide2.xml');
  expect(slide2 && slide2After).toBeTruthy();
  expect(rawCompressedEqual(slide2!, slide2After!)).toBe(true);
  const theme = before.entries.find((item) => item.name === 'ppt/theme/theme1.xml');
  const themeAfter = after.entries.find((item) => item.name === 'ppt/theme/theme1.xml');
  expect(theme && themeAfter).toBeTruthy();
  expect(rawCompressedEqual(theme!, themeAfter!)).toBe(true);
});

test('F1-02 unknown extLst next to an edit is preserved as raw XML', () => {
  const source = c1Presentation();
  const opened = openDocument(source, testHost);
  const elementId = titleElementId(inspectDocument(opened));
  const candidate = applyCommands(
    opened,
    [
      {
        type: 'replaceTextRange',
        elementId,
        range: { startScalar: 0, endScalar: 4 },
        expectedText: '季度总结',
        text: '季度复盘',
        stylePolicy: 'inheritRangeStart'
      }
    ],
    testHost
  );
  const slide1 = parseZip(candidate.output).entries.find(
    (item) => item.name === 'ppt/slides/slide1.xml'
  );
  expect(slide1).toBeTruthy();
  const xml = utf8Decode(slide1!.compressedData);
  expect(xml).toMatch(/must-preserve/);
  expect(xml).toMatch(/example\.com\/keeco-unknown/);
  expect(xml).toMatch(/季度复盘/);
});

test('F2-01 setTextBody replaces every old paragraph', () => {
  const source = c1Presentation();
  const opened = openDocument(source, testHost);
  const elementId = titleElementId(inspectDocument(opened));
  const candidate = applyCommands(
    opened,
    [
      {
        type: 'setTextBody',
        elementId,
        paragraphs: [{ runs: [{ text: '领导汇报' }] }]
      }
    ],
    testHost
  );
  const next = inspectDocument(openDocument(candidate.output, testHost));
  const text = next.slides[0]?.elements.find((item) => item.elementId === elementId)?.text ?? '';
  expect(text).toBe('领导汇报');
  expect(text).not.toMatch(/第二段正文/);
  expect(text).not.toMatch(/第三段保留检查/);
  expect(candidate.certificate.f2).toBe('pass');
});

test('F2-02 replaceTextRange is local and keeps later paragraphs', () => {
  const source = c1Presentation();
  const opened = openDocument(source, testHost);
  const elementId = titleElementId(inspectDocument(opened));
  const candidate = applyCommands(
    opened,
    [
      {
        type: 'replaceTextRange',
        elementId,
        range: { startScalar: 0, endScalar: 4 },
        expectedText: '季度总结',
        text: '季度复盘',
        stylePolicy: 'inheritRangeStart'
      }
    ],
    testHost
  );
  const next = inspectDocument(openDocument(candidate.output, testHost));
  const text = next.slides[0]?.elements.find((item) => item.elementId === elementId)?.text ?? '';
  expect(text).toMatch(/季度复盘/);
  expect(text).toMatch(/第二段正文/);
  expect(text).toMatch(/第三段保留检查/);
});

test('F2-04 a failed command in the batch commits nothing', () => {
  const source = c1Presentation();
  const opened = openDocument(source, testHost);
  const elementId = titleElementId(inspectDocument(opened));
  let caught: unknown;
  try {
    applyCommands(
      opened,
      [
        {
          type: 'setTextBody',
          elementId,
          paragraphs: [{ runs: [{ text: '先改' }] }]
        },
        {
          type: 'replaceTextRange',
          elementId: 'missing-element',
          range: { startScalar: 0, endScalar: 1 },
          expectedText: 'x',
          text: 'y',
          stylePolicy: 'inheritRangeStart'
        }
      ],
      testHost
    );
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as { code?: string }).code).toBe('targetMissing');
  expect(sha256(exportUnmodified(opened))).toBe(sha256(source));
});

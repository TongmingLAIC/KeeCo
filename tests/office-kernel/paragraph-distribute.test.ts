import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { displayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render.js';
import { renderText } from '../../packages/plugins/src/modules/office/kernel/src/text-svg.js';
import { testHost } from './host.js';

const LONG_LINE =
  'Hello world this is a long distributed line that should wrap across several lines nicely';

function firstEditable(opened: ReturnType<typeof openDocument>) {
  return opened.model.slides[0]!.elements.filter(
    (element) => element.kind === 'shape' && element.capability === 'editableVerified'
  ).reduce((tallest, element) => (element.cyEmu > tallest.cyEmu ? element : tallest));
}

function distributedSvg(): { svg: string; elementId: string } {
  const opened = openDocument(createPresentation('分散对齐'), testHost);
  const element = firstEditable(opened);
  const body = applyCommands(
    opened,
    [
      {
        type: 'setTextBody',
        elementId: element.elementId,
        stylePolicy: 'inheritFirstRun',
        paragraphs: [{ runs: [{ text: LONG_LINE }] }]
      }
    ],
    testHost
  );
  const reopened = openDocument(body.output, testHost);
  const paragraphId = firstEditable(reopened).paragraphs[0]!.paragraphId;
  const distributed = applyCommands(
    reopened,
    [
      {
        type: 'setParagraphProps',
        elementId: element.elementId,
        paragraphId,
        align: 'distribute'
      }
    ],
    testHost
  );
  expect(distributed.certificate.f2).toBe('pass');
  const saved = openDocument(distributed.output, testHost);
  const view = inspectDocument(saved).slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  // dist is distinct from just: it must read back as distribute, not justify.
  expect(view.paragraphs[0]!.align).toBe('distribute');
  return {
    svg: renderSvg(displayList(saved.model, saved.model.slides[0]!.slideId, saved.parts)),
    elementId: element.elementId
  };
}

test('distribute writes a:algn="dist" and reads back as distribute', () => {
  const { svg, elementId } = distributedSvg();
  expect(svg).toContain(`data-element="${elementId}"`);
});

test('distribute stretches every line including the last', () => {
  const { svg, elementId } = distributedSvg();
  const group = svg.split(`<g data-element="${elementId}">`)[1]!.split('</g>')[0]!;
  const lines = [...group.matchAll(/<text [^>]*data-line-index="(\d+)"[^>]*>/g)].map((match) => ({
    index: Number(match[1]),
    stretched: match[0].includes('textLength=')
  }));
  expect(lines.length).toBeGreaterThan(1);
  // Unlike justify, the closing line is stretched too.
  for (const line of lines) expect(line.stretched).toBe(true);
});

test('distribute stretches a line ended by an explicit break', () => {
  const paragraphs = [
    {
      align: 'distribute' as const,
      level: 0,
      runs: [
        {
          text: '短标题\n这是一段足够长的正文，需要换行来验证分散对齐是否会把硬换行结束的行也拉伸到整宽。',
          fontSizePt: 18
        }
      ]
    }
  ];
  const svg = renderText(paragraphs, 0, 0, 200, 400, 't', 1, []);
  const lines = [...svg.matchAll(/<text [^>]*data-line-index="(\d+)"[^>]*>/g)].map((match) => ({
    stretched: match[0].includes('textLength=')
  }));
  expect(lines.length).toBeGreaterThan(2);
  for (const line of lines) expect(line.stretched).toBe(true);
});

test('justify still leaves the last line unstretched after the distribute change', () => {
  const svg = renderText(
    [
      {
        align: 'justify',
        level: 0,
        runs: [{ text: LONG_LINE, fontSizePt: 18 }]
      }
    ],
    0,
    0,
    200,
    400,
    't',
    1,
    []
  );
  const lines = [...svg.matchAll(/<text [^>]*data-line-index="(\d+)"[^>]*>/g)].map((match) => ({
    stretched: match[0].includes('textLength=')
  }));
  expect(lines.length).toBeGreaterThan(1);
  expect(lines[lines.length - 1]!.stretched).toBe(false);
});

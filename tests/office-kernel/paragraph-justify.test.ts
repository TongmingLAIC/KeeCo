import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/office-kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/office-kernel/src/document.js';
import { displayList } from '../../packages/office-kernel/src/render-tree.js';
import { renderSvg } from '../../packages/office-kernel/src/render.js';
import { renderText } from '../../packages/office-kernel/src/text-svg.js';
import { testHost } from './host.js';

const LONG_LINE =
  'Hello world this is a long justified line that should wrap across several lines nicely';

/** The deck's body placeholder: the tallest editable shape, so long text fits. */
function firstEditable(opened: ReturnType<typeof openDocument>) {
  return opened.model.slides[0]!.elements.filter(
    (element) => element.kind === 'shape' && element.capability === 'editableVerified'
  ).reduce((tallest, element) => (element.cyEmu > tallest.cyEmu ? element : tallest));
}

/** Applies justify to the deck's title shape after replacing its text. */
function justifiedSvg(): { svg: string; elementId: string } {
  const opened = openDocument(createPresentation('两端对齐'), testHost);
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
  const justified = applyCommands(
    reopened,
    [
      {
        type: 'setParagraphProps',
        elementId: element.elementId,
        paragraphId,
        align: 'justify'
      }
    ],
    testHost
  );
  expect(justified.certificate.f2).toBe('pass');
  const saved = openDocument(justified.output, testHost);
  const view = inspectDocument(saved).slides[0]!.elements.find(
    (item) => item.elementId === element.elementId
  )!;
  expect(view.paragraphs[0]!.align).toBe('justify');
  return {
    svg: renderSvg(displayList(saved.model, saved.model.slides[0]!.slideId, saved.parts)),
    elementId: element.elementId
  };
}

test('justify stretches every wrapped line except the last', () => {
  const { svg, elementId } = justifiedSvg();
  // Scope to the edited shape: line indexes restart per paragraph, so a global
  // scan would mix the title's lines with the body placeholder's.
  const group = svg.split(`<g data-element="${elementId}">`)[1]!.split('</g>')[0]!;
  const lines = [...group.matchAll(/<text [^>]*data-line-index="(\d+)"[^>]*>/g)].map((match) => ({
    index: Number(match[1]),
    stretched: match[0].includes('textLength=')
  }));
  // The paragraph must actually wrap; otherwise this would pass on a renderer
  // that ignores justify entirely.
  expect(lines.length).toBeGreaterThan(1);
  expect(lines[lines.length - 1]!.stretched).toBe(false);
  for (const line of lines.slice(0, -1)) expect(line.stretched).toBe(true);
});

test('justify leaves left-aligned paragraphs untouched', () => {
  const opened = openDocument(createPresentation('左对齐'), testHost);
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
  const saved = openDocument(body.output, testHost);
  const svg = renderSvg(displayList(saved.model, saved.model.slides[0]!.slideId, saved.parts));
  expect(svg).not.toContain('textLength=');
  expect(element.elementId).toBe(firstEditable(saved).elementId);
});

test('justify does not stretch a line ended by an explicit break', () => {
  // Shift+Enter / <a:br> splits a paragraph; PowerPoint leaves those lines at
  // their natural width, so they must not receive a textLength target.
  const paragraphs = [
    {
      align: 'justify' as const,
      level: 0,
      runs: [
        {
          text: '短标题\n这是一段足够长的正文，需要换行来验证两端对齐是否会错误地拉伸硬换行结束的行。',
          fontSizePt: 18
        }
      ]
    }
  ];
  const svg = renderText(paragraphs, 0, 0, 200, 400, 't', 1, []);
  const lines = [...svg.matchAll(/<text [^>]*data-line-index="(\d+)"[^>]*>/g)].map((match) => ({
    index: Number(match[1]),
    stretched: match[0].includes('textLength=')
  }));
  expect(lines.length).toBeGreaterThan(2);
  // Line 0 is 短标题, closed by the hard break: never stretched.
  expect(lines[0]!.stretched).toBe(false);
  // The wrapped body lines after it still justify, except the final one.
  expect(lines[lines.length - 1]!.stretched).toBe(false);
  for (const line of lines.slice(1, -1)) expect(line.stretched).toBe(true);
});

test('justify keeps a bullet marker on its indent instead of stretching it', () => {
  const paragraphs = [
    {
      align: 'justify' as const,
      level: 0,
      bullet: { kind: 'char' as const, char: '•' },
      marginLeftPx: 0,
      runs: [
        {
          text: '这是一段足够长的正文，需要换行来验证两端对齐时项目符号是否保持在缩进位置不被拉伸变形。',
          fontSizePt: 18
        }
      ]
    }
  ];
  const svg = renderText(paragraphs, 0, 0, 200, 400, 't', 1, []);
  // The marker gets its own <text> so textLength cannot move it off the indent.
  const bullet = /<text x="([\d.]+)"[^>]*data-bullet="true"[^>]*>/.exec(svg);
  expect(bullet).not.toBeNull();
  expect(Number(bullet![1])).toBe(0);
  // The first body line starts after the marker and stretches only the rest.
  const firstBody = /<text x="([\d.]+)"[^>]*textLength="([\d.]+)"[^>]*data-line-index="0"/.exec(
    svg
  );
  expect(firstBody).not.toBeNull();
  expect(Number(firstBody![1])).toBeGreaterThan(0);
  expect(Number(firstBody![2])).toBeLessThan(200);
});

test('justified bullet decorations align with the body instead of the marker', () => {
  const svg = renderText(
    [
      {
        align: 'justify',
        level: 0,
        bullet: { kind: 'char', char: '•' },
        runs: [
          {
            text: 'Long decorated text that wraps across several lines to exercise bullet alignment and spacing.',
            fontSizePt: 18,
            underline: true,
            color: '#ff0000',
            highlightColor: '#ffff00'
          }
        ]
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
  const body = /<text x="([\d.]+)"[^>]*textLength="([\d.]+)"[^>]*data-line-index="0"/.exec(svg);
  expect(body).not.toBeNull();
  for (const kind of ['underline', 'highlight']) {
    const decoration = new RegExp(
      `<text x="([\\d.]+)"[^>]*textLength="([\\d.]+)"[^>]*data-office-decoration="${kind}"`
    ).exec(svg);
    expect(decoration).not.toBeNull();
    expect(decoration![1]).toBe(body![1]);
    expect(decoration![2]).toBe(body![2]);
  }
});

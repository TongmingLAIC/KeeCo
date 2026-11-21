import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/builtin/office/kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/builtin/office/kernel/src/document.js';
import { displayList } from '../../packages/plugins/src/builtin/office/kernel/src/render-tree.js';
import { renderSvg } from '../../packages/plugins/src/builtin/office/kernel/src/render.js';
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

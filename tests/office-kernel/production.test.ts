import { expect, test } from 'vitest';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/office-kernel/src/document.js';
import { createPresentation } from '../../packages/office-kernel/src/create.js';
import { composeDeck } from '../../packages/office-kernel/src/compose.js';
import { displayList, renderSvg } from '../../packages/office-kernel/src/render.js';
import { diagnoseLayout } from '../../packages/office-kernel/src/layout.js';
import { testHost } from './host.js';

test('F2-02 intra-run replace keeps the rest of the same run', () => {
  const opened = openDocument(createPresentation('Q1 Review'), testHost);
  const title = inspectDocument(opened).slides[0]?.elements.find((item) =>
    /title/i.test(item.name)
  );
  expect(title).toBeTruthy();
  const candidate = applyCommands(
    opened,
    [
      {
        type: 'replaceTextRange',
        elementId: title!.elementId,
        range: { startScalar: 0, endScalar: 2 },
        expectedText: 'Q1',
        text: 'Q2',
        stylePolicy: 'inheritRangeStart'
      }
    ],
    testHost
  );
  const next = inspectDocument(openDocument(candidate.output, testHost));
  const text =
    next.slides[0]?.elements.find((item) => item.elementId === title!.elementId)?.text ?? '';
  expect(text).toBe('Q2 Review');
  expect(candidate.certificate.f1).toBe('pass');
  expect(candidate.certificate.f2).toBe('pass');
});

test('F2-14 create a native deck with title body notes and extra slides', () => {
  const created = createPresentation('季度汇报');
  const opened = openDocument(created, testHost);
  expect(inspectDocument(opened).slides[0]?.elements[0]?.text ?? '').toMatch(/季度汇报/);
  const afterInsert = applyCommands(
    opened,
    [{ type: 'insertSlide', clientRef: 'page-2', title: '数据页' }],
    testHost
  );
  expect(afterInsert.model.slides.length).toBe(2);
  expect(afterInsert.certificate.f2).toBe('pass');
  const slideId = afterInsert.allocatedIds['page-2']!;
  expect(slideId).toBeTruthy();
  const withNotes = applyCommands(
    openDocument(afterInsert.output, testHost),
    [{ type: 'setNotes', slideId, text: '来源：财务月报' }],
    testHost
  );
  const zipText = new TextDecoder().decode(withNotes.output);
  expect(zipText).toMatch(/notesSlide/);
  expect(zipText).toMatch(/来源：财务月报/);
});

test('compose DeckPlan compiles to native slides', () => {
  const created = createPresentation('封面');
  const commands = composeDeck({
    title: '汇报',
    slides: [
      { clientRef: 's1', title: '目录', bullets: ['进展', '风险'], notes: '内部' },
      { clientRef: 's2', title: '结论', bullets: ['继续'] }
    ]
  });
  const candidate = applyCommands(openDocument(created, testHost), commands, testHost);
  expect(candidate.model.slides.length).toBe(3);
  expect(candidate.allocatedIds.s1).toBeTruthy();
  expect(candidate.allocatedIds.s2).toBeTruthy();
});

test('structured render emits SVG with full element coverage', () => {
  const opened = openDocument(createPresentation('预览'), testHost);
  const list = displayList(opened.model, opened.model.slides[0]!.slideId, opened.parts);
  const svg = renderSvg(list);
  expect(svg).toMatch(/<svg/);
  expect(svg).toMatch(/high-fidelity-vector/);
  expect(list.coverage.missing.length).toBe(0);
  expect(diagnoseLayout(opened.model).length > 0).toBe(true);
});

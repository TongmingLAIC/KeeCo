import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { openDocument, inspectDocument, type DeckPlan } from '@keeco/office-kernel';
import { createNodeHost } from '@keeco/office-kernel/node-host';
import { pptxEngine } from '../../packages/plugins/src/modules/office/service/src/formats-core.js';
import { OoxmlPackage } from '../../packages/plugins/src/modules/office/service/src/ooxml-package.js';

it('fills all body frames of an actual template page atomically without changing page identities or styles', () => {
  const content = readFileSync(
    new URL(
      '../../packages/plugins/src/modules/office/kernel/templates/weekly.pptx',
      import.meta.url
    )
  );
  const host = createNodeHost();
  const before = openDocument(content, host);
  const page = before.model.slides[2]!;
  const editable = page.elements.filter(
    (e) => e.kind === 'shape' && e.capability === 'editableVerified' && e.paragraphs.length
  );
  const title = editable.find((e) => /title/i.test(e.name))!;
  const bodies = editable.filter((e) => e !== title && /^body\b/i.test(e.name));
  expect(bodies.map((e) => e.name)).toEqual(['Body 核心结论', 'Body 问题与风险', 'Body 协同事项']);
  // Captions are page furniture: they stay while every box beneath them is filled.
  const captions = editable.filter((e) => e.name.startsWith('标签'));
  expect(captions.map((e) => e.text)).toEqual(['核心结论', '需要关注', '需要协同']);
  const plan: DeckPlan = {
    title: 'Weekly',
    designMode: 'preserveTemplate',
    reuseTemplateSlides: true,
    slides: [
      {
        title: '本周结论',
        clientRef: 'page3',
        templateSlideId: page.slideId,
        titleElementId: title.elementId,
        textBodies: [
          { elementId: bodies[0]!.elementId, paragraphs: ['登录故障已修复', '周一上线，无复发'] },
          { elementId: bodies[1]!.elementId, paragraphs: ['改期丢时段', '修复方案待评审'] },
          { elementId: bodies[2]!.elementId, paragraphs: ['需要运维排期'] }
        ]
      }
    ]
  };
  const result = pptxEngine.compose(content, structuredClone(plan), host, { singleSlide: true });
  const after = inspectDocument(openDocument(result.document, host));
  expect(after.slides.map((s) => s.slideId)).toEqual(before.model.slides.map((s) => s.slideId));
  expect(new OoxmlPackage(result.document).styleDigests()).toEqual(
    new OoxmlPackage(content).styleDigests()
  );
  const filled = after.slides[2]!.elements;
  const text = JSON.stringify(filled);
  for (const written of ['登录故障已修复', '改期丢时段', '修复方案待评审', '需要运维排期'])
    expect(text).toContain(written);
  for (const body of bodies) expect(text).not.toContain(body.paragraphs.at(-1)!.text);
  expect(filled.filter((e) => e.name.startsWith('标签')).map((e) => e.text)).toEqual([
    '核心结论',
    '需要关注',
    '需要协同'
  ]);
  // Each new line keeps the size of the template line at the same position.
  const conclusion = openDocument(result.document, host).model.slides[2]!.elements.find(
    (e) => e.name === 'Body 核心结论'
  )!;
  expect(conclusion.paragraphs.map((paragraph) => paragraph.fontSizePt)).toEqual([21, 12]);
  for (const elementId of [
    title.elementId,
    before.model.slides[0]!.elements[0]!.elementId,
    'missing'
  ]) {
    const invalid = structuredClone(plan);
    invalid.slides[0]!.textBodies![0]!.elementId = elementId;
    expect(() => pptxEngine.compose(content, invalid, host)).toThrow('textBodies target');
  }
  const duplicate = structuredClone(plan);
  duplicate.slides[0]!.textBodies![1]!.elementId = bodies[0]!.elementId;
  expect(() => pptxEngine.compose(content, duplicate, host)).toThrow(
    'unique inspected body targets'
  );
});

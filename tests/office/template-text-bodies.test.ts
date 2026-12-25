import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { openDocument, inspectDocument, type DeckPlan } from '@keeco/office-kernel';
import { createNodeHost } from '@keeco/office-kernel/node-host';
import { pptxEngine } from '../../packages/office/src/formats-core.js';
import { OoxmlPackage } from '../../packages/office/src/ooxml-package.js';

it('fills all body frames of an actual template page atomically without changing page identities or styles', () => {
  const content = readFileSync(
    new URL('../../packages/office-kernel/templates/weekly.pptx', import.meta.url)
  );
  const host = createNodeHost();
  const before = openDocument(content, host);
  const page = before.model.slides[3]!;
  const editable = page.elements.filter(
    (e) => e.kind === 'shape' && e.capability === 'editableVerified' && e.paragraphs.length
  );
  const title = editable.find((e) => /title/i.test(e.name))!;
  const bodies = editable.filter((e) => e !== title && /^body\b/i.test(e.name));
  expect(bodies.map((e) => e.name)).toEqual(
    expect.arrayContaining(['Body 存在问题', 'Body 下周安排'])
  );
  const [issues, plans] = ['Body 存在问题', 'Body 下周安排'].map((name) =>
    bodies.find((e) => e.name === name)!
  ) as [(typeof bodies)[number], (typeof bodies)[number]];
  // Captions are page furniture: they stay while every box beneath them is filled.
  const captions = editable.filter((e) => e.name.startsWith('标签'));
  expect(captions.map((e) => e.text)).toEqual(['里程碑', '存在问题', '下周安排']);
  const plan: DeckPlan = {
    title: 'Weekly',
    designMode: 'preserveTemplate',
    reuseTemplateSlides: true,
    slides: [
      {
        title: '重点项目进展',
        clientRef: 'page4',
        templateSlideId: page.slideId,
        titleElementId: title.elementId,
        textBodies: [
          { elementId: issues.elementId, paragraphs: ['改期丢时段', '修复方案待评审'] },
          { elementId: plans.elementId, paragraphs: ['需要运维排期'] }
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
  const filled = after.slides[3]!.elements;
  const text = JSON.stringify(filled);
  for (const written of ['改期丢时段', '修复方案待评审', '需要运维排期'])
    expect(text).toContain(written);
  for (const body of [issues, plans]) expect(text).not.toContain(body.paragraphs.at(-1)!.text);
  expect(filled.filter((e) => e.name.startsWith('标签')).map((e) => e.text)).toEqual([
    '里程碑',
    '存在问题',
    '下周安排'
  ]);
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
  duplicate.slides[0]!.textBodies![1]!.elementId = issues.elementId;
  expect(() => pptxEngine.compose(content, duplicate, host)).toThrow(
    'unique inspected body targets'
  );
});

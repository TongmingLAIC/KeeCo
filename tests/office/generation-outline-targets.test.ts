import { expect, it } from 'vitest';
import {
  planTemplateLayout,
  validateOutline
} from '../../packages/plugins/src/modules/office/service/src/generation.js';

const page = (id: string) => ({ title: id, purpose: 'Facts', templateSlideId: id });
const outline = {
  title: 'Template task',
  designMode: 'preserveTemplate' as const,
  pages: [page('source'), page('source')]
};
const slides = ['source', 'other', 'copy'].map((slideId) => ({ slideId }));
const state = {
  completedPages: 0,
  copies: [{ slideId: 'copy', of: 'source', fingerprint: 'unchanged' }]
};
const fingerprints = new Map([['copy', 'unchanged']]);

it('accepts a reusable prototype and rejects missing or destructive targets', () => {
  expect(() => validateOutline(outline, ['source'])).not.toThrow();
  expect(() => validateOutline(outline, ['other'])).toThrow('templateSlideId');
  expect(() => validateOutline({ ...outline, replaceExisting: true }, ['source'])).toThrow(
    'replaceExisting'
  );
});

it('reserves copies selected as new prototypes and never assigns a slide twice', () => {
  const plan = planTemplateLayout(
    [page('source'), page('source'), page('copy')],
    state,
    slides,
    fingerprints
  );
  expect(plan.bindings[0]).toBe('source');
  expect(plan.bindings[2]).toBe('copy');
  expect(plan.copies).toEqual([{ page: 1, of: 'source', clientRef: 'copy-2' }]);
  expect(plan.unused).toEqual([]);
});

it('reuses existing bindings and removes only unused unchanged copies', () => {
  expect(planTemplateLayout(outline.pages, state, slides, fingerprints).commands).toEqual([]);
  expect(planTemplateLayout([page('source')], state, slides, fingerprints).commands).toEqual([
    { type: 'deleteSlide', slideId: 'copy' }
  ]);
  expect(() =>
    planTemplateLayout([page('source')], state, slides, new Map([['copy', 'edited']]))
  ).toThrow('第 3 页');
});

it('refuses a missing completed slide even when the prototype still exists', () => {
  expect(() =>
    planTemplateLayout(
      [{ ...page('source'), slideId: 'absent' }],
      { ...state, completedPages: 1 },
      slides,
      fingerprints
    )
  ).toThrow('已不在文档中');
});

it('keeps an unlisted original at its position when a repeated layout adds a slide', () => {
  const originals = ['a', 'untouched', 'b'];
  const plan = planTemplateLayout(
    ['b', 'a', 'a'].map(page),
    { completedPages: 0 },
    originals.map((slideId) => ({ slideId })),
    new Map()
  );
  const order = [...originals];
  for (const command of plan.commands) {
    const inserted = command.type === 'duplicateSlide';
    const id = inserted ? command.clientRef! : command.slideId!;
    if (!inserted) order.splice(order.indexOf(id), 1);
    const position = command.afterSlideId
      ? order.indexOf(command.afterSlideId) + 1
      : inserted
        ? order.length
        : 0;
    order.splice(position, 0, id);
  }
  expect(order).toEqual(['b', 'untouched', 'a', 'copy-3']);
});

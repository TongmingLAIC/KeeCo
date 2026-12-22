import { expect, it } from 'vitest';
import { briefDocument } from '../packages/plugins/src/modules/knowledge-subscription/engine/host-adapter.mjs';

const emoji = '\u{1F600}';

it('does not store a lone surrogate when a brief headline cuts an emoji', () => {
  const document = briefDocument({
    report: {
      title: '2026-12-16 简报',
      items: [{ title: `a${emoji.repeat(250)}`, text: '一条可以排进简报的消息。' }]
    },
    articles: []
  });
  expect(document?.items[0]?.headline).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  expect(document?.items[0]?.headline.length).toBeLessThanOrEqual(500);
});

it('keeps a headline that already fits', () => {
  const document = briefDocument({
    report: {
      title: '2026-12-16 简报',
      items: [{ title: '完整标题', text: '一条可以排进简报的消息。' }]
    },
    articles: []
  });
  expect(document?.items[0]?.headline).toBe('完整标题');
});

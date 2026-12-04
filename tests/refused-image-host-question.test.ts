import { expect, it } from 'vitest';
import { refusedImageHostQuestion } from '../packages/plugins/src/modules/knowledge-subscription/engine/refused-image-hosts.mjs';

it('keeps a long refused-host question inside the popup limit', () => {
  const host = `${'cdn'.repeat(80)}.example`;
  const question = refusedImageHostQuestion('简报', host, ['来源'.repeat(40)]);
  expect(question.length).toBeLessThanOrEqual(160);
  expect(question.startsWith('配图域名「')).toBe(true);
  expect(question.endsWith('」未放行，是否放行？')).toBe(true);
});

import { expect, it } from 'vitest';
import { feishuTokenExpiryMs } from '../packages/plugins/src/modules/feishu/connection/token-lifetime.js';

const now = 1_700_000_000_000;

it('records a normal refresh lifetime as an absolute timestamp', () => {
  expect(feishuTokenExpiryMs(86_400, now)).toBe(now + 86_400_000);
});

it('rejects a lifetime that would overflow into a date that never expires', () => {
  expect(() => feishuTokenExpiryMs(Number.MAX_SAFE_INTEGER, now)).toThrow(/有效期无效/);
});

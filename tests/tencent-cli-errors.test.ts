import { expect, it } from 'vitest';
import { tencentCliLoginError } from '../packages/plugins/src/modules/tencent-meeting/tencent-cli-errors.js';
it('classifies official file logs without disclosing provider payloads', () => {
  const privatePayload = 'private_token_and_account';
  const result = tencentCliLoginError(
    `save user config failed: failed to load master key: ${privatePayload}`,
    1,
    false
  );
  expect(result).toContain('系统钥匙串');
  expect(result).not.toContain(privatePayload);
  expect(
    tencentCliLoginError(
      'polling authorization result failed: network error private_token',
      1,
      false
    )
  ).toContain('连接授权服务失败');
  expect(
    tencentCliLoginError('polling authorization result failed: private_token', 1, false)
  ).toContain('未能接收授权结果');
  expect(tencentCliLoginError('private_token', null, true)).toContain('已中断');
});

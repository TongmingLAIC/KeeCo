import { expect, it } from 'vitest';
import { ApiError } from '@keeco/shared/api/errors';
import { officeFailureMessage } from './officeFailureMessage';

const overflow =
  '文字内容超出当前文本框：对象 shape-1 的新文字约 3 行，原字号下约容纳 2 行，每行约 17 个汉字。';

it('surfaces the kernel guidance for rejected overflow edits', () => {
  const reason = new ApiError(400, overflow, { code: 'invalid_request', message: overflow });
  expect(officeFailureMessage(reason)).toBe(overflow);
});

it('keeps generic wording for developer-facing invalid requests', () => {
  const reason = new ApiError(400, 'Word command is invalid.', {
    code: 'invalid_request',
    message: 'Word command is invalid.'
  });
  expect(officeFailureMessage(reason)).toBe('修改内容无法提交，请检查所选内容后重试');
});

it('reads the guidance from the error message when the body carries none', () => {
  const reason = new ApiError(400, overflow, { code: 'invalid_request' });
  expect(officeFailureMessage(reason)).toBe(overflow);
});

it('passes through unknown errors untouched', () => {
  expect(officeFailureMessage(new Error('boom'))).toBe('boom');
  expect(officeFailureMessage('nope', '文档操作失败')).toBe('文档操作失败');
});

it('names internal document-change codes in the UI language', () => {
  const changed = officeFailureMessage(new Error('office_document_changed'));
  expect(changed).toContain('文档已切换或内容已变化');
  expect(changed).not.toContain('office_document_changed');
  const missing = officeFailureMessage(new Error('Missing document identity'));
  expect(missing).toContain('缺少文档标识');
  expect(missing).not.toContain('Missing document identity');
});

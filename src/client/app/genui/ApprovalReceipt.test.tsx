import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { ApprovalReceipt } from './ApprovalReceipt';
afterEach(cleanup);
it('keeps the decision time in a collapsed authorization result', () => {
  const decidedAt = '2026-12-02T06:00:00.000Z';
  render(
    <ApprovalReceipt
      title="编辑文档"
      result="已允许"
      decidedAt={decidedAt}
      status="approved"
      label="授权结果"
    />
  );
  const receipt = screen.getByLabelText('授权结果');
  expect(receipt.tagName).toBe('DETAILS');
  expect(receipt.hasAttribute('open')).toBe(false);
  expect(receipt.querySelector('summary')?.textContent).toBe('编辑文档已允许');
  expect(receipt.querySelector('time')?.dateTime).toBe(decidedAt);
});

it('shows the recorded decision without an empty disclosure when the time is missing', () => {
  render(<ApprovalReceipt title="编辑文档" result="已拒绝" status="rejected" label="授权结果" />);
  const receipt = screen.getByLabelText('授权结果');
  expect(receipt.textContent).toBe('编辑文档已拒绝');
  expect(receipt.querySelector('summary')).toBeNull();
});

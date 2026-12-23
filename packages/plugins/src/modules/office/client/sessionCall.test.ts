import { describe, expect, it } from 'vitest';
import { officeRecordedTool } from './sessionCall';

describe('Office call PDF commands', () => {
  it('localizes PDF command types instead of leaking the raw command name', () => {
    // The PDF engine implements these commands (pdf-edits.ts); the session call
    // view must name them like the other Office commands, not print the raw type.
    const result = officeRecordedTool.present!(
      { format: 'pdf', commands: [{ type: 'rotatePdfPage', page: 1, degrees: 90 }] },
      {},
      'transact',
      'succeeded',
      'zh-CN'
    );
    const text = JSON.stringify(result.input);
    expect(text).toContain('旋转 PDF 页面');
    expect(text).not.toContain('rotatePdfPage');
    // The PDF command's own fields are named too, not printed as raw keys.
    expect(text).toContain('页码');
    expect(text).toContain('旋转角度');
    expect(text).not.toContain('"degrees"');
  });
});

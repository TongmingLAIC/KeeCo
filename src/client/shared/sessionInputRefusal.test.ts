import { describe, expect, it } from 'vitest';
import { sessionInputRefusalLabel } from './sessionInputRefusal';

describe('sessionInputRefusalLabel', () => {
  it('names server refusal codes in Chinese', () => {
    expect(sessionInputRefusalLabel('unknown_side_effect')).toBe(
      '有一项操作的结果尚未确认，请先核对操作结果再重试。'
    );
    expect(sessionInputRefusalLabel('steer_not_supported')).toBe(
      '当前任务不接受追加消息，请改为排队发送。'
    );
    expect(sessionInputRefusalLabel('companion_policy_retired')).toBe(
      '原常驻设置已停用，消息未发送。'
    );
  });

  it('keeps a Chinese reason and names any code embedded in it', () => {
    expect(
      sessionInputRefusalLabel(
        '会话自动压缩未完成，原始历史已保留，请重试。（原因: session_auto_compaction_unauthorized）'
      )
    ).toBe(
      '会话自动压缩未完成，原始历史已保留，请重试。（原因: 会话已变化，自动压缩未执行，请重新发送。）'
    );
    expect(
      sessionInputRefusalLabel('当前工作流尚未验证问答或计划模式约束，请使用原生会话或选择执行。')
    ).toBe('当前工作流尚未验证问答或计划模式约束，请使用原生会话或选择执行。');
  });

  it('falls back to Chinese copy for unknown and missing reasons', () => {
    expect(sessionInputRefusalLabel('some_future_code')).toBe(
      '消息未被接收，请检查会话状态后重试。'
    );
    expect(sessionInputRefusalLabel('some_future_code')).not.toMatch(/some_future_code/);
    expect(sessionInputRefusalLabel(null)).toBe('消息未被接收。');
    expect(sessionInputRefusalLabel('  ')).toBe('消息未被接收。');
  });
});

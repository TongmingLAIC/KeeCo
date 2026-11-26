import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionTaskHandoff } from './SessionTaskHandoff';
import type { TaskHandoffView } from './taskHandoff';

const handoff: TaskHandoffView = {
  itemId: 'handoff-1',
  runId: 'run-1',
  inputSeq: 3,
  mode: 'plan',
  task: '先梳理登录流程的依赖'
};

afterEach(cleanup);

describe('SessionTaskHandoff', () => {
  it.each([
    ['plan', '助手建议先制定方案', '制定方案'],
    ['execute', '助手建议开始执行', '开始执行'],
    ['goal', '助手建议设为目标', '设为目标']
  ] as const)('offers the %s proposal for the person to decide', (mode, label, adopt) => {
    const onAdopt = vi.fn();
    const onDismiss = vi.fn();
    render(
      <SessionTaskHandoff handoff={{ ...handoff, mode }} onAdopt={onAdopt} onDismiss={onDismiss} />
    );
    const card = screen.getByRole('status');
    expect(card.getAttribute('data-mode')).toBe(mode);
    expect(card.textContent).toContain(label);
    expect(card.textContent).toContain('先梳理登录流程的依赖');
    expect(onAdopt).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: adopt }));
    expect(onAdopt).toHaveBeenCalledOnce();
    expect(onAdopt).toHaveBeenCalledWith({ ...handoff, mode });
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '暂不' }));
    expect(onDismiss).toHaveBeenCalledWith('handoff-1');
    expect(onAdopt).toHaveBeenCalledOnce();
  });

  it('shows the reason only when the assistant gave one', () => {
    const props = { onAdopt: vi.fn(), onDismiss: vi.fn() };
    const first = render(<SessionTaskHandoff handoff={handoff} {...props} />);
    expect(screen.queryByText(/涉及三处鉴权改动/)).toBeNull();
    first.unmount();
    render(
      <SessionTaskHandoff
        handoff={{ ...handoff, mode: 'goal', reason: '涉及三处鉴权改动，需要多轮验证。' }}
        {...props}
      />
    );
    expect(screen.getByRole('status').textContent).toContain('涉及三处鉴权改动，需要多轮验证。');
  });

  it('keeps adoption unavailable with its reason while the session cannot send', () => {
    const onAdopt = vi.fn();
    render(
      <SessionTaskHandoff
        handoff={handoff}
        disabledReason="当前会话不可发送。"
        onAdopt={onAdopt}
        onDismiss={vi.fn()}
      />
    );
    const adopt = screen.getByRole('button', { name: '制定方案' }) as HTMLButtonElement;
    expect(adopt.disabled).toBe(true);
    expect(adopt.getAttribute('title')).toBe('当前会话不可发送。');
    fireEvent.click(adopt);
    expect(onAdopt).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: '暂不' }) as HTMLButtonElement).disabled).toBe(
      false
    );
  });
});

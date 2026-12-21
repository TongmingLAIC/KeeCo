import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { MeetingCompanionView } from './MeetingCompanion';
import type { CompanionModel } from './companion';

const model = (patch: Partial<CompanionModel> = {}): CompanionModel => ({
  meetingId: 'm',
  phase: 'listening',
  elapsedMs: 61_000,
  quiet: false,
  topic: '分工确认',
  trail: [{ topic: '分工确认', summary: '登录模块谁来修', startMs: 0, current: true }],
  entries: [],
  allowance: 0.8,
  asking: false,
  askError: '',
  recap: {
    organized: true,
    decisions: ['周三提测'],
    actions: [],
    questions: [],
    requirements: [],
    issues: [],
    risks: []
  },
  ...patch
});
const intents = () => ({
  setQuiet: vi.fn(),
  muteKind: vi.fn(),
  mark: vi.fn(),
  ask: vi.fn(),
  end: vi.fn(),
  openRecord: vi.fn()
});
const remark = {
  id: 'w1',
  at: '2026-01-01T00:00:01.000Z',
  kind: 'question' as const,
  label: '有人提问',
  text: '登录模块谁来修？'
};

it('stays a capsule until a new remark arrives, and mutes that kind on request', () => {
  const actions = intents();
  const view = render(<MeetingCompanionView model={model()} intents={actions} />);
  expect(screen.getByRole('button', { name: '展开友声面板' }).textContent).toContain('分工确认');
  expect(screen.queryByRole('status', { name: '友声回应' })).toBeNull();
  view.rerender(<MeetingCompanionView model={model({ entries: [remark] })} intents={actions} />);
  expect(screen.getByRole('status', { name: '友声回应' }).textContent).toContain(
    '登录模块谁来修？'
  );
  fireEvent.click(screen.getByRole('button', { name: '这类少提醒' }));
  expect(actions.muteKind).toHaveBeenCalledWith('question');
  expect(screen.queryByRole('status', { name: '友声回应' })).toBeNull();
});

it('asks from the panel and closes with a recap once listening ends', () => {
  const actions = intents();
  const view = render(<MeetingCompanionView model={model()} intents={actions} />);
  fireEvent.click(screen.getByRole('button', { name: '展开友声面板' }));
  fireEvent.change(screen.getByLabelText('问友声'), { target: { value: '哪天提测？' } });
  fireEvent.click(screen.getByRole('button', { name: '问' }));
  expect(actions.ask).toHaveBeenCalledWith('哪天提测？');
  fireEvent.click(screen.getByRole('button', { name: '结束聆听' }));
  expect(actions.end).toHaveBeenCalled();
  view.rerender(<MeetingCompanionView model={model({ phase: 'ended' })} intents={actions} />);
  expect(screen.getByRole('region', { name: '友声收尾' }).textContent).toContain('周三提测');
  fireEvent.click(screen.getByRole('button', { name: '看完整记录' }));
  expect(actions.openRecord).toHaveBeenCalled();
});

it('keeps requirements, issues and risks in the recap, not only decisions', () => {
  const actions = intents();
  const view = render(<MeetingCompanionView model={model()} intents={actions} />);
  view.rerender(
    <MeetingCompanionView
      model={model({
        phase: 'ended',
        recap: {
          organized: true,
          decisions: [],
          actions: [],
          questions: [],
          requirements: ['导出要支持 CSV'],
          issues: ['登录偶发超时'],
          risks: ['第三方接口可能延期']
        }
      })}
      intents={actions}
    />
  );
  // The full record renders requirements/issues/risks (surfaces.tsx); the recap
  // must keep them too and not claim the meeting had nothing worth recording.
  const recap = screen.getByRole('region', { name: '友声收尾' });
  expect(recap.textContent).toContain('导出要支持 CSV');
  expect(recap.textContent).toContain('登录偶发超时');
  expect(recap.textContent).toContain('第三方接口可能延期');
  expect(recap.textContent).not.toContain('这场没有需要记下的结论');
});

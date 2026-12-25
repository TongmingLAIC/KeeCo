import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { SessionOptimizationView, SessionOptimizationCatalog } from '@keeco/contracts';
import { SessionOptimizationCards } from './SessionOptimizationCards';
afterEach(cleanup);
const job: SessionOptimizationView = {
  id: 'server-job',
  kind: 'skill',
  version: 1,
  state: 'ready',
  origin: { requirement: '优化' },
  budget: { maxIterations: 2, maxModelCalls: 50, maxTokens: 500000, maxWallTimeMs: 120000 },
  usage: { calls: 0, tokens: 0, reservedTokens: 0, unknownCalls: 0 },
  candidates: [],
  cancelRequested: false,
  baseline: {
    entityId: 'server-skill',
    revisionId: 'server-revision',
    digest: 'digest',
    name: '增长率技能',
    instruction: '原指令'
  },
  suite: { id: 'server-suite', digest: 'digest', developmentCount: 8, holdoutCount: 8, repeats: 1 }
};
const catalog: SessionOptimizationCatalog = {
  skills: [
    { id: 'server-skill', name: '增长率技能' },
    { id: 'other-skill', name: '汇总技能' }
  ],
  agents: [{ id: 'server-agent', name: '分析助手' }],
  suites: [
    { id: 'server-suite', name: '通用评测' },
    { id: 'skill-suite', name: '增长率评测', skillId: 'server-skill' }
  ]
};
function host(j = job, resources?: SessionOptimizationCatalog) {
  return {
    jobs: [j],
    catalog: resources,
    busyId: undefined,
    error: undefined,
    onHumanInput: vi.fn(),
    action: vi.fn(),
    decide: vi.fn(),
    createSuite: vi.fn()
  };
}
it.each(['skill', 'agent'] as const)(
  'configures %s using searchable resource and suite selectors',
  async (kind) => {
    const h = host(
      { ...job, kind, state: 'collecting', baseline: undefined, suite: undefined },
      catalog
    );
    render(<SessionOptimizationCards {...h} />);
    const save = screen.getByRole('button', { name: '保存设置' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    const target = screen.getByRole('combobox', { name: '优化对象' });
    fireEvent.mouseDown(target);
    fireEvent.change(target, { target: { value: kind === 'skill' ? '增长' : '分析' } });
    fireEvent.click(await screen.findByText(kind === 'skill' ? '增长率技能' : '分析助手'));
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '评测用例' }));
    fireEvent.click(await screen.findByText('通用评测'));
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(h.action).toHaveBeenCalledWith(h.jobs[0], 'configure', {
      expectedVersion: 1,
      targetId: kind === 'skill' ? 'server-skill' : 'server-agent',
      suiteId: 'server-suite',
      budget: job.budget
    });
    h.action.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '停止优化' }));
    expect(h.action).toHaveBeenCalledExactlyOnceWith(h.jobs[0], 'cancel');
  }
);
it('clears an incompatible skill suite when switching the target', async () => {
  const h = host(
    { ...job, state: 'collecting', suite: { ...job.suite!, id: 'skill-suite' } },
    catalog
  );
  render(<SessionOptimizationCards {...h} />);
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '优化对象' }));
  fireEvent.click(await screen.findByText('汇总技能'));
  expect((screen.getByRole('button', { name: '保存设置' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '评测用例' }));
  expect(screen.queryByText('增长率评测')).toBeNull();
  fireEvent.click(await screen.findByText('通用评测'));
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  expect(h.action).toHaveBeenCalledWith(
    h.jobs[0],
    'configure',
    expect.objectContaining({ targetId: 'other-skill', suiteId: 'server-suite' })
  );
});
it('allows clearing the token limit and preserves an explicitly configured limit', () => {
  const h = host({ ...job, state: 'collecting' }, catalog);
  const view = render(<SessionOptimizationCards {...h} />);
  const input = screen.getByRole('spinbutton', { name: 'Token 上限' }) as HTMLInputElement;
  expect(input.value).toBe('500000');
  fireEvent.change(input, { target: { value: '' } });
  expect(input.placeholder).toBe('不限');
  expect(input.required).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  expect(h.action).toHaveBeenLastCalledWith(
    h.jobs[0],
    'configure',
    expect.objectContaining({
      budget: { ...job.budget, maxTokens: null }
    })
  );
  fireEvent.change(input, { target: { value: '100000' } });
  fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
  expect(h.action).toHaveBeenLastCalledWith(
    h.jobs[0],
    'configure',
    expect.objectContaining({
      budget: { ...job.budget, maxTokens: 100000 }
    })
  );
  view.rerender(
    <SessionOptimizationCards
      {...host({ ...job, budget: { ...job.budget, maxTokens: null } }, catalog)}
    />
  );
  expect(screen.getByText(/Token 不限/)).toBeTruthy();
});
it('keeps one visible stop action when editing a ready optimization', async () => {
  render(<SessionOptimizationCards {...host(job, catalog)} />);
  fireEvent.click(screen.getByText('调整设置'));
  await waitFor(() => expect(screen.queryByRole('button', { name: '开始优化' })).toBeNull());
  expect(screen.getAllByRole('button', { name: '停止优化' })).toHaveLength(1);
  expect(screen.getByRole('button', { name: '保存设置' })).toBeTruthy();
  fireEvent.click(screen.getByText('调整设置'));
  await waitFor(() => expect(screen.getByRole('button', { name: '开始优化' })).toBeTruthy());
  expect(screen.getAllByRole('button', { name: '停止优化' })).toHaveLength(1);
});
it('keeps budget approval and cancellation in the conversation', () => {
  const h = host();
  render(<SessionOptimizationCards {...h} />);
  expect(screen.getByText(/模型调用可能计费/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '开始优化' }));
  expect(h.action).toHaveBeenCalledWith(job, 'run', { expectedVersion: 1 });
  fireEvent.click(screen.getByRole('button', { name: '停止优化' }));
  expect(h.action).toHaveBeenCalledWith(job, 'cancel');
});
it('only offers adoption for measured review, never for running or insufficient evidence', () => {
  const h = host({
    ...job,
    state: 'reviewing',
    review: { id: 'review', digest: 'exact', expiresAt: '2026-10-11T00:00:00Z' }
  });
  const view = render(<SessionOptimizationCards {...h} />);
  fireEvent.click(screen.getByRole('button', { name: '确认采用到个人库' }));
  expect(h.decide).toHaveBeenCalledWith(h.jobs[0], 'adopt');
  view.rerender(<SessionOptimizationCards {...host({ ...job, state: 'running' })} />);
  expect(screen.queryByRole('button', { name: '确认采用到个人库' })).toBeNull();
  expect(screen.getByRole('button', { name: '停止优化' })).toBeTruthy();
});
it('shows both exact instruction versions and tested candidate hypothesis', () => {
  render(
    <SessionOptimizationCards
      {...host({
        ...job,
        state: 'reviewing',
        bestId: 'candidate',
        candidates: [
          {
            id: 'candidate',
            parentId: null,
            digest: 'digest2',
            instruction: '改进指令',
            hypothesis: '处理零分母'
          }
        ]
      })}
    />
  );
  expect(screen.getByText('原指令')).toBeTruthy();
  expect(screen.getByText('改进指令')).toBeTruthy();
  expect(screen.getAllByText(/处理零分母/).length).toBeGreaterThan(0);
});

it('shows the open benchmark limitation and no-Skill development control', () => {
  render(
    <SessionOptimizationCards
      {...host({
        ...job,
        suite: {
          ...job.suite!,
          benchmark: { name: 'SkillsBench 文档任务', limitations: ['public tasks'] }
        },
        noSkillEvidence: { id: 'server-evidence', score: 0, criticalFailures: 1, trials: [] }
      })}
    />
  );
  expect(screen.getByText(/SkillsBench 文档任务/).textContent).toContain(
    '使用这组任务检查技能的实际表现'
  );
  expect(screen.getByText(/不使用技能时的测试得分/).textContent).toContain('0%');
});

it('names unknown optimization states and result reasons in Chinese instead of leaking raw codes', () => {
  const evidence = { id: 'evidence', score: 0.5, criticalFailures: 0, trials: [] };
  render(
    <SessionOptimizationCards
      {...host({
        ...job,
        state: 'future_state' as never,
        final: {
          baseline: evidence,
          candidate: evidence,
          eligible: false,
          reasons: ['future_reason']
        }
      })}
    />
  );
  expect(screen.getByText('状态待确认')).toBeTruthy();
  expect(screen.getByText('优化结果说明待补充，请查看候选与验证记录。')).toBeTruthy();
  expect(screen.queryByText(/future_/)).toBeNull();
});

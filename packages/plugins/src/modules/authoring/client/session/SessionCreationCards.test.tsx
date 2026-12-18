import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { SessionCreationView } from '@keeco/contracts';
import { SessionCreationCards } from './SessionCreationCards';
afterEach(cleanup);
const job: SessionCreationView = {
  id: 'server-job',
  command: 'agent-creator',
  version: 5,
  state: 'awaiting_confirmation',
  artifacts: [
    {
      key: 'skill',
      kind: 'skill',
      entityId: 'server-skill',
      name: '增长率',
      summary: '计算增长率',
      instruction: '除以上期',
      dependencies: [],
      tests: [{ input: '10 与 5', expectation: '100%', output: '100%', passed: true }]
    },
    {
      key: 'agent',
      kind: 'agent',
      entityId: 'server-agent',
      name: '销售分析员',
      summary: '分析销售',
      instruction: '使用技能',
      dependencies: ['skill'],
      tests: [{ input: '分析销售', expectation: '结果', output: '结果', passed: true }]
    }
  ],
  confirmation: {
    id: 'server-confirmation',
    digest: 'digest',
    expiresAt: '2026-10-11T00:00:00Z',
    accepted: false
  }
};
describe('same-conversation creation results', () => {
  it('shows active sample and model round without presenting progress as test success', () => {
    render(
      <SessionCreationCards
        creations={[
          {
            ...job,
            state: 'testing',
            confirmation: undefined,
            artifacts: [
              {
                ...job.artifacts[1]!,
                tests: [{ input: '读取来源', expectation: '短报告' }],
                testProgress: {
                  exampleIndex: 0,
                  total: 2,
                  completed: 0,
                  phase: 'executing',
                  detail: '模型第 3 轮',
                  startedAt: '2026-10-12T00:00:00Z',
                  updatedAt: '2026-10-12T00:00:10Z'
                }
              }
            ]
          }
        ]}
        onDecision={vi.fn()}
      />
    );
    expect(screen.getByText(/已完成 0\/2 个测试样例/).textContent).toContain(
      '正在执行第 1 个 · 模型第 3 轮'
    );
    expect(screen.queryByText('测试通过')).toBeNull();
    expect(screen.queryByRole('button', { name: '确认发布' })).toBeNull();
  });
  it('shows an interrupted test without claiming evaluation failure or success', () => {
    render(
      <SessionCreationCards
        creations={[
          {
            ...job,
            state: 'test_interrupted',
            confirmation: undefined,
            artifacts: [],
            failure: '测试已中断，草稿已保留。'
          }
        ]}
        onDecision={vi.fn()}
      />
    );
    expect(screen.getByRole('status').textContent).toContain('测试已中断');
    expect(screen.queryByText('需要修复测试')).toBeNull();
    expect(screen.queryByText('测试已通过')).toBeNull();
  });
  it('shows reviewed source scope and the pinned Skill version before publication', () => {
    const researchJob = {
      ...job,
      artifacts: job.artifacts.map((artifact) =>
        artifact.kind === 'agent'
          ? {
              ...artifact,
              updatesExisting: true,
              research: {
                sources: [{ url: 'https://example.org/paper', scope: 'page' as const }],
                htmlReports: true
              },
              skillBindings: [{ id: 'server-skill', revisionId: 'pinned-skill-revision' }]
            }
          : artifact
      )
    };
    render(<SessionCreationCards creations={[researchJob]} onDecision={vi.fn()} />);
    expect(screen.getByText('更新已有智能体，确认发布后新版本生效。')).toBeTruthy();
    expect(
      screen
        .getByRole('link', { name: 'https://example.org/paper', hidden: true })
        .getAttribute('href')
    ).toBe('https://example.org/paper');
    expect(screen.getByText(/仅此页面/)).toBeTruthy();
    expect(screen.getByText(/pinned-skill-revision/).closest('details')?.open).toBe(false);
  });
  it('shows automatic repair evidence in the existing card without granting publication', () => {
    const decide = vi.fn();
    render(
      <SessionCreationCards
        creations={[
          {
            ...job,
            repairs: [
              {
                id: 'server-repair',
                artifactKey: 'skill',
                status: 'passed',
                instructionBefore: '旧指令',
                instructionAfter: '新指令',
                hypothesis: '补充零分母处理'
              }
            ]
          }
        ]}
        onDecision={decide}
      />
    );
    expect(screen.getByText('自动优化')).toBeTruthy();
    expect(screen.getByText('复测通过')).toBeTruthy();
    expect(screen.getByText('旧指令')).toBeTruthy();
    expect(screen.getByText('新指令')).toBeTruthy();
    expect(screen.getByText('根据本次创建样例修复，发布仍需你确认。')).toBeTruthy();
    expect(decide).not.toHaveBeenCalled();
  });
  it('offers explicit continuation only after settled cancellation and displays reference material', () => {
    const resume = vi.fn();
    const stopped = {
      ...job,
      state: 'cancelled',
      resumable: true,
      artifacts: job.artifacts.map((artifact) => ({
        ...artifact,
        references: [{ title: '口径', content: '统一使用不含税收入' }]
      }))
    };
    const { rerender } = render(
      <SessionCreationCards creations={[stopped]} onDecision={vi.fn()} onResume={resume} />
    );
    fireEvent.click(screen.getByRole('button', { name: '继续创建' }));
    expect(resume).toHaveBeenCalledWith(stopped);
    expect(screen.getAllByText('统一使用不含税收入')).toHaveLength(2);
    expect(screen.getByText('继续后仍需重新测试并确认发布。')).toBeTruthy();
    rerender(
      <SessionCreationCards
        creations={[{ ...stopped, state: 'cancelling', resumable: false }]}
        onDecision={vi.fn()}
        onResume={resume}
      />
    );
    expect(screen.queryByRole('button', { name: '继续创建' })).toBeNull();
  });
  it('distinguishes a preserved but inactive Agent revision from a usable publication', () => {
    const stopped = {
      ...job,
      state: 'cancelled',
      artifacts: job.artifacts.map((artifact) => ({
        ...artifact,
        publication: {
          revisionId: `revision-${artifact.key}`,
          activated: artifact.kind === 'skill'
        }
      }))
    };
    render(<SessionCreationCards creations={[stopped]} onDecision={vi.fn()} onUse={vi.fn()} />);
    expect(screen.getByText('版本已保留，当前不可用')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '试用智能体' })).toBeNull();
    expect(screen.getByRole('button', { name: '使用技能：增长率' })).toBeTruthy();
  });
  it('can request cancellation while publication is busy and never represents an in-flight write as rolled back', () => {
    const cancel = vi.fn();
    const { rerender } = render(
      <SessionCreationCards
        creations={[{ ...job, state: 'publishing' }]}
        busyId={job.id}
        onDecision={vi.fn()}
        onCancel={cancel}
      />
    );
    const stop = screen.getByRole('button', { name: '停止创建' }) as HTMLButtonElement;
    expect(stop.disabled).toBe(false);
    fireEvent.click(stop);
    expect(cancel).toHaveBeenCalledTimes(1);
    rerender(
      <SessionCreationCards
        creations={[{ ...job, state: 'cancelling' }]}
        onDecision={vi.fn()}
        onCancel={cancel}
      />
    );
    expect(
      screen.getByText('后续步骤已停止，正在等待当前步骤的结果。已发布内容不会撤回。')
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: '确认发布' })).toBeNull();
    expect(screen.queryByRole('button', { name: '停止创建' })).toBeNull();
  });
  it('prepares a Skill-only review and makes the excluded Agent explicit before confirmation', () => {
    const prepare = vi.fn();
    const decide = vi.fn();
    const { rerender } = render(
      <SessionCreationCards creations={[job]} onDecision={decide} onPrepare={prepare} />
    );
    const prepareSkill = screen.getByRole('button', { name: '仅准备发布技能：增长率' });
    expect(prepareSkill.classList.contains('ant-btn-variant-text')).toBe(true);
    fireEvent.click(prepareSkill);
    expect(prepare).toHaveBeenCalledWith(job, ['skill']);
    expect(decide).not.toHaveBeenCalled();
    const selected = { ...job, confirmation: { ...job.confirmation!, artifactKeys: ['skill'] } };
    rerender(
      <SessionCreationCards creations={[selected]} onDecision={decide} onPrepare={prepare} />
    );
    expect(screen.getByText('本次保留草稿')).toBeTruthy();
    expect(screen.getByText('确认后，1 项内容将加入你的个人库。其余内容保留为草稿。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认发布' }));
    expect(decide).toHaveBeenCalledWith(selected, 'publish');
    fireEvent.click(screen.getByRole('button', { name: '改为全部发布' }));
    expect(prepare).toHaveBeenLastCalledWith(selected);
  });
  it('uses an already published Skill while retaining and later reviewing the remaining Agent', () => {
    const prepare = vi.fn();
    const use = vi.fn();
    const selected = {
      ...job,
      state: 'tested',
      artifacts: job.artifacts.map((artifact, index) =>
        index
          ? artifact
          : { ...artifact, publication: { revisionId: 'skill-revision', activated: true } }
      )
    };
    render(
      <SessionCreationCards
        creations={[selected]}
        onDecision={vi.fn()}
        onPrepare={prepare}
        onUse={use}
      />
    );
    expect(screen.getByText('部分已发布，其余为草稿')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '使用技能：增长率' }));
    expect(use).toHaveBeenCalledWith(selected.artifacts[0]);
    fireEvent.click(screen.getByRole('button', { name: '准备发布剩余内容' }));
    expect(prepare).toHaveBeenCalledWith(selected);
    expect(screen.queryByRole('button', { name: '确认发布' })).toBeNull();
  });
  it('uses the exact published artifact in this conversation without navigation', () => {
    const use = vi.fn();
    const published = {
      ...job,
      state: 'published',
      artifacts: job.artifacts.map((artifact) => ({
        ...artifact,
        publication: { revisionId: `revision-${artifact.key}`, activated: true }
      }))
    };
    const { container } = render(
      <SessionCreationCards creations={[published]} onDecision={vi.fn()} onUse={use} />
    );
    fireEvent.click(screen.getByRole('button', { name: '试用智能体' }));
    expect(use).toHaveBeenLastCalledWith(published.artifacts[1]);
    fireEvent.click(screen.getByRole('button', { name: '使用技能：增长率' }));
    expect(use).toHaveBeenLastCalledWith(published.artifacts[0]);
    expect(container.querySelector('a')).toBeNull();
  });
  it('previews the Agent and generated Skill, then confirms that exact set without navigation', () => {
    const decide = vi.fn();
    const { container } = render(<SessionCreationCards creations={[job]} onDecision={decide} />);
    expect(screen.getByText('个人库 · 2 项产物')).toBeTruthy();
    expect(screen.getByText('除以上期')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认发布' }));
    expect(decide).toHaveBeenCalledWith(job, 'publish');
    expect(container.querySelector('a')).toBeNull();
  });
  it('keeps drafts and prevents duplicate decisions while a publication is in flight', () => {
    const decide = vi.fn();
    const { rerender } = render(<SessionCreationCards creations={[job]} onDecision={decide} />);
    fireEvent.click(screen.getByRole('button', { name: '仅保存草稿' }));
    expect(decide).toHaveBeenCalledWith(job, 'keep_draft');
    rerender(<SessionCreationCards creations={[job]} busyId={job.id} onDecision={decide} />);
    expect((screen.getByRole('button', { name: '正在处理…' }) as HTMLButtonElement).disabled).toBe(
      true
    );
  });
  it('shows partial publication honestly and offers resume without undoing published dependencies', () => {
    const partial = {
      ...job,
      state: 'partial',
      confirmation: { ...job.confirmation!, accepted: true, humanText: '发布吧' },
      artifacts: job.artifacts.map((artifact, index) =>
        index
          ? artifact
          : { ...artifact, publication: { revisionId: 'server-revision', activated: true } }
      )
    };
    render(<SessionCreationCards creations={[partial]} onDecision={vi.fn()} />);
    expect(screen.getByText('部分已发布')).toBeTruthy();
    expect(screen.getByRole('button', { name: '继续发布' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '仅保存草稿' })).toBeNull();
    expect(screen.getByText('你的决定：发布吧')).toBeTruthy();
  });
});

it('shows task assumptions and three choices without asking a second publication question', () => {
  const decide = vi.fn();
  const withNotes = {
    ...job,
    requirements: {
      summary: '研究给定资料',
      constraints: ['不联网'],
      assumptions: ['中文报告'],
      declined: ['不要再问格式'],
      openQuestions: []
    }
  };
  const { rerender } = render(
    <SessionCreationCards creations={[withNotes]} onDecision={decide} onPrepare={vi.fn()} />
  );
  expect(screen.getByText('不联网')).toBeTruthy();
  expect(screen.getByText('不要再问格式')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '继续优化' }));
  expect(decide).toHaveBeenCalledWith(withNotes, 'continue_refining');
  expect(screen.getByRole('button', { name: '确认发布' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '仅保存草稿' })).toBeTruthy();
  rerender(
    <SessionCreationCards
      creations={[
        {
          ...withNotes,
          state: 'tested',
          confirmation: undefined,
          reviewChoice: { decision: 'continue_refining', at: '2026-10-11T00:00:00Z' }
        }
      ]}
      onDecision={decide}
      onPrepare={vi.fn()}
    />
  );
  expect(screen.getByText(/说明想改进的目标/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '确认发布' })).toBeNull();
});

it('shows native benchmark and no-Skill results separately from requirement examples', () => {
  render(
    <SessionCreationCards
      creations={[
        {
          ...job,
          artifacts: [
            {
              ...job.artifacts[0]!,
              benchmark: {
                name: 'SkillsBench 文档任务',
                noSkillScore: 0,
                developmentScore: 1,
                finalScore: 1,
                passed: true,
                evidenceIds: ['server-evidence'],
                limitations: ['public tasks']
              }
            }
          ]
        }
      ]}
      onDecision={vi.fn()}
    />
  );
  expect(screen.getByLabelText('开放基准评价').textContent).toContain('技能测试');
  expect(screen.getByText('历史测试记录').closest('details')?.open).toBe(false);
  expect(screen.getByLabelText('开放基准评价').textContent).toContain('server-evidence');
});

it('shows the saved sandbox selection and sends a versioned change without optimistic success', async () => {
  const onExecution = vi.fn();
  const selected = { ...job, artifacts: [{ ...job.artifacts[1]!, sandbox: true }] };
  render(
    <SessionCreationCards creations={[selected]} onExecution={onExecution} onDecision={vi.fn()} />
  );
  const choice = screen.getByRole('combobox', { name: '智能体运行方式' });
  expect(choice.closest('.ant-select')?.textContent).toContain('沙箱运行');
  fireEvent.mouseDown(choice);
  fireEvent.click(
    await screen.findByText('受控本机运行', { selector: '.ant-select-item-option-content' })
  );
  expect(onExecution).toHaveBeenCalledWith(selected, false);
  expect(choice.closest('.ant-select')?.textContent).toContain('沙箱运行');
});

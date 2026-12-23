import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CollaborationPrimaryItem } from './collaborationPrimaryProjection';
import { CollaborationInteractionMessage } from './CollaborationInteractionMessage';

afterEach(cleanup);

type InteractionItem = Extract<CollaborationPrimaryItem, { kind: 'interaction' }>;

const pendingInput: InteractionItem = {
  kind: 'interaction',
  id: 'q-1',
  runId: 'run-1',
  sourceEventId: 'q-1',
  interactionKind: 'input',
  interactionId: 'q-1',
  state: 'pending',
  createdAt: '2026-09-08T07:15:00Z',
  request: {
    type: 'input_request',
    status: 'pending',
    interactionId: 'q-1',
    stepId: 'step-a',
    agentName: '发布助手',
    prompt: '这次发布说明面向哪些用户？',
    options: ['全部用户', '试点客户', '内部团队'],
    expectedVersion: 2,
    deadline: '2026-09-08T09:00:00Z'
  }
};

const pendingApproval: InteractionItem = {
  kind: 'interaction',
  id: 'approval-1',
  runId: 'run-1',
  sourceEventId: 'approval-1',
  interactionKind: 'approval',
  interactionId: 'approval-1',
  state: 'pending',
  createdAt: '2026-09-08T07:20:00Z',
  request: {
    type: 'approval_request',
    status: 'pending',
    interactionId: 'approval-1',
    title: '允许「产品发布说明」更新到 v4？',
    description: '变更：发布日期 10/16 → 10/18',
    scope: 'operation',
    details: [{ label: '操作类型', value: '文档' }],
    review: { operation: 'update_document', target: '产品发布说明' },
    expectedVersion: 3,
    approve: { label: '允许', decisionKey: 'k-a', decisionDigest: 'sha256:' + 'a'.repeat(64) },
    reject: { label: '拒绝', decisionKey: 'k-r', decisionDigest: 'sha256:' + 'b'.repeat(64) }
  }
};

const submittedInput = (
  state: 'submitted' | 'expired' | 'cancelled' = 'submitted'
): InteractionItem => ({
  kind: 'interaction',
  id: 'q-1',
  runId: 'run-1',
  sourceEventId: 'q-1',
  interactionKind: 'input',
  interactionId: 'q-1',
  state,
  createdAt: '2026-09-08T07:16:00Z',
  history: {
    interactionId: 'q-1',
    stepId: 'step-a',
    agentName: '发布助手',
    prompt: '这次发布说明面向哪些用户？',
    options: ['全部用户', '试点客户', '内部团队'],
    answer: '试点客户',
    answeredBy: 'user-1',
    requestedAt: '2026-09-08T07:15:00Z',
    answeredAt: '2026-09-08T07:16:00Z',
    state
  }
});

const decidedApproval = (approved: boolean): InteractionItem => ({
  kind: 'interaction',
  id: 'approval-1',
  runId: 'run-1',
  sourceEventId: 'approval-1',
  interactionKind: 'approval',
  interactionId: 'approval-1',
  state: approved ? 'approved' : 'rejected',
  createdAt: '2026-09-08T07:21:00Z',
  decision: {
    type: 'approval_request',
    interactionId: 'approval-1',
    status: approved ? 'approved' : 'rejected',
    scope: 'operation',
    stepId: 'step-a',
    title: '允许「产品发布说明」更新到 v4？',
    description: '变更：发布日期 10/16 → 10/18',
    details: [
      { label: '操作类型', value: '文档' },
      { label: '发布日期', value: '10/16 → 10/18' }
    ],
    review: { operation: 'update_document', target: '产品发布说明', preview: '- 10/16\n+ 10/18' },
    approved,
    decidedBy: 'user-1',
    decidedAt: '2026-09-08T07:21:00Z'
  }
});

describe('CollaborationInteractionMessage', () => {
  it('shows the recorded question time and preserves the ordinary submit callback', () => {
    const onInputSubmit = vi.fn();
    render(
      <CollaborationInteractionMessage
        item={pendingInput}
        value="试点客户"
        onInputSubmit={onInputSubmit}
      />
    );
    const card = screen.getByLabelText('信息收集卡片');
    expect(card.querySelector('time')?.dateTime).toBe(pendingInput.createdAt);
    fireEvent.click(within(card).getByRole('button', { name: '确认继续' }));
    expect(onInputSubmit).toHaveBeenCalledOnce();
  });
  it('renders a legacy decided gate with null details without hiding the conversation', () => {
    const item = decidedApproval(true);
    Object.assign(item.decision!, { details: null, review: undefined });
    render(<CollaborationInteractionMessage item={item} />);
    expect(screen.getByText('已批准')).toBeTruthy();
    expect(screen.getByText('允许「产品发布说明」更新到 v4？')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /批准本轮|允许本次/ })).toBeNull();
  });
  it('renders a pending input as an actionable card bound to its durable identity', () => {
    render(
      <CollaborationInteractionMessage
        item={pendingInput}
        value=""
        onChange={() => {}}
        onInputSubmit={() => {}}
      />
    );
    const card = screen.getByLabelText('信息收集卡片');
    expect(card.dataset.interactionId).toBe('q-1');
    expect(card.dataset.interactionState).toBe('pending');
    expect(within(card).getByText('这次发布说明面向哪些用户？')).toBeTruthy();
    expect(
      within(card)
        .getByRole('button', { name: /确认继续/ })
        .matches(':disabled')
    ).toBe(true);
  });

  it('keeps the answer and shows the error in-card when submission fails', () => {
    const { rerender } = render(
      <CollaborationInteractionMessage
        item={pendingInput}
        value="试点客户"
        pending
        error="网络超时，请重试"
        onChange={() => {}}
        onInputSubmit={() => {}}
      />
    );
    const card = screen.getByLabelText('信息收集卡片');
    expect(within(card).getByRole('alert').textContent).toContain('网络超时');
    // The draft survives a failed submit so the user can retry the same identity.
    expect(
      (within(card).getByRole('radio', { name: '试点客户' }) as HTMLInputElement).checked
    ).toBe(true);
    rerender(
      <CollaborationInteractionMessage
        item={pendingInput}
        value="试点客户"
        error="网络超时，请重试"
        onChange={() => {}}
        onInputSubmit={() => {}}
      />
    );
    expect(
      within(screen.getByLabelText('信息收集卡片'))
        .getByRole('button', { name: /确认继续/ })
        .matches(':disabled')
    ).toBe(false);
  });

  it('submits through callbacks that carry the original interaction identity', () => {
    const onInputSubmitAnswer = vi.fn();
    render(
      <CollaborationInteractionMessage
        item={pendingInput}
        value="全部用户"
        onChange={() => {}}
        onInputSubmit={() => {}}
        onInputSubmitAnswer={onInputSubmitAnswer}
      />
    );
    fireEvent.click(screen.getByRole('radio', { name: '全部用户' }));
    fireEvent.click(screen.getByRole('button', { name: /确认继续/ }));
    expect(onInputSubmitAnswer).toHaveBeenCalledWith('全部用户');
  });

  it('renders settled input history as readonly with question, answer and time', () => {
    render(<CollaborationInteractionMessage item={submittedInput()} />);
    const card = screen.getByLabelText('信息收集结果');
    expect(within(card).getByText('这次发布说明面向哪些用户？')).toBeTruthy();
    expect(within(card).getAllByText('试点客户').length).toBeGreaterThanOrEqual(2);
    expect(card.querySelector('button, input, textarea')).toBeNull();
    expect(within(card).getByText('发布助手')).toBeTruthy();
  });

  it('renders expired and cancelled inputs without any actionable control', () => {
    for (const state of ['expired', 'cancelled'] as const) {
      const { unmount } = render(<CollaborationInteractionMessage item={submittedInput(state)} />);
      const card = screen.getByLabelText('信息收集结果');
      expect(card.dataset.interactionState).toBe(state);
      expect(card.querySelector('button, input, textarea')).toBeNull();
      unmount();
    }
  });

  it('dates an expired or cancelled input by when it was asked', () => {
    for (const state of ['expired', 'cancelled'] as const) {
      const { unmount } = render(<CollaborationInteractionMessage item={submittedInput(state)} />);
      const card = screen.getByLabelText('信息收集结果');
      // The pending card and the submitted history both carry a time; an
      // unanswered receipt must keep when it was asked, not drop it entirely.
      expect(card.querySelector('time')?.dateTime).toBe('2026-09-08T07:15:00Z');
      unmount();
    }
  });

  it('decides a pending approval through its original action contract', () => {
    const onDecide = vi.fn();
    render(<CollaborationInteractionMessage item={pendingApproval} onDecide={onDecide} />);
    fireEvent.click(screen.getByRole('button', { name: '仅允许本次操作' }));
    expect(onDecide).toHaveBeenCalledWith(
      { label: '允许', decisionKey: 'k-a', decisionDigest: 'sha256:' + 'a'.repeat(64) },
      true
    );
  });

  it('shows an approved card as decided without claiming execution finished', () => {
    render(<CollaborationInteractionMessage item={decidedApproval(true)} />);
    const card = screen.getByLabelText('授权决定记录');
    expect(within(card).getByText('已批准')).toBeTruthy();
    expect(within(card).getByText(/执行结果以实际发生为准/)).toBeTruthy();
    expect(within(card).getByText('发布日期')).toBeTruthy();
    expect(card.querySelector('button')).toBeNull();
  });

  it('keeps the operation impact on a decided approval card', () => {
    const item = decidedApproval(true);
    item.decision!.risk = '将覆盖 3 处未保存的段落。';
    render(<CollaborationInteractionMessage item={item} />);
    // The pending card names 操作影响 from request.risk; the settled history must
    // keep the same impact instead of dropping it.
    expect(screen.getByText(/操作影响/)).toBeTruthy();
    expect(screen.getByText(/将覆盖 3 处未保存的段落/)).toBeTruthy();
  });

  it('marks a truncated review preview on a decided approval card', () => {
    const item = decidedApproval(true);
    item.decision!.review!.previewTruncated = true;
    render(<CollaborationInteractionMessage item={item} />);
    // The pending card notes 预览已截断 when request.review.previewTruncated is
    // set; the settled history must not present a clipped preview as complete.
    expect(screen.getByText(/预览已截断/)).toBeTruthy();
  });

  it('names who answered a settled input and who decided an approval', () => {
    const { unmount } = render(<CollaborationInteractionMessage item={submittedInput()} />);
    const inputCard = screen.getByLabelText('信息收集结果');
    // The settled input records answeredBy; the readonly receipt must name the
    // submitter instead of dropping the identity it was projected with.
    expect(within(inputCard).getByText(/回答人.*user-1/)).toBeTruthy();
    unmount();
    render(<CollaborationInteractionMessage item={decidedApproval(true)} />);
    const approvalCard = screen.getByLabelText('授权决定记录');
    expect(within(approvalCard).getByText(/决定人.*user-1/)).toBeTruthy();
  });

  it('shows a rejected card with the original ask intact', () => {
    render(<CollaborationInteractionMessage item={decidedApproval(false)} />);
    const card = screen.getByLabelText('授权决定记录');
    expect(within(card).getByText('已拒绝')).toBeTruthy();
    expect(within(card).getByText('允许「产品发布说明」更新到 v4？')).toBeTruthy();
  });
});

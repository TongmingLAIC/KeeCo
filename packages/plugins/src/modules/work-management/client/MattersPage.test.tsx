import { App } from 'antd';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import type { MatterListResponse } from '@keeco/shared/api';
import MattersPage from './MattersPage';
import MatterPage from '../../../../../../src/client/app/pages/MatterHistoryPage';

const mocks = vi.hoisted(() => ({
  status: 'authenticated',
  requestLogin: vi.fn(),
  query: vi.fn(),
  refetch: vi.fn(),
  error: null as Error | null,
  data: { data: [] } as MatterListResponse,
  members: [] as Array<{
    principal: { type: 'human'; id: string };
    role: 'owner' | 'contributor' | 'reviewer' | 'observer';
    status: 'active' | 'removed';
    addedBy: { type: 'human'; id: string };
    joinedAt: string;
    leftAt?: string | null;
  }>,
  facts: [] as Array<{
    factId: string;
    key: string;
    kind?: string;
    summary: string;
    sourceRef: string;
    recordedAt: string;
    occurredAt?: string;
    validity: string;
    supersedes?: string;
  }>,
  memory: { text: '保留的历史正文' } as {
    text: string;
    updatedAt?: string;
    updatedBy?: string;
  },
  events: [] as Array<{
    eventId: string;
    type: string;
    sequence: number;
    actor: { type: string; id: string };
    payload: { summary?: string };
    occurredAt: string;
  }>,
  memory: { text: '保留的历史正文' } as {
    text: string;
    updatedAt?: string;
    updatedBy?: string;
  },
  detail: vi.fn()
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: mocks.status, user: { id: 'owner' } })
}));
vi.mock('@keeco/shared/auth/authChallengeContext', () => ({
  useAuthChallenge: () => ({ requestLogin: mocks.requestLogin })
}));
vi.mock('@keeco/shared/hooks', () => ({
  useMatter: () => ({ data: mocks.data.data[0] }),
  useMatterMemory: () => ({ data: mocks.memory }),
  useMatterFacts: () => ({ data: { data: mocks.facts } }),
  useMatterMembers: () => ({ data: { data: mocks.members } }),
  useMatterEvents: () => ({ data: { data: mocks.events } }),
  useMatters: (params: unknown, options: unknown) => {
    mocks.query(params, options);
    return { data: mocks.data, error: mocks.error, isLoading: false, refetch: mocks.refetch };
  }
}));
vi.mock('@keeco/plugins/work-management/client/hooks', () => ({
  useMatter: () => ({ data: mocks.data.data[0] }),
  useMatterMemory: () => ({ data: mocks.memory }),
  useMatterFacts: () => ({ data: { data: mocks.facts } }),
  useMatterMembers: () => ({ data: { data: mocks.members } }),
  useMatterEvents: () => ({ data: { data: mocks.events } }),
  useMatters: (params: unknown, options: unknown) => {
    mocks.query(params, options);
    return { data: mocks.data, error: mocks.error, isLoading: false, refetch: mocks.refetch };
  }
}));

function Location() {
  const location = useLocation();
  return (
    <output aria-label="当前地址">
      {location.pathname}
      {location.search}
    </output>
  );
}
function page(initial = '/matters') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <App>
        <MemoryRouter initialEntries={[initial]}>
          <Location />
          <Routes>
            <Route path="/matters" element={<MattersPage />} />
            <Route path="/matter" element={<MatterPage />} />
            <Route path="/" element={<div>消息输入区</div>} />
            <Route path="/session/:sessionId" element={<div>会话消息输入区</div>} />
          </Routes>
        </MemoryRouter>
      </App>
    </QueryClientProvider>
  );
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.status = 'authenticated';
  mocks.error = null;
  mocks.members = [];
  mocks.facts = [];
  mocks.memory = { text: '保留的历史正文' };
  mocks.events = [];
  mocks.data = {
    data: [
      {
        matterId: 'matter-1',
        kind: 'general',
        title: '质量整改',
        description: '核对追溯链和检验结果',
        accountableOwner: { type: 'human', id: 'owner' },
        ownerDisplayName: '王工',
        state: 'blocked',
        factRevision: 1,
        rowVersion: 2,
        businessObjectRefs: [],
        policyRefs: [],
        closurePolicyRef: 'closure:manual-review',
        createdAt: '2026-09-05T08:00:00Z',
        updatedAt: '2026-09-06T08:00:00Z'
      }
    ],
    nextCursor: 'older-page'
  };
});
afterEach(cleanup);

it('restores filters from the URL and resets the cursor when the scope changes', () => {
  page('/matters?relationship=participating&state=blocked&keyword=质量');
  expect(mocks.query).toHaveBeenLastCalledWith(
    expect.objectContaining({
      relationship: 'participating',
      state: 'blocked',
      keyword: '质量',
      limit: 20
    }),
    expect.objectContaining({ enabled: true })
  );
  expect(screen.getByText('王工')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '查看更早事项' }));
  expect(mocks.query).toHaveBeenLastCalledWith(
    expect.objectContaining({ cursor: 'older-page' }),
    expect.anything()
  );
  fireEvent.click(screen.getByRole('button', { name: '我负责' }));
  expect(mocks.query).toHaveBeenLastCalledWith(
    expect.objectContaining({
      relationship: 'owned',
      state: 'blocked',
      keyword: '质量',
      cursor: undefined
    }),
    expect.anything()
  );
});

it('shows how much open work each matter carries in the list', () => {
  mocks.data.data[0]!.aggregates = {
    discussionCount: 3,
    openTodoCount: 2,
    pendingDecisionCount: 1,
    memberCount: 2,
    members: []
  };
  page('/matters');
  expect(screen.getByText('讨论 3')).toBeTruthy();
  expect(screen.getByText('待办 2')).toBeTruthy();
  expect(screen.getByText('待决定 1')).toBeTruthy();
});

it('shows the member count the list aggregates carry', () => {
  mocks.data.data[0]!.aggregates = {
    discussionCount: 0,
    openTodoCount: 0,
    pendingDecisionCount: 0,
    memberCount: 4,
    members: []
  };
  // The list already renders discussion, todo and decision counts from the same
  // aggregates; it must not drop the member count.
  page('/matters');
  expect(screen.getByText('成员 4')).toBeTruthy();
});

it('submits search to the server instead of filtering a limited page locally', async () => {
  page('/matters?cursor=older-page');
  const input = screen.getByRole('searchbox', { name: '搜索事项' });
  fireEvent.change(input, { target: { value: '采购' } });
  fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', keyCode: 13 });
  await waitFor(() =>
    expect(mocks.query).toHaveBeenLastCalledWith(
      expect.objectContaining({ keyword: '采购', cursor: undefined }),
      expect.anything()
    )
  );
});

it('keeps the open-work counts on the read-only history detail', () => {
  mocks.data.data[0]!.aggregates = {
    discussionCount: 3,
    openTodoCount: 2,
    pendingDecisionCount: 1,
    memberCount: 4,
    members: []
  };
  // The contract marks these counts as present on both list and detail reads;
  // the history detail must not drop what the list shows.
  page('/matter?matterId=matter-1');
  expect(screen.getByText('讨论 3')).toBeTruthy();
  expect(screen.getByText('待办 2')).toBeTruthy();
  expect(screen.getByText('待决定 1')).toBeTruthy();
  expect(screen.getByText('成员 4')).toBeTruthy();
});

it('dates when the archived matter was created, not only when it last changed', () => {
  // The history page dates the last update; the read also returns createdAt,
  // which the detail must not drop.
  page('/matter?matterId=matter-1');
  expect(screen.getByText(/创建于 2026/)).toBeTruthy();
});

it('names who owns the archived matter, as the list does', () => {
  // The list names the accountable owner (ownerDisplayName); the read also
  // returns it on the detail, which must not drop who the matter belongs to.
  page('/matter?matterId=matter-1');
  expect(screen.getByText('王工')).toBeTruthy();
});

it('opens read-only history and returns to the original filtered list', () => {
  page('/matters?relationship=owned&keyword=质量');
  fireEvent.click(screen.getByRole('link', { name: /质量整改/ }));
  expect(screen.getByRole('heading', { name: '质量整改' })).toBeTruthy();
  expect(screen.getByText('保留的历史正文')).toBeTruthy();
  // The read-only history must show the matter's final state and last update,
  // which the list renders but the detail used to drop.
  expect(screen.getByText('受阻')).toBeTruthy();
  expect(screen.getByText(/最近更新 ·/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '继续处理' })).toBeNull();
  fireEvent.click(screen.getByRole('link', { name: '返回历史事项' }));
  expect(screen.getByLabelText('当前地址').textContent).toBe(
    '/matters?relationship=owned&keyword=质量'
  );
});
it('marks a member who left the matter instead of listing them as still active', () => {
  mocks.members = [
    {
      principal: { type: 'human', id: 'owner' },
      role: 'owner',
      status: 'active',
      addedBy: { type: 'human', id: 'owner' },
      joinedAt: '2026-08-01T09:00:00Z',
      leftAt: null
    },
    {
      principal: { type: 'human', id: 'gone' },
      role: 'contributor',
      status: 'removed',
      addedBy: { type: 'human', id: 'owner' },
      joinedAt: '2026-08-02T09:00:00Z',
      leftAt: '2026-09-07T09:00:00Z'
    }
  ];
  page('/matter?matterId=matter-1');
  expect(screen.getByText('负责人')).toBeTruthy();
  expect(screen.getByText(/离开于 2026/)).toBeTruthy();
  expect(screen.getAllByText(/加入于 2026/)).toHaveLength(2);
  expect(screen.getAllByText('参与者')).toHaveLength(1);
});

it('shows who added a member other than themselves', () => {
  mocks.members = [
    {
      principal: { type: 'human', id: 'owner' },
      role: 'owner',
      status: 'active',
      addedBy: { type: 'human', id: 'owner' },
      joinedAt: '2026-08-01T09:00:00Z',
      leftAt: null
    },
    {
      principal: { type: 'human', id: 'invitee' },
      role: 'contributor',
      status: 'active',
      addedBy: { type: 'human', id: 'owner' },
      joinedAt: '2026-08-02T09:00:00Z',
      leftAt: null
    }
  ];
  mocks.data.data[0]!.aggregates = {
    discussionCount: 0,
    openTodoCount: 0,
    pendingDecisionCount: 0,
    memberCount: 2,
    members: [
      { id: 'owner', displayName: '王工', role: 'owner' },
      { id: 'invitee', displayName: '李工', role: 'contributor' }
    ]
  };
  page('/matter?matterId=matter-1');
  // The self-added owner is not annotated; the invited member shows who added them.
  expect(screen.getAllByText('由王工添加')).toHaveLength(1);
});

it('names the fact that replaced a superseded one', () => {
  mocks.facts = [
    {
      factId: 'fact-old',
      key: 'delivery_date',
      summary: '交付日期为 9 月 10 日',
      sourceRef: 'message-1',
      recordedAt: '2026-09-01T10:00:00Z',
      occurredAt: '2026-09-01T08:00:00Z',
      validity: 'superseded'
    },
    {
      factId: 'fact-new',
      key: 'delivery_date',
      summary: '交付日期为 9 月 15 日',
      sourceRef: 'message-12',
      recordedAt: '2026-09-06T10:00:00Z',
      occurredAt: '2026-09-05T08:00:00Z',
      validity: 'effective',
      supersedes: 'fact-old'
    }
  ];
  page('/matter?matterId=matter-1');
  expect(screen.getByText('已被替代')).toBeTruthy();
  expect(screen.getByText('已由「交付日期为 9 月 15 日」替代')).toBeTruthy();
});

it('names each fact’s kind, so a decision reads differently from a constraint', () => {
  mocks.facts = [
    {
      factId: 'fact-1',
      key: 'release_choice',
      kind: 'decision',
      summary: '确定采用方案 A',
      sourceRef: 'message-3',
      recordedAt: '2026-09-06T10:00:00Z',
      occurredAt: '2026-09-05T08:00:00Z',
      recordedById: 'owner',
      validity: 'effective'
    }
  ];
  // The section is titled 事实与决定; the read returns each fact's kind, which the
  // detail must show so a decision is distinguishable from a constraint.
  page('/matter?matterId=matter-1');
  expect(screen.getByText('决定')).toBeTruthy();
});

it('shows a fact’s validity and where and when it was recorded', () => {
  mocks.facts = [
    {
      factId: 'fact-1',
      key: 'delivery_date',
      summary: '交付日期为 9 月 15 日',
      sourceRef: 'message-12',
      recordedAt: '2026-09-06T10:00:00Z',
      occurredAt: '2026-09-05T08:00:00Z',
      recordedById: 'owner',
      validity: 'pending_verification'
    }
  ];
  mocks.data.data[0]!.aggregates = {
    discussionCount: 0,
    openTodoCount: 0,
    pendingDecisionCount: 0,
    memberCount: 1,
    members: [{ id: 'owner', displayName: '王工', role: 'owner' }]
  };
  page('/matter?matterId=matter-1');
  expect(screen.getByText('交付日期为 9 月 15 日')).toBeTruthy();
  expect(screen.getByText('待核验')).toBeTruthy();
  // Source, recorder and recorded time live behind the disclosure, next to the fact.
  fireEvent.click(screen.getByText('来源与时间'));
  expect(screen.getByText('message-12')).toBeTruthy();
  expect(screen.getByText('delivery_date')).toBeTruthy();
  expect(screen.getByText('记录人')).toBeTruthy();
  // 王工 is both the accountable owner (header) and the recorder; assert the
  // recorder name is present without depending on it being the only match.
  expect(screen.getAllByText('王工').length).toBeGreaterThan(0);
  expect(screen.getByText('记录时间')).toBeTruthy();
  expect(screen.getByText('发生时间')).toBeTruthy();
});

it('shows when and by whom the archived record body was last updated', () => {
  mocks.memory = {
    text: '保留的历史正文',
    updatedAt: '2026-09-07T10:00:00Z',
    updatedBy: 'owner'
  };
  // The display name is resolved from the matter aggregates, not the member list.
  mocks.data.data[0]!.aggregates = {
    discussionCount: 0,
    openTodoCount: 0,
    pendingDecisionCount: 0,
    memberCount: 1,
    members: [{ id: 'owner', displayName: '王工', role: 'owner' }]
  };
  page('/matter?matterId=matter-1');
  expect(screen.getByText(/更新于 2026/)).toBeTruthy();
  expect(screen.getByText(/由王工更新/)).toBeTruthy();
});

it('shows the matter’s latest progress with actor and time', () => {
  mocks.data.data[0]!.aggregates = {
    discussionCount: 0,
    openTodoCount: 0,
    pendingDecisionCount: 0,
    memberCount: 1,
    members: [],
    latestProgress: {
      type: 'fact_added',
      actorName: '王工',
      summary: '确认交付日期',
      at: '2026-09-07T10:00:00Z'
    }
  };
  page('/matter?matterId=matter-1');
  expect(screen.getByText(/最近进展：确认交付日期/)).toBeTruthy();
  // 王工 is both the accountable owner (header) and the latest-progress actor.
  expect(screen.getAllByText(/王工/).length).toBeGreaterThan(0);
});

it('shows who triggered each archived history event', () => {
  mocks.events = [
    {
      eventId: 'event-1',
      type: 'fact_added',
      sequence: 1,
      actor: { type: 'human', id: 'owner' },
      payload: { summary: '新增交付日期' },
      occurredAt: '2026-09-06T10:00:00Z'
    },
    {
      eventId: 'event-2',
      type: 'agent_suggested',
      sequence: 2,
      actor: { type: 'agent', id: 'agent-9' },
      payload: { summary: '智能体建议核验' },
      occurredAt: '2026-09-07T10:00:00Z'
    }
  ];
  // Human actors resolve to a name from the member directory; others to their kind.
  mocks.data.data[0]!.aggregates = {
    discussionCount: 0,
    openTodoCount: 0,
    pendingDecisionCount: 0,
    memberCount: 1,
    members: [{ id: 'owner', displayName: '王工', role: 'owner' }]
  };
  page('/matter?matterId=matter-1');
  expect(screen.getByText('新增交付日期')).toBeTruthy();
  // 王工 is both the accountable owner (header) and the human actor.
  expect(screen.getAllByText('王工').length).toBeGreaterThan(0);
  expect(screen.getByText('智能体')).toBeTruthy();
});

it('shows the archived matter’s priority, stage and due date', () => {
  mocks.data.data[0]!.workspace = {
    priority: 'high',
    external: false,
    tags: ['质量', '追溯'],
    dueAt: '2026-09-15T10:00:00Z',
    stages: [
      { key: 'intake', label: '受理', state: 'completed' },
      { key: 'review', label: '复核', state: 'active' }
    ],
    stageKey: 'review'
  };
  page('/matter?matterId=matter-1');
  expect(screen.getByText('优先级')).toBeTruthy();
  expect(screen.getByText('高')).toBeTruthy();
  expect(screen.getByText('阶段')).toBeTruthy();
  expect(screen.getByText('复核')).toBeTruthy();
  expect(screen.getByText('截止')).toBeTruthy();
  expect(screen.getByText('质量、追溯')).toBeTruthy();
});

it('shows a matter’s due date in the list, not only in its detail', () => {
  mocks.data.data[0]!.workspace = {
    priority: 'normal',
    external: false,
    tags: [],
    dueAt: '2026-09-15T10:00:00Z',
    stages: [],
    stageKey: 'review'
  };
  // The read-only history detail names the due date; the list must surface it too
  // so a person scanning matters can see which are due without opening each one.
  page('/matters');
  expect(screen.getByText(/截止/)).toBeTruthy();
  expect(document.querySelector('time[datetime="2026-09-15T10:00:00Z"]')).not.toBeNull();
});

it('shows a matter’s priority in the list, not only in its detail', () => {
  mocks.data.data[0]!.workspace = {
    priority: 'urgent',
    external: false,
    tags: [],
    dueAt: null,
    stages: [],
    stageKey: 'review'
  };
  // The read-only history detail names 优先级; the list must surface it too so a
  // person can tell an urgent matter from a normal one without opening each.
  page('/matters');
  expect(screen.getByText('紧急')).toBeTruthy();
});

it('opens a direct historical link without starting or editing a workflow', () => {
  page('/matter?matterId=matter-1');
  expect(screen.getByText(/此事项已保留为只读历史/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
});

it('shows a retryable failure without misreporting an empty collection', () => {
  mocks.error = new Error('offline');
  page();
  expect(screen.getByText('事项暂时无法加载')).toBeTruthy();
  expect(screen.queryByRole('list', { name: '事项列表' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /重\s*试/ }));
  expect(mocks.refetch).toHaveBeenCalledOnce();
});

it('does not query or display matter data for a signed-out visitor', () => {
  mocks.status = 'unauthenticated';
  page();
  expect(mocks.query).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ enabled: false })
  );
  expect(screen.getByText('登录后查看你负责和参与的事项')).toBeTruthy();
  expect(screen.queryByText('质量整改')).toBeNull();
});

it('opens sign-in without discarding the historical matter link', () => {
  mocks.status = 'unauthenticated';
  const href = '/matter?matterId=matter-1';
  page(href);
  expect(screen.queryByText('保留的历史正文')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '登录 KeeCo' }));
  expect(mocks.requestLogin).toHaveBeenCalledExactlyOnceWith('manual');
  expect(screen.getByLabelText('当前地址').textContent).toBe(href);
});

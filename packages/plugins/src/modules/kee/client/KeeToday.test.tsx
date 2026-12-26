// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { automationSignalSourceLabels, type OwnerItem } from '@keeco/contracts';
import { scopedMemoryApi } from '@keeco/plugins/memory/client/api/scopedMemory';
import { KeeActivity } from './KeeActivity';
import { KeeItems, useOwnerItemChange } from './KeeItems';
import { KeeMemories, useKeeMemoryEntries } from './KeeMemories';
import { KeeSettings } from './KeeSettings';
import { KeeToday } from './KeeToday';
import type { AttentionTask, KeeActivityPage, KeeBinding } from './workspace';

const api = vi.hoisted(() => ({ command: vi.fn(), get: vi.fn() }));
vi.mock('@keeco/shared/api/client', () => ({ apiCommand: api.command, apiGet: api.get }));
afterEach(() => {
  cleanup();
  api.command.mockReset();
  api.get.mockReset();
  vi.restoreAllMocks();
});

const resident = (attention: AttentionTask[] = []): KeeBinding => ({
  homeSessionId: 'home',
  greeting: '',
  installationId: 'installation',
  status: 'active',
  version: '2.1.0',
  quietHours: null,
  attention,
  instructions: '',
  skills: []
});
const show = (children: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{children}</MemoryRouter>
    </QueryClientProvider>
  );

it('lists unanswered background reminders and records the owner response in one step', async () => {
  const run = {
    sessionId: 'home',
    title: '',
    status: 'succeeded',
    updatedAt: '2026-12-09T01:00:00Z'
  };
  const activity: KeeActivityPage = {
    runs: [
      { ...run, id: 'background', source: 'automation' },
      { ...run, id: 'answered', source: 'automation' },
      { ...run, id: 'conversation', source: 'user' }
    ],
    items: [
      {
        id: 'due',
        sessionId: 'home',
        runId: 'background',
        text: '**报销单明天到期**\n\n请处理：\n\n1. [确认金额](/session/expenses)'
      },
      { id: 'seen', sessionId: 'home', runId: 'answered', text: '已处理的提醒', rating: 'up' },
      { id: 'reply', sessionId: 'home', runId: 'conversation', text: '对话里的回复' }
    ],
    ratings: [],
    goals: [],
    nextCursor: null
  };
  const refresh = vi.fn();
  api.command.mockResolvedValue({});
  const candidate: OwnerItem = {
    id: 'item',
    kind: 'commitment',
    title: '周五前给财务回数字',
    outcome: null,
    state: 'candidate',
    nextActor: 'owner',
    counterpartContactId: null,
    reviewAt: null,
    dueAt: null,
    trust: 'owner',
    createdBy: 'conversation',
    ignored: 0,
    remindedAt: null,
    remindReason: null,
    revision: 3,
    createdAt: '2026-12-09T01:00:00Z',
    updatedAt: '2026-12-09T01:00:00Z',
    closedAt: null
  };
  function Today() {
    return (
      <KeeToday
        resident={resident()}
        running={{ value: 0 }}
        waiting={{ value: 0 }}
        waitingSessions={[]}
        activity={activity}
        activityFailed={false}
        refreshActivity={refresh}
        items={[
          candidate,
          { ...candidate, id: 'later', state: 'open', title: '不急的事' },
          {
            ...candidate,
            id: 'snoozed',
            state: 'open',
            dueAt: run.updatedAt,
            reviewAt: new Date(Date.now() + 86_400_000).toISOString()
          },
          {
            ...candidate,
            id: 'due',
            state: 'waiting',
            title: '等法务确认',
            dueAt: '2026-01-01T00:00:00Z',
            revision: 5
          }
        ]}
        changeItem={useOwnerItemChange([])}
      />
    );
  }
  show(<Today />);
  const reminders = screen.getByRole('region', { name: '提醒' });
  // The digest card leads with its count badge; the list shows only expanded.
  fireEvent.click(within(reminders).getByRole('button', { name: '展开' }));
  const [reminderList] = within(reminders).getAllByRole('list');
  expect(reminderList!.children).toHaveLength(1);
  expect(within(reminders).getByText('报销单明天到期').tagName).toBe('STRONG');
  const expand = within(reminders).getByRole('button', { name: '展开全文', expanded: false });
  const body = document.getElementById(expand.getAttribute('aria-controls')!)!;
  expect(body.dataset.preview).toBe('true');
  fireEvent.click(expand);
  expect(body.dataset.preview).toBeUndefined();
  expect(within(body).getByRole('link', { name: '确认金额' }).getAttribute('href')).toBe(
    '/session/expenses'
  );
  fireEvent.click(within(reminders).getByRole('button', { name: '收起全文', expanded: true }));
  expect(body.dataset.preview).toBe('true');

  fireEvent.click(within(reminders).getByRole('button', { name: '采纳' }));
  await waitFor(() => expect(refresh).toHaveBeenCalled());
  expect(api.command).toHaveBeenCalledWith(
    '/api/v1/sessions/home/items/due/feedback',
    expect.objectContaining({ rating: 'up' })
  );

  const due = screen.getByRole('region', { name: '该看的事' });
  expect(within(due).getByRole('link', { name: '查看事项' }).getAttribute('href')).toBe(
    '/kee?view=items'
  );
  // The digest card leads with its count badge; the list shows only expanded.
  fireEvent.click(within(due).getByRole('button', { name: '展开' }));
  const dueRows = within(due).getAllByRole('listitem');
  expect(dueRows).toHaveLength(2);
  expect(dueRows[0]!.textContent).toContain('已逾期');
  expect(dueRows[1]!.textContent).toContain('要不要记下');
  // A candidate carries no due or review time; the items list dates it by
  // createdAt, so the today panel must not leave it undated.
  expect(dueRows[1]!.querySelector('time')?.getAttribute('datetime')).toBe(candidate.createdAt);
  fireEvent.click(within(due).getByRole('button', { name: '忽略' }));
  await waitFor(() =>
    expect(api.command).toHaveBeenCalledWith('/api/v1/owner-items/due/respond', {
      expectedRevision: 5,
      response: 'ignore'
    })
  );
  fireEvent.click(within(due).getByRole('button', { name: '记下' }));
  await waitFor(() =>
    expect(api.command).toHaveBeenCalledWith('/api/v1/owner-items/item/update', {
      expectedRevision: 3,
      state: 'open'
    })
  );
});

it('renders Markdown in the activity preview and each expanded receipt', async () => {
  const receipt = { sessionId: 'home', runId: 'daily' };
  show(
    <KeeActivity
      runs={[
        {
          id: 'daily',
          sessionId: 'home',
          title: '每日简报',
          status: 'succeeded',
          source: 'automation',
          updatedAt: '2026-12-09T01:00:00Z'
        }
      ]}
      items={[
        { ...receipt, id: 'summary', text: '**本期摘要**\n\n来源为 sessions.waiting@1。' },
        { ...receipt, id: 'details', text: '[查看账单](/session/bills)' }
      ]}
      homeSessionId="home"
      failed={false}
      loading={false}
      loadingMore={false}
      refresh={vi.fn()}
    />
  );

  expect(screen.getByText('本期摘要').tagName).toBe('STRONG');
  expect(
    screen.getByText('来源为 ' + automationSignalSourceLabels['sessions.waiting@1'] + '。')
  ).toBeTruthy();
  expect(screen.queryByRole('link', { name: '查看账单' })).toBeNull();
  const toggle = screen.getByRole('button', { name: '查看回执', expanded: false });
  fireEvent.mouseEnter(toggle);
  expect((await screen.findByRole('tooltip')).textContent).toBe('查看回执');
  fireEvent.click(toggle);
  const receipts = within(document.getElementById(toggle.getAttribute('aria-controls')!)!);
  expect(receipts.getByText('本期摘要').tagName).toBe('STRONG');
  expect(
    receipts.getByText('来源为 ' + automationSignalSourceLabels['sessions.waiting@1'] + '。')
  ).toBeTruthy();
  expect(receipts.getByRole('link', { name: '查看账单' }).getAttribute('href')).toBe(
    '/session/bills'
  );
  expect((await screen.findByRole('tooltip')).textContent).toBe('收起');
  fireEvent.click(screen.getByRole('button', { name: '收起', expanded: true }));
  expect(screen.queryByRole('link', { name: '查看账单' })).toBeNull();
});

it('renders a saved memory as Markdown in preview and expanded views', async () => {
  const text = '**报销流程**\n\n每月办理\n\n[查看清单](/session/expenses)';
  vi.spyOn(scopedMemoryApi, 'entries').mockResolvedValue([
    {
      id: '01920612-1000-7000-8000-000000000001',
      kind: 'workflow',
      text,
      revision: 1,
      sourceSessionId: 'expenses',
      createdAt: '2026-12-09T01:00:00Z',
      updatedAt: '2026-12-09T01:00:00Z'
    }
  ]);
  function Memories() {
    return <KeeMemories entries={useKeeMemoryEntries(['owner'], true)} />;
  }
  show(<Memories />);
  expect((await screen.findByText('报销流程')).tagName).toBe('STRONG');
  const expand = screen.getByRole('button', { name: '展开全文', expanded: false });
  fireEvent.mouseEnter(expand);
  expect((await screen.findByRole('tooltip')).textContent).toBe('展开全文');
  fireEvent.click(expand);
  const collapse = screen.getByRole('button', { name: '收起全文', expanded: true });
  expect((await screen.findByRole('tooltip')).textContent).toBe('收起全文');
  expect(screen.getByRole('link', { name: '查看清单' }).getAttribute('href')).toBe(
    '/session/expenses'
  );
  fireEvent.click(collapse);
  expect(screen.getByRole('button', { name: '展开全文', expanded: false })).toBeTruthy();
});

it('keeps the memory write time visible after a correction advances the update time', async () => {
  vi.spyOn(scopedMemoryApi, 'entries').mockResolvedValue([
    {
      id: '01920612-1000-7000-8000-000000000002',
      kind: 'workflow',
      text: '更正后的内容',
      sourceSessionId: null,
      revision: 2,
      createdAt: '2026-12-01T01:00:00Z',
      updatedAt: '2026-12-09T01:00:00Z'
    }
  ]);
  function Memories() {
    return <KeeMemories entries={useKeeMemoryEntries(['owner'], true)} />;
  }
  const { container } = show(<Memories />);
  await screen.findByText('更正后的内容');
  // A correction bumps updatedAt but keeps createdAt; the card must not drop
  // when the memory was first written.
  expect(container.querySelector('time[datetime="2026-12-01T01:00:00Z"]')).not.toBeNull();
});

it('saves a scenario preference only on confirmation and edits or revokes the same entry', async () => {
  const entry = {
    id: '01920612-1000-7000-8000-000000000002',
    kind: 'preference' as const,
    text: 'KeeBot · 项目周报 · 给出判断\n\n先说明哪个里程碑有风险。',
    revision: 1,
    sourceSessionId: null,
    createdAt: '2026-12-09T01:00:00Z',
    updatedAt: '2026-12-09T01:00:00Z'
  };
  const changed = {
    ...entry,
    revision: 2,
    text: 'KeeBot · 项目周报 · 检查现稿\n\n只标出缺失的数据。'
  };
  vi.spyOn(scopedMemoryApi, 'entries')
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([entry])
    .mockResolvedValueOnce([changed])
    .mockResolvedValue([]);
  const write = vi.spyOn(scopedMemoryApi, 'writeEntry').mockImplementation(async ({ change }) => ({
    id: entry.id,
    revision: change.operation === 'create' ? 1 : change.expectedRevision + 1,
    replayed: false
  }));
  function Memories() {
    return <KeeMemories entries={useKeeMemoryEntries(['owner'], true)} />;
  }
  show(<Memories />);
  await screen.findByText('暂无记忆条目');
  fireEvent.click(screen.getByRole('button', { name: '协作偏好' }));
  const save = screen.getByRole('button', { name: '保存偏好' });
  fireEvent.click(screen.getByRole('radio', { name: '自定义' }));
  expect((screen.getByRole('textbox', { name: '具体做法' }) as HTMLTextAreaElement).value).toBe('');
  fireEvent.click(screen.getByRole('radio', { name: '给出判断' }));
  expect(save.hasAttribute('disabled')).toBe(true);
  fireEvent.change(screen.getByRole('textbox', { name: '适用场景' }), {
    target: { value: '项目周报' }
  });
  const details = () => screen.getByRole('textbox', { name: '具体做法' }) as HTMLTextAreaElement;
  fireEvent.change(details(), { target: { value: '先说明哪个里程碑有风险。' } });
  fireEvent.click(screen.getByRole('radio', { name: '持续跟进' }));
  fireEvent.click(screen.getByRole('radio', { name: '给出判断' }));
  expect(details().value).toBe('先说明哪个里程碑有风险。');
  expect(write).not.toHaveBeenCalled();
  fireEvent.click(save);
  await screen.findByText('KeeBot · 项目周报 · 给出判断');
  expect(write.mock.calls[0]![0].change).toEqual({
    operation: 'create',
    kind: 'preference',
    text: entry.text
  });
  fireEvent.click(screen.getByRole('button', { name: '更正' }));
  expect(screen.getByRole('radio', { name: '给出判断', checked: true })).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: '检查现稿' }));
  fireEvent.change(details(), { target: { value: '只标出缺失的数据。' } });
  fireEvent.click(screen.getByRole('button', { name: '保存更正' }));
  await screen.findByText('KeeBot · 项目周报 · 检查现稿');
  expect(write.mock.calls[1]![0].change).toEqual({
    operation: 'correct',
    id: entry.id,
    expectedRevision: 1,
    kind: 'preference',
    text: changed.text
  });
  fireEvent.click(screen.getByRole('button', { name: '撤销' }));
  fireEvent.click(screen.getByRole('button', { name: '撤销记忆' }));
  await screen.findByText('暂无记忆条目');
  expect(write.mock.calls[2]![0].change).toEqual({
    operation: 'revoke',
    id: entry.id,
    expectedRevision: 2
  });
  expect(api.command).not.toHaveBeenCalled();
});

it('edits a custom work method without mapping it to a preset', async () => {
  const entry = {
    id: '01920612-1000-7000-8000-000000000003',
    kind: 'preference' as const,
    text: 'KeeBot · 项目周报 · 自定义\n\n按已知和未知列出要点。',
    revision: 1,
    sourceSessionId: null,
    createdAt: '2026-12-09T01:00:00Z',
    updatedAt: '2026-12-09T01:00:00Z'
  };
  vi.spyOn(scopedMemoryApi, 'entries').mockResolvedValue([entry]);
  const write = vi.spyOn(scopedMemoryApi, 'writeEntry').mockResolvedValue({
    id: entry.id,
    revision: 2,
    replayed: false
  });
  function Memories() {
    return <KeeMemories entries={useKeeMemoryEntries(['owner'], true)} />;
  }
  show(<Memories />);
  fireEvent.click(await screen.findByRole('button', { name: '更正' }));
  expect(screen.getByRole('radio', { name: '自定义', checked: true })).toBeTruthy();
  const details = screen.getByRole('textbox', { name: '具体做法' }) as HTMLTextAreaElement;
  expect(details.value).toBe('按已知和未知列出要点。');
  fireEvent.change(details, { target: { value: '只写未知项。' } });
  fireEvent.click(screen.getByRole('button', { name: '保存更正' }));
  await waitFor(() => expect(write).toHaveBeenCalled());
  expect(write.mock.calls[0]![0].change).toMatchObject({
    kind: 'preference',
    text: 'KeeBot · 项目周报 · 自定义\n\n只写未知项。'
  });
});

it('adds an item and shows what the ledger returns', async () => {
  api.get.mockResolvedValue({ items: [] });
  api.command.mockResolvedValue({});
  show(<KeeItems scope={[]} />);
  expect(await screen.findByText('现在没有在跟的事')).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox', { name: '要跟的事' }), {
    target: { value: '等法务确认合同条款' }
  });
  fireEvent.click(screen.getByRole('button', { name: '记下' }));
  await waitFor(() => expect(api.command).toHaveBeenCalledTimes(1));
  expect(api.command.mock.calls[0]).toEqual([
    '/api/v1/owner-items',
    expect.objectContaining({ kind: 'commitment', title: '等法务确认合同条款', nextActor: 'owner' })
  ]);
  expect(api.get).toHaveBeenLastCalledWith(
    '/api/v1/owner-items',
    expect.objectContaining({ query: { states: 'candidate,open,waiting' } })
  );
});

it('shows the recorded outcome of an item alongside its title', async () => {
  api.get.mockResolvedValue({
    items: [
      {
        id: 'closed',
        kind: 'commitment',
        title: '周五前给财务回数字',
        outcome: '已把季度数字发给了财务，等对方确认。',
        state: 'done',
        nextActor: 'owner',
        counterpartContactId: null,
        reviewAt: null,
        dueAt: null,
        trust: 'owner',
        createdBy: 'conversation',
        ignored: 0,
        remindedAt: null,
        remindReason: null,
        revision: 2,
        createdAt: '2026-12-09T01:00:00Z',
        updatedAt: '2026-12-10T01:00:00Z',
        closedAt: '2026-12-10T01:00:00Z'
      }
    ]
  });
  show(<KeeItems scope={[]} />);
  // The outcome is durable data a run or the owner wrote; the list must not
  // drop it, otherwise a closed item loses the record of what actually happened.
  expect(await screen.findByText('已把季度数字发给了财务，等对方确认。')).toBeTruthy();
});

it('shows the conversation an item was captured from', async () => {
  const item = {
    id: 'opened',
    kind: 'commitment' as const,
    title: '等法务确认合同条款',
    outcome: null,
    state: 'open' as const,
    nextActor: 'owner' as const,
    counterpartContactId: null,
    reviewAt: null,
    dueAt: null,
    trust: 'owner' as const,
    createdBy: 'conversation' as const,
    ignored: 0,
    remindedAt: null,
    remindReason: null,
    revision: 1,
    createdAt: '2026-12-09T01:00:00Z',
    updatedAt: '2026-12-09T01:00:00Z',
    closedAt: null
  };
  api.get.mockImplementation(async (path: string) =>
    path === '/api/v1/owner-items'
      ? { items: [item] }
      : {
          item: {
            ...item,
            events: [],
            // A run proposes an item citing the conversation that produced it; the
            // detail must show that provenance rather than dropping the links.
            links: [{ targetKind: 'session_item', targetId: 'sess-1:3', role: 'evidence' }]
          }
        }
  );
  show(<KeeItems scope={[]} />);
  fireEvent.click(await screen.findByRole('button', { name: '等法务确认合同条款' }));
  const link = await screen.findByRole('link', { name: '来自会话' });
  expect(link.getAttribute('href')).toBe('/session/sess-1');
});

it('shows what each history event recorded, not just who and when', async () => {
  const item = {
    id: 'opened',
    kind: 'commitment' as const,
    title: '等法务确认合同条款',
    outcome: null,
    state: 'open' as const,
    nextActor: 'owner' as const,
    counterpartContactId: null,
    reviewAt: null,
    dueAt: null,
    trust: 'owner' as const,
    createdBy: 'conversation' as const,
    ignored: 0,
    remindedAt: null,
    remindReason: null,
    revision: 2,
    createdAt: '2026-12-09T01:00:00Z',
    updatedAt: '2026-12-09T02:00:00Z',
    closedAt: null
  };
  api.get.mockImplementation(async (path: string) =>
    path === '/api/v1/owner-items'
      ? { items: [item] }
      : {
          item: {
            ...item,
            links: [],
            events: [
              {
                seq: 2,
                at: '2026-12-09T02:00:00Z',
                actor: 'owner' as const,
                kind: 'responded' as const,
                runId: null,
                // The owner answered a reminder; "回应提醒" alone hides whether
                // they asked to be reminded later or waved it off.
                detail: { response: 'later', until: '2026-12-09T03:00:00Z' }
              }
            ]
          }
        }
  );
  show(<KeeItems scope={[]} />);
  fireEvent.click(await screen.findByRole('button', { name: '等法务确认合同条款' }));
  expect(await screen.findByText(/稍后再看/)).toBeTruthy();
});

it('names an unknown item state in a history event in Chinese instead of leaking the raw state', async () => {
  const item = {
    id: 'opened',
    kind: 'commitment' as const,
    title: '等法务确认合同条款',
    outcome: null,
    state: 'open' as const,
    nextActor: 'owner' as const,
    counterpartContactId: null,
    reviewAt: null,
    dueAt: null,
    trust: 'owner' as const,
    createdBy: 'conversation' as const,
    ignored: 0,
    remindedAt: null,
    remindReason: null,
    revision: 3,
    createdAt: '2026-12-09T01:00:00Z',
    updatedAt: '2026-12-09T03:00:00Z',
    closedAt: null
  };
  api.get.mockImplementation(async (path: string) =>
    path === '/api/v1/owner-items'
      ? { items: [item] }
      : {
          item: {
            ...item,
            links: [],
            events: [
              {
                seq: 3,
                at: '2026-12-09T03:00:00Z',
                actor: 'owner' as const,
                kind: 'updated' as const,
                runId: null,
                detail: { from: 'future_state', to: 'open' }
              }
            ]
          }
        }
  );
  show(<KeeItems scope={[]} />);
  fireEvent.click(await screen.findByRole('button', { name: '等法务确认合同条款' }));
  const detail = await screen.findByRole('list', { name: '经过' });
  expect(detail.textContent).toContain('其他状态 → 进行中');
  expect(detail.textContent).not.toContain('future_state');
});

it('moves a bundled daily item to the device time zone before enabling it', async () => {
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
    timeZone: 'Asia/Shanghai'
  } as Intl.ResolvedDateTimeFormatOptions);
  api.command.mockImplementation(async (path: string) =>
    path.endsWith('/update') ? { definitionDigest: 'localized' } : {}
  );
  show(
    <KeeSettings
      resident={resident([
        {
          id: 'brief',
          name: '每日简报',
          enabled: false,
          definitionDigest: 'provisioned',
          schedule: { kind: 'daily', time: '09:00', timezone: 'UTC' }
        }
      ])}
      modelLabel=""
      ratings={[]}
      changeStatus={vi.fn()}
      savingStatus={false}
      failedStatus={false}
      saveQuietHours={vi.fn()}
      savingQuietHours={false}
      failedQuietHours={false}
      refresh={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('switch', { name: '每日简报' }));
  await waitFor(() => expect(api.command).toHaveBeenCalledTimes(2));
  expect(api.command.mock.calls).toEqual([
    [
      '/api/v1/automation-tasks/update',
      {
        id: 'brief',
        expectedDefinitionDigest: 'provisioned',
        patchFields: ['schedule'],
        schedule: { kind: 'daily', time: '09:00', timezone: 'Asia/Shanghai' }
      }
    ],
    [
      '/api/v1/automation-tasks/enablement',
      { id: 'brief', expectedDefinitionDigest: 'localized', enabled: true }
    ]
  ]);
});

it('names the daily brief schedule in a readable zone instead of raw UTC', () => {
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
    timeZone: 'Asia/Shanghai'
  } as Intl.ResolvedDateTimeFormatOptions);
  show(
    <KeeSettings
      resident={resident([
        {
          id: 'brief',
          name: '每日简报',
          enabled: true,
          definitionDigest: 'provisioned',
          schedule: { kind: 'daily', time: '09:00', timezone: 'UTC' }
        }
      ])}
      modelLabel=""
      ratings={[]}
      changeStatus={vi.fn()}
      savingStatus={false}
      failedStatus={false}
      saveQuietHours={vi.fn()}
      savingQuietHours={false}
      failedQuietHours={false}
      refresh={vi.fn()}
    />
  );
  expect(screen.getByText(/每天 09:00（协调世界时 · UTC\+00:00）/)).toBeTruthy();
  expect(screen.getByText(/本机时区（北京时间 · UTC\+08:00）/)).toBeTruthy();
});

it('shows a bundled skill description in the settings instructions', async () => {
  show(
    <KeeSettings
      resident={{
        ...resident(),
        skills: [
          {
            name: 'daily-brief',
            title: '每日简报',
            description: '从待处理目标、等待所有者确认的事项和今天的日程生成简报。',
            instruction: '核对当前未完成目标。'
          }
        ]
      }}
      modelLabel=""
      ratings={[]}
      changeStatus={vi.fn()}
      savingStatus={false}
      failedStatus={false}
      saveQuietHours={vi.fn()}
      savingQuietHours={false}
      failedQuietHours={false}
      refresh={vi.fn()}
    />
  );
  // The resident binding carries a skill's description alongside its
  // instruction; settings must show what the skill is for, not only its body.
  fireEvent.click(screen.getByText('每日简报'));
  expect(
    await screen.findByText('从待处理目标、等待所有者确认的事项和今天的日程生成简报。')
  ).toBeTruthy();
});

it('edits stored workflows as ordinary memories without a plugin', async () => {
  const entry = {
    id: '01920612-1000-7000-8000-000000000003',
    kind: 'workflow' as const,
    text: '方法 · 交接快照\n场景 · 月度复盘\n\n用快照作标题。',
    revision: 3,
    sourceSessionId: null,
    createdAt: '2026-12-09T01:00:00Z',
    updatedAt: '2026-12-09T01:00:00Z'
  };
  vi.spyOn(scopedMemoryApi, 'entries').mockResolvedValue([entry]);
  const write = vi.spyOn(scopedMemoryApi, 'writeEntry').mockResolvedValue({
    id: '01920612-1000-7000-8000-000000000004',
    revision: 1,
    replayed: false
  });
  function Memories() {
    return <KeeMemories entries={useKeeMemoryEntries(['owner'], true)} />;
  }
  show(<Memories />);
  fireEvent.click(await screen.findByRole('button', { name: '更正' }));
  fireEvent.change(screen.getByRole('textbox', { name: '记忆正文' }), {
    target: { value: entry.text.replace('用快照作标题。', '仅写日期。') }
  });
  fireEvent.click(screen.getByRole('button', { name: '保存更正' }));
  await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
  expect(write.mock.calls[0]![0].change).toEqual({
    operation: 'correct',
    id: entry.id,
    expectedRevision: 3,
    kind: 'workflow',
    text: '方法 · 交接快照\n场景 · 月度复盘\n\n仅写日期。'
  });
});

it('flags a due item in 该看的事 that is waiting for the owner to answer a reminder', async () => {
  const base: OwnerItem = {
    id: 'reminded',
    kind: 'commitment',
    title: '周五前给财务回数字',
    outcome: null,
    state: 'open',
    nextActor: 'owner',
    counterpartContactId: null,
    reviewAt: null,
    dueAt: '2026-01-01T00:00:00Z',
    trust: 'owner',
    createdBy: 'conversation',
    ignored: 0,
    remindedAt: '2026-12-10T01:00:00Z',
    remindReason: null,
    revision: 2,
    createdAt: '2026-12-09T01:00:00Z',
    updatedAt: '2026-12-10T01:00:00Z',
    closedAt: null
  };
  function Today() {
    return (
      <KeeToday
        resident={resident()}
        running={{ value: 0 }}
        waiting={{ value: 0 }}
        waitingSessions={[]}
        activity={{ runs: [], items: [], ratings: [], goals: [], nextCursor: null }}
        activityFailed={false}
        refreshActivity={vi.fn()}
        items={[base]}
        changeItem={useOwnerItemChange([])}
      />
    );
  }
  show(<Today />);
  // The full item list marks a live item that is waiting for the owner to
  // answer a reminder; the 该看的事 dashboard shows the same due item and must
  // carry the same flag instead of hiding that the owner owes an answer.
  const due = screen.getByRole('region', { name: '该看的事' });
  // The badge leads on a collapsed digest card; the list shows only expanded.
  expect(within(due).getByText('1')).toBeTruthy();
  fireEvent.click(within(due).getByRole('button', { name: '展开' }));
  expect(within(due).getByText('待回应提醒')).toBeTruthy();
});

it('shows the recorded outcome of a due item in 该看的事, as the items list does', () => {
  const base: OwnerItem = {
    id: 'answered',
    kind: 'commitment',
    title: '周五前给财务回数字',
    outcome: '已把季度数字发给了财务，等对方确认。',
    state: 'open',
    nextActor: 'owner',
    counterpartContactId: null,
    reviewAt: null,
    dueAt: '2026-01-01T00:00:00Z',
    trust: 'owner',
    createdBy: 'conversation',
    ignored: 0,
    remindedAt: null,
    remindReason: null,
    revision: 2,
    createdAt: '2026-12-09T01:00:00Z',
    updatedAt: '2026-12-10T01:00:00Z',
    closedAt: null
  };
  function Today() {
    return (
      <KeeToday
        resident={resident()}
        running={{ value: 0 }}
        waiting={{ value: 0 }}
        waitingSessions={[]}
        activity={{ runs: [], items: [], ratings: [], goals: [], nextCursor: null }}
        activityFailed={false}
        refreshActivity={vi.fn()}
        items={[base]}
        changeItem={useOwnerItemChange([])}
      />
    );
  }
  show(<Today />);
  // The outcome is durable data a run or the owner wrote; the items list shows
  // it (KeeItems), so the 该看的事 dashboard must not drop it for the same item.
  const due = screen.getByRole('region', { name: '该看的事' });
  fireEvent.click(within(due).getByRole('button', { name: '展开' }));
  expect(within(due).getByText('已把季度数字发给了财务，等对方确认。')).toBeTruthy();
});

it('dates a running goal on the today panel, as the follow-up page does', () => {
  const goal = {
    id: 'goal',
    sessionId: 'session',
    title: '会话',
    status: 'active',
    updatedAt: '2026-12-09T01:00:00Z',
    objective: '推进季度目标'
  };
  function Today() {
    return (
      <KeeToday
        resident={resident()}
        running={{ value: 0 }}
        waiting={{ value: 0 }}
        waitingSessions={[]}
        activity={{ runs: [], items: [], ratings: [], goals: [goal], nextCursor: null }}
        activityFailed={false}
        refreshActivity={vi.fn()}
        items={[]}
        changeItem={useOwnerItemChange([])}
      />
    );
  }
  const { container } = show(<Today />);
  // The follow-up page dates each goal by updatedAt; the today panel must not
  // drop that fact.
  expect(container.querySelector(`time[datetime="${goal.updatedAt}"]`)).not.toBeNull();
});

it('names the session a running goal belongs to on the today panel, as the follow-up page does', () => {
  const goal = {
    id: 'goal',
    sessionId: 'session',
    title: '季度规划会议',
    status: 'active',
    updatedAt: '2026-12-09T01:00:00Z',
    objective: '推进季度目标'
  };
  function Today() {
    return (
      <KeeToday
        resident={resident()}
        running={{ value: 0 }}
        waiting={{ value: 0 }}
        waitingSessions={[]}
        activity={{ runs: [], items: [], ratings: [], goals: [goal], nextCursor: null }}
        activityFailed={false}
        refreshActivity={vi.fn()}
        items={[]}
        changeItem={useOwnerItemChange([])}
      />
    );
  }
  show(<Today />);
  // The follow-up page names each goal's session (goal.title); the today panel
  // shows the same goal record and must keep that context instead of dropping it.
  expect(screen.getByText('季度规划会议')).toBeTruthy();
});

it('shows who must act next on a live item', async () => {
  api.get.mockResolvedValue({
    items: [
      {
        id: 'waiting',
        kind: 'waiting',
        title: '等法务确认合同条款',
        outcome: null,
        state: 'open',
        nextActor: 'other',
        counterpartContactId: null,
        reviewAt: null,
        dueAt: null,
        trust: 'owner',
        createdBy: 'conversation',
        ignored: 0,
        remindedAt: null,
        remindReason: null,
        revision: 1,
        createdAt: '2026-12-09T01:00:00Z',
        updatedAt: '2026-12-09T01:00:00Z',
        closedAt: null
      }
    ]
  });
  show(<KeeItems scope={[]} />);
  expect(await screen.findByText('等待对方')).toBeTruthy();
});

it('flags a live item that is waiting for the owner to answer a reminder', async () => {
  api.get.mockResolvedValue({
    items: [
      {
        id: 'reminded',
        kind: 'commitment',
        title: '周五前给财务回数字',
        outcome: null,
        state: 'open',
        nextActor: 'owner',
        counterpartContactId: null,
        reviewAt: null,
        dueAt: null,
        trust: 'owner',
        createdBy: 'conversation',
        ignored: 0,
        remindedAt: '2026-12-10T01:00:00Z',
        remindReason: null,
        revision: 2,
        createdAt: '2026-12-09T01:00:00Z',
        updatedAt: '2026-12-10T01:00:00Z',
        closedAt: null
      }
    ]
  });
  show(<KeeItems scope={[]} />);
  expect(await screen.findByText('待回应提醒')).toBeTruthy();
});

it('shows when a live item was captured when it has no other time', async () => {
  api.get.mockResolvedValue({
    items: [
      {
        id: 'live',
        kind: 'commitment',
        title: '周五前给财务回数字',
        outcome: null,
        state: 'open',
        nextActor: 'owner',
        counterpartContactId: null,
        reviewAt: null,
        dueAt: null,
        trust: 'owner',
        createdBy: 'conversation',
        ignored: 0,
        remindedAt: null,
        remindReason: null,
        revision: 2,
        createdAt: '2026-12-09T01:00:00Z',
        updatedAt: '2026-12-12T08:00:00Z',
        closedAt: null
      }
    ]
  });
  show(<KeeItems scope={[]} />);
  // A live item with no due or follow-up date otherwise shows no time at all;
  // surface when it was captured so the row is not undated.
  expect(await screen.findByText(/记下于/)).toBeTruthy();
  expect(document.querySelector('time[datetime="2026-12-09T01:00:00Z"]')).not.toBeNull();
});

it('shows when a closed item ended rather than its last edit time', async () => {
  api.get.mockResolvedValue({
    items: [
      {
        id: 'closed',
        kind: 'commitment',
        title: '周五前给财务回数字',
        outcome: null,
        state: 'done',
        nextActor: 'owner',
        counterpartContactId: null,
        reviewAt: null,
        dueAt: null,
        trust: 'owner',
        createdBy: 'conversation',
        ignored: 0,
        remindedAt: null,
        remindReason: null,
        revision: 4,
        createdAt: '2026-12-09T01:00:00Z',
        updatedAt: '2026-12-12T08:00:00Z',
        closedAt: '2026-12-10T01:00:00Z'
      }
    ]
  });
  show(<KeeItems scope={[]} />);
  // Closed items live under the 已结束 filter, not the default live list.
  fireEvent.click(await screen.findByRole('radio', { name: '已结束' }));
  // updatedAt moved after the item was closed; the end time is its own field.
  expect(await screen.findByText(/结束于/)).toBeTruthy();
});

// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { OwnerItem } from '@keeco/contracts';
import { KeeItems, useOwnerItemChange } from './KeeItems';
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
      { id: 'due', sessionId: 'home', runId: 'background', text: '报销单明天到期' },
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
  expect(within(reminders).getAllByRole('listitem')).toHaveLength(1);
  expect(within(reminders).getByText('报销单明天到期')).toBeTruthy();

  fireEvent.click(within(reminders).getByRole('button', { name: '采纳' }));
  await waitFor(() => expect(refresh).toHaveBeenCalled());
  expect(api.command).toHaveBeenCalledWith(
    '/api/v1/sessions/home/items/due/feedback',
    expect.objectContaining({ rating: 'up' })
  );

  const due = screen.getByRole('region', { name: '该看的事' });
  expect(within(due).getAllByRole('listitem')).toHaveLength(2);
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

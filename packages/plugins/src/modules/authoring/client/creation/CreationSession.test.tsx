import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState, useSyncExternalStore } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { KeeCoCreationCandidate } from '@keeco/contracts';
import { CreationCandidateCard, CreationSession } from './CreationSession';
import {
  ContributionContext,
  SessionContributions
} from '@keeco/shared/pluginUI/sessionExtensions';
import { composeSessionUI } from '@keeco/shared/pluginUI/session';
import { SlotSignalContext } from '@keeco/client-ui';

const request = vi.hoisted(() => vi.fn());
const auth = vi.hoisted(() => ({ status: 'authenticated' }));
vi.mock('@keeco/shared/api/client', () => ({ apiRequest: request }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    status: auth.status,
    user: {
      kind: 'local-owner',
      ownerId: 'creation-test-owner',
      id: 'creation-test-user',
      tenantId: 'creation-test-tenant'
    }
  })
}));
const candidate: KeeCoCreationCandidate = {
  id: 'candidate',
  createdAt: '2026-11-28T00:00:00Z',
  digest: 'sha256:reviewed',
  kind: 'Skill',
  title: '周会行动项',
  version: '0.1.0',
  baseId: null,
  files: [{ path: 'skills/meeting/SKILL.md', text: 'Keep missing facts explicit.' }],
  changes: [],
  members: [],
  operations: [],
  dependencies: [],
  permissions: [],
  release: null,
  generation: { durationMs: 1234, modelCalls: 1, repairCount: 0, usageComplete: false }
};
const mount = (extra = {}) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <CreationCandidateCard
        candidate={candidate}
        sessionId="session"
        scopeKey="owner"
        onRefresh={vi.fn()}
        {...extra}
      />
    </QueryClientProvider>
  );
beforeEach(() => {
  request.mockReset();
  auth.status = 'authenticated';
});

it('names the creation kind in Chinese instead of the raw enum', () => {
  mount();
  expect(screen.getByText('技能 · 0.1.0')).toBeTruthy();
  expect(screen.queryByText('Skill · 0.1.0')).toBeNull();
});

it('distinguishes structural validation from execution and keeps files readable', () => {
  mount();
  expect(screen.getByText('结构校验已通过。业务行为尚未在此候选上验证。')).toBeTruthy();
  expect(screen.getByText(/用量回执不完整/)).toBeTruthy();
  expect(screen.getByText('Keep missing facts explicit.')).toBeTruthy();
  expect(request).not.toHaveBeenCalled();
});

it('publishes only after explicit review confirmation using the displayed digest', async () => {
  request.mockResolvedValue({ id: 'release', resourceId: 'resource', revisionId: 'revision' });
  mount();
  fireEvent.click(screen.getByRole('button', { name: '审阅并发布' }));
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '确认发布此版本' }));
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  expect(request).toHaveBeenCalledWith(
    '/api/v1/keeco-creation/sessions/session/candidates/candidate/publish',
    { method: 'POST', body: { digest: 'sha256:reviewed' } }
  );
  await waitFor(() => expect(screen.getByText('此版本已发布到个人资源库。')).toBeTruthy());
});

it('retains the draft and exposes a failed publication without claiming success', async () => {
  request.mockRejectedValue(Error('候选内容已变化，请重新审阅。'));
  mount();
  fireEvent.click(screen.getByRole('button', { name: '审阅并发布' }));
  fireEvent.click(screen.getByRole('button', { name: '确认发布此版本' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('候选内容已变化'));
  expect(screen.getByText('候选已保存')).toBeTruthy();
});

it('blocks publication when latest-candidate refresh failed', () => {
  mount({ refreshError: true });
  expect((screen.getByRole('button', { name: '审阅并发布' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect(request).not.toHaveBeenCalled();
});

function mountExtension(sessionId = 'office-session', cached = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (cached)
    client.setQueryData(['creation-candidate', 'owner', sessionId], {
      candidate,
      token: 'known-revision'
    });
  const store = new SessionContributions({ scopeKey: 'owner', sessionId });
  const lifetime = new AbortController();
  function Host() {
    const [draft, setDraft] = useState('尚未发送的招聘需求');
    const ui = composeSessionUI(useSyncExternalStore(store.subscribe, store.snapshot));
    return (
      <ContributionContext.Provider value={store}>
        <SlotSignalContext.Provider value={lifetime.signal}>
          <CreationSession
            scopeKey="owner"
            sessionId={sessionId}
            toolActivity={(matches) =>
              sessionId === 'creation-session' && matches('creation.generate')
                ? 'generated'
                : undefined
            }
          />
        </SlotSignalContext.Provider>
        <input aria-label="主会话草稿" value={draft} onChange={(e) => setDraft(e.target.value)} />
        <button>Office 文档操作</button>
        <div aria-label="主会话插件控件">
          {ui.composer.map((item) => (
            <div key={item.key}>{item.controls}</div>
          ))}
        </div>
        {ui.timelineEntries.map((item) => (
          <div key={item.key}>{item.node}</div>
        ))}
      </ContributionContext.Provider>
    );
  }
  render(
    <QueryClientProvider client={client}>
      <Host />
    </QueryClientProvider>
  );
  return { client, store };
}

it('does not activate a candidate reader or composer controls without a creation binding', async () => {
  const { client, store } = mountExtension();
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(request).not.toHaveBeenCalled();
  expect(composeSessionUI(store.snapshot()).composer).toEqual([]);
  expect(composeSessionUI(store.snapshot()).timelineEntries).toEqual([]);
  expect((screen.getByRole('textbox', { name: '主会话草稿' }) as HTMLInputElement).value).toBe(
    '尚未发送的招聘需求'
  );
  expect(screen.getByRole('button', { name: 'Office 文档操作' })).toBeTruthy();
});

it.each(['no-session', 'signed-out'])(
  'does not discover or display candidates when %s',
  async (state) => {
    if (state === 'signed-out') auth.status = 'unauthenticated';
    const { client, store } = mountExtension(
      state === 'no-session' ? '' : 'creation-session',
      true
    );
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(request).not.toHaveBeenCalled();
    expect(composeSessionUI(store.snapshot()).timelineEntries).toEqual([]);
    expect(composeSessionUI(store.snapshot()).composer).toEqual([]);
  }
);

it('keeps candidate failures within an existing creation card and leaves host controls intact', async () => {
  request.mockRejectedValue(Error('Creation candidate unavailable'));
  const { store } = mountExtension('creation-session', true);
  const draft = screen.getByRole('textbox', { name: '主会话草稿' });
  const office = screen.getByRole('button', { name: 'Office 文档操作' });
  fireEvent.change(draft, { target: { value: '保留这个输入' } });
  await screen.findByText('无法确认这是最新候选，请重新读取后发布。');
  expect(
    screen.getByRole('region', { name: 'KeeCo 创作结果' }).contains(screen.getByRole('alert'))
  ).toBe(true);
  expect(composeSessionUI(store.snapshot()).composer).toEqual([]);
  expect(screen.getByRole('textbox', { name: '主会话草稿' })).toBe(draft);
  expect((draft as HTMLInputElement).value).toBe('保留这个输入');
  expect(screen.getByRole('button', { name: 'Office 文档操作' })).toBe(office);
});

it('uses the structured API query for conditional reads and retains the unchanged candidate', async () => {
  request.mockResolvedValue({ unchanged: true });
  const { client } = mountExtension('creation-session', true);
  await screen.findByRole('region', { name: 'KeeCo 创作结果' });
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(request).toHaveBeenCalledWith(
    '/api/v1/keeco-creation/sessions/creation-session/candidate',
    {
      signal: expect.any(AbortSignal),
      query: { known: 'known-revision' }
    }
  );
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText('候选已保存')).toBeTruthy();
});

it('offers read recovery inside the owned timeline card on a first-load failure', async () => {
  request.mockRejectedValue(Error('Unavailable'));
  const { store } = mountExtension('creation-session');
  await screen.findByText('当前会话的创作候选暂时无法读取。');
  const card = screen.getByRole('region', { name: 'KeeCo 创作结果' });
  expect(card.contains(screen.getByRole('alert'))).toBe(true);
  expect(composeSessionUI(store.snapshot()).composer).toEqual([]);
  request.mockResolvedValue({ candidate, token: 'recovered' });
  fireEvent.click(screen.getByRole('button', { name: '重新读取' }));
  await screen.findByText('候选已保存');
  expect(screen.queryByRole('alert')).toBeNull();
});

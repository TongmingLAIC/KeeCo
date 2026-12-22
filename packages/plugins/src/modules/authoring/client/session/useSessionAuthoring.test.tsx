import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionItemView } from '@keeco/contracts';
import type { AuthoringSession } from './activity';
import { useSessionCreators } from './useSessionCreators';
import { useSessionOptimizations } from './useSessionOptimizations';

const api = vi.hoisted(() => ({ apiGet: vi.fn(), apiCommand: vi.fn() }));
vi.mock('@keeco/shared/api', () => api);
const plain: AuthoringSession = {
  identity: 'account',
  sessionId: 'a',
  enabled: true,
  hasOtherInteraction: false,
  toolActivity: undefined,
  inputs: []
};
const creations = '/api/v1/sessions/a/creations';
const optimizations = '/api/v1/sessions/a/optimizations';
const paths = () => api.apiGet.mock.calls.map(([path]) => path);
const tick = (ms = 20) => act(() => vi.advanceTimersByTimeAsync(ms));
const message = (text: string, fields = {}): SessionItemView => ({
  itemId: 'input:i',
  sessionId: 'a',
  parentItemId: null,
  kind: 'user_message',
  revision: 2,
  throughCursor: '12',
  audience: 'members',
  payload: { inputId: 'i', text, kind: 'advance', status: 'processed', ...fields }
});
const tool = (name: string, revision: string): AuthoringSession => ({
  ...plain,
  toolActivity: (matches, scope) => (scope === 'history' && matches(name) ? revision : undefined)
});

function mount(initialProps: AuthoringSession) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 30000, gcTime: Infinity } }
  });
  return renderHook(
    (input) => ({
      creator: useSessionCreators(input),
      optimization: useSessionOptimizations(input)
    }),
    {
      initialProps,
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      )
    }
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('leaves ordinary chat, unexecuted inputs and unrelated history idle until the menu opens', async () => {
  const hook = mount({
    ...tool('agent_creator_catalog', '1'),
    inputs: ['queued', 'accepted', 'blocked', 'rejected', 'withdrawn'].map((status) => ({
      id: status,
      status,
      text: '/skill-creator'
    })),
    items: {
      normal: message('请告诉我 /skill-creator 的用法'),
      similar: message('/agent-optimize-extra'),
      steer: message('/agent-optimize', { kind: 'steer' }),
      historical: message('/skill-creator', { historical: true }),
      other: { ...message('/skill-creator'), sessionId: 'b' }
    }
  });
  window.dispatchEvent(new Event('focus'));
  document.dispatchEvent(new Event('visibilitychange'));
  await tick(60000);
  expect(paths()).toEqual([]);
  expect(api.apiCommand).not.toHaveBeenCalled();
  const command = {
    id: 'skill-creator',
    command: '/skill-creator',
    name: '技能创建',
    description: ''
  };
  api.apiGet.mockResolvedValue({ commands: [command] });
  act(() => hook.result.current.creator.requestCommands());
  await tick();
  expect(hook.result.current.creator.commands).toEqual([command]);
  hook.rerender({ ...plain, sessionId: 'b' });
  hook.rerender(plain);
  hook.rerender({ ...plain, enabled: false });
  act(() => hook.result.current.creator.requestCommands());
  await tick(60000);
  expect(paths()).toEqual(['/api/v1/session-commands']);
});

it('restores processed commands from the timeline and only polls while each job is running', async () => {
  api.apiGet
    .mockResolvedValueOnce({ creations: [{ state: 'drafting' }] })
    .mockResolvedValueOnce({ optimizations: [{ state: 'running' }] })
    .mockResolvedValueOnce({ optimizations: [{ state: 'reviewing' }] })
    .mockResolvedValueOnce({ creations: [{ state: 'published' }] });
  const history = { ...plain, items: { i: message(' /skill-creator\n创建周报') } };
  const hook = mount(history);
  await tick();
  expect(paths()).toEqual([creations]);
  expect(hook.result.current.creator.loaded).toBe(true);
  hook.rerender({
    ...history,
    inputs: [{ id: 'j', text: '/agent-optimize 优化', kind: 'queue', status: 'runtime_received' }]
  });
  await tick();
  expect(paths()).toEqual([creations, optimizations]);
  await tick(3000);
  expect(hook.result.current.optimization.jobs[0]?.state).toBe('reviewing');
  await tick(2000);
  expect(hook.result.current.creator.creations[0]?.state).toBe('published');
  await tick(60000);
  expect(paths()).toEqual([creations, optimizations, optimizations, creations]);
});

it('requires execution evidence for failed inputs and loads the catalog only for configuration', async () => {
  const item = message('/skill-optimize', { status: 'failed' });
  const hook = mount({ ...plain, items: { i: item } });
  await tick();
  expect(paths()).toEqual([]);
  const history = {
    ...plain,
    items: { i: { ...item, requestedExecution: { runId: 'run', actorId: 'actor' } } }
  };
  api.apiGet
    .mockResolvedValueOnce({ optimizations: [{ state: 'collecting' }] })
    .mockResolvedValueOnce({ suites: [] });
  hook.rerender(history);
  await tick();
  await tick();
  expect(paths()).toEqual([optimizations, optimizations + '/catalog']);
  expect(hook.result.current.optimization.catalog).toEqual({ suites: [] });
  hook.rerender({ ...history, enabled: false });
  await tick(60000);
  expect(hook.result.current.optimization.catalog).toBeUndefined();
  expect(hook.result.current.optimization.jobs).toEqual([]);
  expect(paths()).toHaveLength(2);
});

it.each([
  ['agent_creator_create', creations],
  ['skill_optimize_configure', optimizations]
])(
  'refreshes %s once after a slow first read and cancels pending refresh on switch',
  async (name, path) => {
    let finish!: () => void;
    api.apiGet
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ creations: [], optimizations: [] });
          })
      )
      .mockResolvedValue({
        creations: [{ state: 'drafting' }],
        optimizations: [{ state: 'running' }]
      });
    const hook = mount(tool(name, '1'));
    hook.rerender(tool(name, '2'));
    hook.rerender(tool(name, '3'));
    await tick(1000);
    expect(paths()).toEqual([path]);
    finish();
    await tick();
    await tick(550);
    expect(paths()).toEqual([path, path]);
    hook.rerender(tool(name, '4'));
    hook.rerender({ ...plain, sessionId: 'b' });
    await tick(10000);
    expect(hook.result.current.creator.creations).toEqual([]);
    expect(hook.result.current.optimization.jobs).toEqual([]);
    expect(paths()).toEqual([path, path]);
    hook.rerender(tool(name, '5'));
    await tick();
    expect(paths()).toEqual([path, path, path]);
  }
);

import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRunnableAgentSpec } from '@keeco/plugins/authoring/client/agentWorkflow/model/agentDraftFactory';
import SessionAgentDebugConversation from './SessionAgentDebugConversation';
import { initialSessionViewState } from '../session/sessionReducer';
const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  attachment: vi.fn(),
  upload: vi.fn(),
  submit: vi.fn(),
  stop: vi.fn(),
  view: vi.fn(),
  timeline: vi.fn(),
  liveRun: null as object | null
}));
vi.mock('../../shared/auth', () => ({ useAuth: () => ({ user: { id: 'person' } }) }));
vi.mock('../../shared/api', async (importOriginal) => {
  // Same resolved module as '@keeco/shared/api' (vite alias): keep the real
  // exports so useSessionAttachments' named imports survive, replace only the
  // network entry points the debug transport exercises.
  const actual = await importOriginal<typeof import('../../shared/api')>();
  return {
    ...actual,
    apiCommand: (...args: unknown[]) => mocks.api(...args),
    getAgentAttachment: mocks.attachment,
    uploadAgentAttachment: mocks.upload
  };
});
vi.mock('../session/useSessionView', () => ({
  useSessionView: (id: unknown, options: unknown) => {
    mocks.view(id, options);
    return {
      state: { ...initialSessionViewState, liveRun: mocks.liveRun },
      submit: mocks.submit,
      stop: mocks.stop,
      refresh: vi.fn(),
      submitting: false
    };
  }
}));
vi.mock('../session/SessionTimeline', () => ({
  default: (props: unknown) => {
    mocks.timeline(props);
    return <div>会话消息</div>;
  }
}));
vi.mock('../session/SubmissionRecovery', () => ({ default: () => null }));
vi.mock('../session/SessionComposerInput', () => ({
  default: ({
    value,
    onValueChange,
    onSubmit,
    execution,
    alert
  }: {
    value: string;
    onValueChange: (value: string) => void;
    onSubmit: () => void;
    execution: { busy: boolean; stop: { onAction: () => void } };
    alert?: { message: string };
  }) => (
    <>
      {alert ? <p role="alert">{alert.message}</p> : null}
      <textarea aria-label="消息" value={value} onChange={(e) => onValueChange(e.target.value)} />
      <button onClick={execution.busy ? execution.stop.onAction : onSubmit}>
        {execution.busy ? '停止' : '发送'}
      </button>
    </>
  )
}));
const spec = createRunnableAgentSpec({
  key: 'test',
  name: '研究助手',
  goal: '研究',
  sandbox: false,
  modelId: 'model',
  modelCatalogId: 'catalog',
  modelRevisionDigest: `sha256:${'a'.repeat(64)}`
});
const reference = { agentId: 'agent', snapshotId: 'snapshot', behaviorDigest: 'digest' };
const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
});
const mount = (ui: ReactElement) =>
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>
  );
const _remount = mount;
beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  mocks.liveRun = null;
  mocks.api.mockResolvedValue(reference);
  mocks.submit.mockResolvedValue({ ok: true, sessionId: 'session' });
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});
describe('shared Session draft debug transport', () => {
  it('loads debug history through the real query transport and switches to the selected session', async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          sessions: [
            {
              sessionId: 'saved-debug-session',
              title: '已保存的调试',
              lifecycle: 'active',
              updatedAt: '2026-10-13T00:00:00Z'
            }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetch);
    mount(
      <SessionAgentDebugConversation
        agentId="agent"
        spec={spec}
        agentProfile={{ name: '研究助手' }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '查看调试历史' }));
    fireEvent.click(await screen.findByText('已保存的调试'));
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/agents/session-debug-sessions?agentId=agent'),
      expect.any(Object)
    );
    expect(mocks.view.mock.lastCall?.[0]).toBe('saved-debug-session');
  });
  it('uses the shared centered start surface until a debug session is created', async () => {
    const { container } = mount(
      <SessionAgentDebugConversation
        agentId="agent"
        spec={spec}
        agentProfile={{ name: '研究助手' }}
      />
    );
    expect(screen.getByRole('region', { name: '开始新会话' })).toBeTruthy();
    expect(container.querySelector('.sess-conversation')?.getAttribute('data-start')).toBe('true');
    expect(mocks.timeline).not.toHaveBeenCalled();
    await act(async () => mocks.view.mock.lastCall?.[1].onCreated('server-issued-session'));
    expect(screen.queryByRole('region', { name: '开始新会话' })).toBeNull();
    expect(container.querySelector('.sess-conversation')?.hasAttribute('data-start')).toBe(false);
    expect(mocks.timeline).toHaveBeenCalled();
    fireEvent.click(screen.getByText('新建调试'));
    expect(screen.getByRole('region', { name: '开始新会话' })).toBeTruthy();
  });
  it('captures the complete latest draft and submits only its reference through Session', async () => {
    const { rerender } = mount(
      <SessionAgentDebugConversation
        agentId="agent"
        spec={spec}
        agentProfile={{ name: '研究助手' }}
      />
    );
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '第一轮' } });
    fireEvent.click(screen.getByText('发送'));
    await waitFor(() =>
      expect(mocks.submit).toHaveBeenCalledWith({
        text: '第一轮',
        attachments: [],
        plugins: [],
        agentDebug: reference
      })
    );
    expect(mocks.api).toHaveBeenCalledWith('/api/v1/agents/session-debug-snapshots', {
      agentId: 'agent',
      spec
    });
    expect(mocks.view.mock.lastCall?.[1].scope).toContain('agent-debug:');
    const changed = { ...spec, instructions: { ...spec.instructions, system: '新的指令' } };
    rerender(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <SessionAgentDebugConversation
            agentId="agent"
            spec={changed}
            agentProfile={{ name: '研究助手' }}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    await waitFor(() =>
      expect(screen.getByRole('textbox').getAttribute('value')).not.toBe('第一轮')
    );
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '第二轮' } });
    fireEvent.click(screen.getByText('发送'));
    await waitFor(() =>
      expect(mocks.api).toHaveBeenLastCalledWith('/api/v1/agents/session-debug-snapshots', {
        agentId: 'agent',
        spec: changed
      })
    );
    expect(mocks.submit.mock.calls.every(([body]) => !body.modelId && !body.agentId)).toBe(true);
  });
  it('restores its accepted session after remount without using normal conversation preferences', async () => {
    localStorage.setItem('normal-preference-sentinel', 'unchanged');
    const props = { agentId: 'agent', spec, agentProfile: { name: '研究助手' } };
    const mounted = mount(<SessionAgentDebugConversation {...props} />);
    await act(async () => mocks.view.mock.lastCall?.[1].onCreated('server-issued-session'));
    mounted.unmount();
    mount(<SessionAgentDebugConversation {...props} />);
    expect(mocks.view.mock.lastCall?.[0]).toBe('server-issued-session');
    expect(localStorage.getItem('normal-preference-sentinel')).toBe('unchanged');
    fireEvent.click(screen.getByText('新建调试'));
    expect(mocks.view.mock.lastCall?.[0]).toBeNull();
  });

  it('keeps the question and sends no Session input when snapshot admission refuses', async () => {
    mocks.api.mockRejectedValue(new Error('不支持沙箱'));
    mount(
      <SessionAgentDebugConversation
        agentId="agent"
        spec={spec}
        agentProfile={{ name: '研究助手' }}
      />
    );
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '保留问题' } });
    fireEvent.click(screen.getByText('发送'));
    await screen.findByText('不支持沙箱');
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('保留问题');
    expect(mocks.submit).not.toHaveBeenCalled();
  });
  it('stops the actual Session run and uses server timeline state', () => {
    mocks.liveRun = { runId: 'actual-run' };
    mount(
      <SessionAgentDebugConversation
        agentId="agent"
        spec={spec}
        agentProfile={{ name: '研究助手' }}
      />
    );
    fireEvent.click(screen.getByText('停止'));
    expect(mocks.stop).toHaveBeenCalledOnce();
    expect(mocks.timeline.mock.lastCall?.[0].state.liveRun).toEqual({ runId: 'actual-run' });
    expect(mocks.api).not.toHaveBeenCalled();
  });
});

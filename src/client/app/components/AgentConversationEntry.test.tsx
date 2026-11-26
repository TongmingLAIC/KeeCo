import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentInputComposerProps } from '@keeco/components/advanced';
import { AgentConversationEntry } from './AgentConversationEntry';
const mocks = vi.hoisted(() => ({ handoff: vi.fn() }));
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ status: 'authenticated' }) }));
vi.mock('@keeco/shared/auth/authChallengeContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth/authChallengeContext')>();
  return { ...actual, useAuthChallenge: () => ({ requestLogin: vi.fn() }) };
});

vi.mock('@keeco/shared/hooks', () => ({
  useSelfExecutionModels: () => ({ data: [] }),
  useCollaborationRuntimeStatus: () => 'connected'
}));
vi.mock('@keeco/plugins/sessions/client/hooks/collaboration', () => ({
  useSelfExecutionModels: () => ({ data: [] }),
  useCollaborationRuntimeStatus: () => 'connected'
}));
vi.mock('../pages/userTaskDefaults', () => ({
  useUserTaskDefaults: () => [
    {
      pluginIds: ['plugin'],
      permission: 'always_ask',
      modelId: 'auto',
      thinking: 'standard',
      speed: 'balanced'
    },
    vi.fn()
  ]
}));
vi.mock('../pages/PluginCombinationModal', () => ({ PluginCombinationModal: () => null }));
vi.mock('@keeco/components/advanced', () => ({
  ATTACHMENT_ONLY_MESSAGE: '请处理附件',
  composerAttachmentPreviewUrl: () => undefined,
  AgentInputComposer: (props: AgentInputComposerProps) => (
    <div>
      <input
        aria-label="目标"
        value={props.value}
        onChange={(event) => props.onValueChange(event.target.value)}
      />
      <button
        onClick={() =>
          props.onSelectedParticipantsChange?.([
            { id: 'grant-a', name: 'A', kind: 'agent' },
            { id: 'grant-b', name: 'B', kind: 'agent' }
          ])
        }
      >
        选择参与者
      </button>
      <button onClick={() => props.onFilesSelected?.([new File(['test'], 'test.txt')])}>
        添加附件
      </button>
      <button onClick={props.onModelsConfigure}>管理模型</button>
      <button disabled={props.submitPending} onClick={props.onSubmit}>
        提交
      </button>
    </div>
  )
}));
beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);
function Destination() {
  const location = useLocation();
  mocks.handoff(location);
  return <div>协作页面</div>;
}
function open() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <Routes>
          <Route path="/" element={<AgentConversationEntry />} />
          <Route path="/agent" element={<Destination />} />
          <Route path="/settings/models" element={<Destination />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe('homepage entry handoff', () => {
  it('opens the model services settings directly from the composer', async () => {
    open();
    fireEvent.click(screen.getByRole('button', { name: '管理模型' }));
    await waitFor(() =>
      expect(mocks.handoff).toHaveBeenCalledWith(
        expect.objectContaining({ pathname: '/settings/models', search: '?tab=services' })
      )
    );
    expect(screen.queryByRole('dialog', { name: '选择默认模型' })).toBeNull();
  });

  it('hands all participants and files to the conversation without plan review', async () => {
    open();
    fireEvent.change(screen.getByLabelText('目标'), { target: { value: '分析材料' } });
    fireEvent.click(screen.getByText('选择参与者'));
    fireEvent.click(screen.getByText('添加附件'));
    fireEvent.click(screen.getByText('提交'));
    await screen.findByText('协作页面');
    const location = mocks.handoff.mock.calls.at(-1)?.[0];
    expect(new URLSearchParams(location.search).get('prompt')).toBe('分析材料');
    expect(new URLSearchParams(location.search).get('id')).toBeNull();
    expect(location.state.participants.map((item: { id: string }) => item.id)).toEqual([
      'grant-a',
      'grant-b'
    ]);
    expect(location.state.files[0].name).toBe('test.txt');
    expect(location.state.sessionPlugins).toEqual([]);
  });
  it('hands attachment-only input to the same upload and send flow', async () => {
    open();
    fireEvent.click(screen.getByText('添加附件'));
    fireEvent.click(screen.getByText('提交'));
    await waitFor(() => expect(mocks.handoff).toHaveBeenCalled());
    const location = mocks.handoff.mock.calls.at(-1)?.[0];
    expect(new URLSearchParams(location.search).get('prompt')).toBe('请处理附件');
    expect(location.state.files).toHaveLength(1);
  });
});

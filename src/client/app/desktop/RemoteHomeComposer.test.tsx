import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Link, MemoryRouter, Route, Routes, useLocation, useSearchParams } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { PeerSessionDirectoryGroup } from '@keeco/contracts';
import { ApiError } from '@keeco/shared/api/errors';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { MobileDeviceSessions } from './MobileDeviceSessions';

const { command, groups } = vi.hoisted(() => ({
  command: vi.fn(),
  groups: [] as PeerSessionDirectoryGroup[]
}));
vi.mock('@keeco/shared/api', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api')>()),
  apiCommand: command
}));
vi.mock('../session/SessionLayout', () => ({ useSharedSessionLayout: () => undefined }));
vi.mock('../session/useRemoteSessionGroups', () => ({
  useRemoteSessionGroups: () => ({ data: { groups }, refreshingDevices: new Set() })
}));
vi.mock('@keeco/shared/hooks/useMobileForm', () => ({ useMobileForm: () => true }));

const first = '019a1234-0000-7000-8000-000000000001';
const sharedPair = '019a1234-0000-7000-8000-000000000002';
const ownerPair = '019a1234-0000-7000-8000-000000000003';
const sessionId = '019a1234-0000-7000-8000-000000000004';
const second = '019a1234-0000-7000-8000-000000000005';
const create = '/api/v1/connectors/devices/lan/sessions-create';
const request = '/api/v1/connectors/devices/lan/sessions-request';
const token = 'original-remote-draft-token';
const draft = { status: 201, body: { submissionToken: token } };
const accepted = {
  status: 202,
  body: { status: 'accepted', sessionId, commandReceiptId: 'receipt' }
};
let subject = 0;

function Home({ identity }: { identity: string }) {
  const [params] = useSearchParams();
  const deviceId = params.get('homeDevice')!;
  return (
    <>
      <Link to={'/?homeDevice=' + second}>另一台电脑</Link>
      <Link to={'/?homeDevice=' + first}>第一台电脑</Link>
      <MobileDeviceSessions deviceId={deviceId} identity={identity} />
    </>
  );
}
function Detail() {
  const { pathname, search, state } = useLocation();
  return <output aria-label="目标">{pathname + search + ' ' + state?.sessionReturnTo}</output>;
}
function setup(canCreateSession = true) {
  const identity = 'test-subject-' + ++subject;
  groups.push(
    {
      deviceId: first,
      label: '工作电脑',
      pairingId: sharedPair,
      createPairingId: ownerPair,
      state: 'available',
      sessionsState: 'empty',
      canCreateSession,
      sessions: []
    },
    {
      deviceId: second,
      label: '便携电脑',
      pairingId: sharedPair,
      state: 'available',
      sessionsState: 'empty',
      canCreateSession: true,
      sessions: []
    }
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queryKeys.auth.me, { accountId: identity });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/?homeDevice=' + first]}>
        <Routes>
          <Route path="/" element={<Home identity={identity} />} />
          <Route path="/session/:id" element={<Detail />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return client;
}
function enter(text: string) {
  fireEvent.change(screen.getByPlaceholderText('发送到 工作电脑…'), { target: { value: text } });
}
function send() {
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
}
const expectedRoute =
  '/session/' + sessionId + '?device=' + first + '&pairing=' + ownerPair + '&grant=' + ownerPair;
afterEach(() => {
  cleanup();
  command.mockReset();
  groups.length = 0;
  sessionStorage.clear();
});

it('keeps creation private to an authorized device even with an empty session list', () => {
  setup(false);
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(command).not.toHaveBeenCalled();
});
it('sends the first turn with the owner pairing and keeps device context when the create response is lost', async () => {
  setup();
  command
    .mockRejectedValueOnce(new ApiError(503, '失去回执'))
    .mockResolvedValueOnce({ sessionId })
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce(accepted);
  enter('远端的第一条消息');
  send();
  await screen.findByText('未能确认新会话，请检查设备连接后重试。');
  send();
  expect((await screen.findByLabelText('目标')).textContent).toBe(
    expectedRoute + ' /?homeDevice=' + first
  );
  const calls = command.mock.calls.map(([path, body]) => [path, body]);
  expect(calls.map(([path]) => path)).toEqual([create, create, request, request]);
  expect(calls[0]?.[1]).toEqual({
    deviceId: first,
    pairingId: ownerPair,
    commandKey: expect.any(String)
  });
  expect(calls[1]).toEqual(calls[0]);
  const target = { sessionId, targetDeviceId: first, pairingId: ownerPair, grantId: ownerPair };
  expect(calls[2]?.[1]).toMatchObject({
    ...target,
    path: '/api/v1/session-drafts',
    body: { sessionId }
  });
  expect(calls[3]?.[1]).toMatchObject({
    ...target,
    path: '/api/v1/session-inputs',
    body: {
      text: '远端的第一条消息',
      sessionId,
      kind: 'advance',
      submissionToken: token
    }
  });
});
it('finishes an in-flight send on the original device after switching without taking over the new device', async () => {
  setup();
  let complete!: (result: unknown) => void;
  command
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        })
    )
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce(accepted);
  enter('只发往第一台电脑');
  send();
  fireEvent.click(screen.getByRole('link', { name: '另一台电脑' }));
  const next = screen.getByPlaceholderText('发送到 便携电脑…') as HTMLTextAreaElement;
  expect(next.value).toBe('');
  await act(async () => complete({ sessionId }));
  expect(command).toHaveBeenCalledTimes(3);
  expect(command.mock.calls[2]?.[1]).toMatchObject({ targetDeviceId: first, pairingId: ownerPair });
  expect(screen.queryByLabelText('目标')).toBeNull();
  fireEvent.click(screen.getByRole('link', { name: '第一台电脑' }));
  expect(screen.getByRole('link', { name: '打开已发送的会话' }).getAttribute('href')).toBe(
    expectedRoute
  );
});
it('preserves a changed draft when a previously lost submission receipt confirms the original text', async () => {
  setup();
  command
    .mockResolvedValueOnce({ sessionId })
    .mockResolvedValueOnce(draft)
    .mockRejectedValueOnce(new ApiError(503, '断线'))
    .mockRejectedValueOnce(new ApiError(503, '断线'))
    .mockResolvedValueOnce({ status: 200, body: { status: 'accepted', sessionId } });
  enter('已经送达的原文');
  send();
  await screen.findByText('发送失败，请稍后重试。');
  enter('稍后发送的修改');
  send();
  const delivered = await screen.findByRole('link', { name: '打开已发送的会话' });
  expect(delivered.getAttribute('href')).toBe(expectedRoute);
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('稍后发送的修改');
  expect(command).toHaveBeenCalledTimes(5);
  expect(command.mock.calls[4]?.[1].path).toBe('/api/v1/session-submissions/' + token);
});
it('refers model setup to the destination and retries in the same created session', async () => {
  setup();
  command
    .mockResolvedValueOnce({ sessionId })
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce({
      status: 422,
      body: { error: { code: 'model_admission_refused', message: 'no_default_model' } }
    })
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce(accepted);
  enter('模型设置完成后发送');
  send();
  await screen.findByText('请在「工作电脑」的模型设置中配置可用模型，再重试。');
  send();
  await waitFor(() => expect(screen.getByLabelText('目标').textContent).toContain(expectedRoute));
  expect(command.mock.calls.filter(([path]) => path === create)).toHaveLength(1);
});

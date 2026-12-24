import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Link, MemoryRouter, Route, Routes, useLocation, useSearchParams } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import {
  PEER_SESSION_ATTACHMENT_CHUNK_BYTES,
  type PeerSessionDirectoryGroup,
  type PeerSessionComposer
} from '@keeco/contracts';
import { describeMobileDevice, performMobileDeviceAction } from '@keeco/shared/api/mobileDevice';
import { ApiError } from '@keeco/shared/api/errors';
import * as localAttachments from '@keeco/shared/api/agentAttachments';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { MobileDeviceSessions } from './MobileDeviceSessions';
import { RemoteHomeComposer } from './RemoteHomeComposer';

const { command, groups } = vi.hoisted(() => ({
  command: vi.fn(),
  groups: [] as PeerSessionDirectoryGroup[]
}));
vi.mock('@keeco/shared/api', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api')>()),
  apiCommand: command
}));
vi.mock('../session/SessionLayoutContext', () => ({ useSharedSessionLayout: () => undefined }));
vi.mock('@keeco/plugins/connections/client/usePeerSessionDirectory', () => ({
  usePeerSessionDirectory: () => ({ data: { groups }, refreshingDevices: new Set() })
}));
vi.mock('@keeco/shared/hooks/useMobileForm', () => ({ useMobileForm: () => true }));
vi.mock('@keeco/shared/api/mobileDevice', () => ({
  describeMobileDevice: vi.fn(async () => ({ actions: [], shared: false })),
  performMobileDeviceAction: vi.fn()
}));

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
function setup(canCreateSession = true, composer?: PeerSessionComposer) {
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
      ...(composer && { composer }),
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
  vi.restoreAllMocks();
  command.mockReset();
  vi.mocked(describeMobileDevice).mockReset();
  vi.mocked(performMobileDeviceAction).mockReset();
  groups.length = 0;
  sessionStorage.clear();
});

const computer: PeerSessionComposer = {
  models: [{ modelId: 'computer-model', displayName: '电脑模型', providerName: '电脑服务' }],
  attachments: true
};

function renderComposer(options = computer) {
  const client = new QueryClient();
  const identity = 'test-subject-' + ++subject;
  client.setQueryData(queryKeys.auth.me, { kind: 'local-owner', ownerId: identity });
  const view = (composer: PeerSessionComposer, project = true) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Routes>
          <Route
            path="/"
            element={
              <RemoteHomeComposer
                identity={identity}
                deviceId={first}
                pairingId={ownerPair}
                label="工作电脑"
                composer={composer}
                {...(project ? { projectId: second, projectName: '报告' } : {})}
              />
            }
          />
          <Route path="/session/:id" element={<Detail />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const { container, rerender } = render(view(options));
  return {
    client,
    identity,
    change: (composer: PeerSessionComposer, project?: boolean) => rerender(view(composer, project)),
    camera: () => container.querySelector<HTMLInputElement>('input[capture="environment"]')
  };
}

it('focuses a new remote conversation and appends suggestions without sending', () => {
  setup(true, computer);
  fireEvent.click(screen.getByRole('button', { name: '新会话' }));
  const input = screen.getByPlaceholderText('发送到 工作电脑…') as HTMLTextAreaElement;
  expect(document.activeElement).toBe(input);
  expect(screen.getByRole('group', { name: '输入选项' })).toBeTruthy();
  act(() => input.blur());
  expect(screen.queryByRole('group', { name: '输入选项' })).toBeNull();
  fireEvent.change(input, { target: { value: '已有文字' } });
  fireEvent.click(screen.getByRole('button', { name: /整理会议纪要/ }));
  expect(input.value).toBe('已有文字\n整理会议纪要\n提炼结论和负责人的行动项');
  expect(document.activeElement).toBe(input);
  expect(command).not.toHaveBeenCalled();
});

it('offers the computer model before typing, refuses a revoked choice and carries it into the session', async () => {
  const { change, identity } = renderComposer();
  expect(screen.getByRole('button', { name: '打开扩展菜单' })).toBeTruthy();
  const input = screen.getByPlaceholderText('发送到 工作电脑 · 报告…');
  expect(screen.queryByRole('group', { name: '输入选项' })).toBeNull();
  act(() => input.focus());
  fireEvent.click(screen.getByRole('button', { name: '配置模型与执行偏好' }));
  fireEvent.click(await screen.findByRole('menuitemradio', { name: /电脑模型/ }));
  fireEvent.change(input, { target: { value: '检查周报' } });
  act(() => input.blur());
  expect(screen.getByRole('group', { name: '输入选项' })).toBeTruthy();
  change({ models: [{ modelId: 'another-model' }] });
  send();
  expect(command).not.toHaveBeenCalled();
  change(computer);
  command
    .mockResolvedValueOnce({ sessionId })
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce(accepted);
  send();
  await screen.findByLabelText('目标');
  expect(command.mock.calls[2]?.[1].body).toMatchObject({
    modelId: 'computer-model',
    text: '检查周报'
  });
  const scope = 'session:' + [first, ownerPair, sessionId, ownerPair].join(':');
  expect(
    JSON.parse(sessionStorage.getItem('keeco.peer-composer.' + JSON.stringify([identity, scope]))!)
  ).toMatchObject({ modelId: 'computer-model' });
});

it('uploads through the project session and restores the same remote file on retry without crossing drafts', async () => {
  const { camera, change } = renderComposer();
  const attachment = {
    id: sharedPair,
    name: '图.png',
    mediaType: 'image/png',
    sizeBytes: 3,
    status: 'ready'
  };
  command
    .mockResolvedValueOnce({ sessionId })
    .mockResolvedValueOnce({
      status: 200,
      body: { uploadId: second, chunkBytes: PEER_SESSION_ATTACHMENT_CHUNK_BYTES }
    })
    .mockResolvedValueOnce({ status: 200, body: { receivedBytes: 3 } })
    .mockResolvedValueOnce({ status: 200, body: { state: 'completed', attachment } })
    .mockResolvedValueOnce({ status: 200, body: attachment })
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce({ status: 422, body: { error: { code: 'model_not_found' } } })
    .mockResolvedValueOnce(draft)
    .mockResolvedValueOnce(accepted);
  const input = screen.getByPlaceholderText('发送到 工作电脑 · 报告…');
  fireEvent.change(input, { target: { value: '分析附件' } });
  const photo = new File(['png'], '图.png', { type: 'image/png' });
  fireEvent.change(camera()!, { target: { files: [photo] } });
  await screen.findByRole('button', { name: '图.png' });
  expect(command.mock.calls[0]).toMatchObject([
    create,
    { deviceId: first, pairingId: ownerPair, projectId: second },
    {}
  ]);
  expect(command.mock.calls[2]?.[1]).toMatchObject({
    sessionId,
    pairingId: ownerPair,
    grantId: ownerPair,
    targetDeviceId: first,
    path: '/api/v1/sessions/' + sessionId + '/attachments/append',
    body: { data: 'cG5n' }
  });
  change(computer, false);
  expect(screen.queryByText('图.png')).toBeNull();
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  change({ ...computer, attachments: false });
  await screen.findByRole('button', { name: '移除附件 图.png' });
  send();
  expect(command).toHaveBeenCalledTimes(4);
  change(computer);
  await screen.findByRole('button', { name: '图.png' });
  fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
  fireEvent.click(screen.getByRole('option', { name: '方案模式' }));
  send();
  await screen.findByText('没有可用于本次会话的模型，请在输入框选择模型后重新发送。');
  send();
  expect((await screen.findByLabelText('目标')).textContent).toContain(expectedRoute);
  expect(command.mock.calls.filter(([path]) => path === create)).toHaveLength(1);
  const sent = command.mock.calls.at(-1)?.[1].body;
  expect(sent).toMatchObject({
    text: '分析附件',
    attachmentVersionIds: [sharedPair],
    executionOptions: { taskMode: 'plan' }
  });
  expect(sent.modelId).toBeUndefined();
});

it('uses the system picker only while attachments are allowed, with no empty session after cancel', async () => {
  vi.mocked(describeMobileDevice).mockResolvedValue({
    actions: ['file.pick', 'media.pick'],
    shared: false
  });
  vi.mocked(performMobileDeviceAction).mockResolvedValue({ status: 'cancelled' });
  const { camera, change } = renderComposer();
  const open = () => fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
  await act(async () => {});
  for (const [label, method] of [
    ['文件', 'file.pick'],
    ['照片', 'media.pick']
  ]) {
    open();
    await act(async () => fireEvent.click(screen.getByRole('option', { name: label })));
    expect(performMobileDeviceAction).toHaveBeenLastCalledWith(method, {}, expect.any(AbortSignal));
  }
  change({ ...computer, attachments: false });
  open();
  expect(camera()).toBeNull();
  expect(screen.queryByRole('option', { name: '文件' })).toBeNull();
  expect(screen.getByRole('option', { name: '问答模式' })).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
});

it.each(['session', 'draft'])(
  'refuses an empty model directory or a new account after %s creation',
  async (step) => {
    const { client, change } = renderComposer({ models: [] });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '保留输入' } });
    send();
    expect(command).not.toHaveBeenCalled();
    change(computer);
    if (step === 'draft') command.mockResolvedValueOnce({ sessionId });
    command.mockImplementationOnce(async () => {
      client.setQueryData(queryKeys.auth.me, { accountId: 'another-account' });
      return step === 'session' ? { sessionId } : draft;
    });
    await act(async () => send());
    expect(command).toHaveBeenCalledTimes(step === 'session' ? 1 : 2);
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('保留输入');
  }
);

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
it('opens the sent conversation when the original input is confirmed after a timeout', async () => {
  setup();
  command
    .mockResolvedValueOnce({ sessionId })
    .mockResolvedValueOnce(draft)
    .mockRejectedValueOnce(new ApiError(408, '超时'))
    .mockResolvedValueOnce({ status: 200, body: { status: 'accepted', sessionId } });
  enter('已经送达');
  send();
  expect((await screen.findByLabelText('目标')).textContent).toContain(expectedRoute);
  expect(command).toHaveBeenCalledTimes(4);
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

it('keeps the share on the phone unless a person explicitly approves receiving it on this device', async () => {
  vi.mocked(describeMobileDevice).mockResolvedValue({ actions: ['share.receive'], shared: true });
  vi.mocked(performMobileDeviceAction).mockResolvedValue({
    status: 'completed',
    data: { text: '附言' }
  });
  const { change } = renderComposer();
  const open = () => fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
  const receive = async () => {
    open();
    fireEvent.click(await screen.findByRole('option', { name: '接收系统分享' }));
    await screen.findByText(/附件会立即上传到当前远端设备/);
  };
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '原有草稿' } });
  await receive();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(performMobileDeviceAction).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
  await receive();
  vi.mocked(describeMobileDevice).mockResolvedValue({ actions: ['share.receive'], shared: false });
  fireEvent.click(screen.getByRole('button', { name: '确认接收' }));
  await waitFor(() =>
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('原有草稿\n附言')
  );
  expect(performMobileDeviceAction).toHaveBeenCalledExactlyOnceWith(
    'share.receive',
    {},
    expect.any(AbortSignal)
  );
  expect(command).not.toHaveBeenCalled();
  change({ ...computer, attachments: false });
  open();
  expect(screen.queryByRole('option', { name: '接收系统分享' })).toBeNull();
});

it('uploads all confirmed share files to one remote draft without dispatching the message', async () => {
  const local = [ownerPair, sharedPair];
  vi.mocked(describeMobileDevice).mockResolvedValue({ actions: ['share.receive'], shared: true });
  vi.mocked(performMobileDeviceAction).mockResolvedValue({
    status: 'completed',
    attachmentIds: local,
    data: { text: '待核对' }
  });
  const file = (id: string, index: number) => ({
    id,
    name: '附件' + index + '.txt',
    mediaType: 'text/plain',
    sizeBytes: 3,
    status: 'ready' as const,
    contentDigest: 'digest',
    extractedCharacters: 3,
    truncated: false,
    createdAt: '2026-12-10T00:00:00Z'
  });
  vi.spyOn(localAttachments, 'getAgentAttachment').mockImplementation(async (id) =>
    file(id, local.indexOf(id))
  );
  const read = vi
    .spyOn(localAttachments, 'readAgentAttachmentBlob')
    .mockResolvedValue(new Blob(['abc']));
  command.mockResolvedValueOnce({ sessionId });
  for (const [index, id] of [first, second].entries()) {
    command
      .mockResolvedValueOnce({
        status: 200,
        body: { uploadId: id, chunkBytes: PEER_SESSION_ATTACHMENT_CHUNK_BYTES }
      })
      .mockResolvedValueOnce({ status: 200, body: { receivedBytes: 3 } })
      .mockResolvedValueOnce({
        status: 200,
        body: { state: 'completed', attachment: file(id, index) }
      });
  }
  renderComposer();
  fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
  fireEvent.click(await screen.findByRole('option', { name: '接收系统分享' }));
  expect(command).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  vi.mocked(describeMobileDevice).mockResolvedValue({ actions: ['share.receive'], shared: false });
  fireEvent.click(await screen.findByRole('button', { name: '确认接收' }));
  await waitFor(() =>
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('待核对')
  );
  expect(read.mock.calls.map(([id]) => id)).toEqual(local);
  expect(screen.getByRole('button', { name: '附件0.txt' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '附件1.txt' })).toBeTruthy();
  expect(command).toHaveBeenCalledTimes(7);
  expect(command.mock.calls[0]?.[0]).toBe(create);
  for (const [, input] of command.mock.calls.slice(1)) {
    expect(input).toMatchObject({ targetDeviceId: first, pairingId: ownerPair, sessionId });
    expect(input.path).toContain('/attachments/');
  }
});

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { SessionItemView } from '@keeco/contracts';
import { apiCommand, ApiError } from '@keeco/shared/api';
import SessionResourceRequests from './SessionResourceRequests';
import { SessionPluginSetup } from './SessionPluginSetup';
import { catalogRequests } from './catalogRequests';

vi.mock('@keeco/shared/api', async (load) => ({
  ...(await load<typeof import('@keeco/shared/api')>()),
  apiCommand: vi.fn()
}));
vi.mock('./SessionPluginSetup', () => ({
  SessionPluginSetup: vi.fn<typeof SessionPluginSetup>(({ fallback }) => <>{fallback}</>)
}));
const command = vi.mocked(apiCommand);
const input: SessionItemView = {
  itemId: 'input:one',
  sessionId: 's',
  kind: 'user_message',
  revision: 1,
  throughCursor: '1',
  parentItemId: null,
  audience: 'members',
  requestedExecution: { runId: 'run', actorId: 'member' },
  payload: { inputSeq: 1, text: 'private text' }
};
const plugin = {
  kind: 'plugin',
  id: 'office-bundle',
  status: 'unauthorized',
  admissionReason: 'enterprise_grant_required'
};
const skill = { ...plugin, kind: 'skill', id: 'ppt' };
function call(
  result: object,
  parameters: object = { query: 'Office' },
  extra: Record<string, unknown> & { tool?: string } = {}
): SessionItemView {
  const { requestedExecution: _, ...base } = input;
  const callId = 'tool:' + (extra.tool ?? 'plugins.search');
  return {
    ...base,
    itemId: 'native-call:run:' + callId,
    kind: 'call',
    payload: {
      kind: 'tool',
      tool: 'plugins.search',
      callId,
      runId: 'run',
      status: 'succeeded',
      lastEventType: 'call.updated',
      answeringInputSeq: 1,
      detail: JSON.stringify({
        parameters: JSON.stringify(parameters),
        output: JSON.stringify({ isError: false, value: result })
      }),
      ...extra
    }
  };
}

const requests = [
  input,
  call({ items: [plugin] }),
  call({ items: [skill] }, { query: 'PPT' }, { tool: 'skill.search' })
];

const preview = {
  tenantId: 'tenant',
  applicantAccountId: 'account',
  applicantToken: 'proof',
  canManage: false
};
const office = { name: 'KeeCo Office', kind: 'Plugin', resourceId: 'office', binding: null };
const ppt = {
  name: '汇报型 PPT',
  kind: 'Skill',
  resourceId: 'builtin.office.report-pptx',
  binding: 'revision'
};
const endpoint = '/api/v1/sessions/s/enterprise-resource-requests';
const props = {
  tenantId: 'tenant',
  accountId: 'account',
  viewerId: 'member',
  name: '林晓',
  sessionId: 's'
};
function mount(items: SessionItemView[]) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <SessionResourceRequests {...props} items={items} />
    </QueryClientProvider>
  );
}
afterEach(() => {
  cleanup();
  command.mockReset();
  vi.mocked(SessionPluginSetup).mockReset();
});

it('limits prompts to this viewer’s latest verified search and removes superseded denials', () => {
  const lookup = (...items: SessionItemView[]) =>
    catalogRequests([input, ...items], 's', 'member', 'tenant');
  const result = { items: [plugin] };
  const denial = call(result);
  expect(lookup(denial)?.targets).toEqual([{ kind: 'plugin', id: plugin.id }]);
  expect(lookup(call(result, undefined, { tool: 'skill.search' }))).toBeUndefined();
  expect(lookup(call({ items: [{ ...plugin, kind: 'model' }] }))).toBeUndefined();
  const offline = { unavailableSources: ['catalog'], items: [] };
  expect(lookup(denial, call(offline))).toBeUndefined();
  expect(lookup(denial, call(offline, undefined, { tool: 'skill.search' }))?.targets).toEqual([
    { kind: 'plugin', id: plugin.id }
  ]);
  expect(lookup(denial, denial)?.targets).toEqual([{ kind: 'plugin', id: plugin.id }]);
  for (const item of [
    call(result, {}),
    call(result, { query: '插件' }),
    call(result, { query: 'MCP' }),
    call(result, { source: 'market', query: 'Office' }),
    call({ ...result, match: 'partial' }),
    call(result, undefined, { runId: 'other' }),
    call(result, undefined, { externalActivity: {} }),
    call(result, undefined, { status: 'failed' }),
    call(result, undefined, { answeringInputSeq: 2 }),
    { ...denial, parentItemId: 'child' },
    { ...denial, sessionId: 'other' },
    { ...denial, itemId: 'untrusted' },
    call({ items: [{ ...plugin, admissionReason: undefined }] }),
    call({ ...result, unavailableSources: ['catalog'] }),
    call({ unavailableSources: ['catalog'], items: [] })
  ])
    expect(lookup(item)).toBeUndefined();
  expect(
    lookup(denial, { ...input, requestedExecution: { runId: 'run', actorId: 'other' } })
  ).toBeUndefined();
  expect(lookup(denial, call({ items: [{ ...plugin, status: 'ready' }] }))).toBeUndefined();
});

it.each([
  ['not-installed', 'install', 'connectors-github'],
  ['disabled', 'enable', '019a5000-0000-7000-8000-000000000001']
])('uses the host catalog id and live setup state for a %s plugin', (status, setup, id) => {
  const url = '/market/plugins?plugin=%40keeco%2Fplugins%2Fgithub';
  const item = { kind: 'plugin', name: 'GitHub', id, status, setup, url };
  vi.mocked(SessionPluginSetup).mockImplementation(({ catalogId }) => (
    <span>已启用 {catalogId}</span>
  ));
  mount([input, call({ items: [item] }, { query: 'GitHub' })]);
  const state = screen.getByText('已启用 ' + id);
  const toggle = screen.getByRole('button', { name: 'GitHub', expanded: true });
  fireEvent.click(toggle);
  expect(state.closest('[hidden]')).toBeTruthy();
  fireEvent.click(toggle);
  expect(screen.getByText('已启用 ' + id)).toBe(state);
  expect(screen.queryByText(/尚未安装|尚未启用/)).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it('keeps non-plugin setup in the matching directory', () => {
  const items = [
    {
      kind: 'skill',
      id: 'ppt',
      name: 'PPT',
      status: 'not-installed',
      setup: 'install',
      url: '/market/skills'
    }
  ];
  mount([input, call({ items }, { query: 'PPT' }, { tool: 'skill.search' })]);
  expect(screen.getByRole('link', { name: '前往安装' }).getAttribute('href')).toBe(
    '/market/skills'
  );
  expect(SessionPluginSetup).not.toHaveBeenCalled();
});

it('falls back to the matching host page only, without sending an application', () => {
  const row = {
    kind: 'plugin',
    id: 'office',
    name: office.name,
    status: 'not-installed',
    setup: 'install'
  };
  const url = '/market/plugins?plugin=office';
  mount([input, call({ items: [{ ...row, url }] })]);
  expect(screen.getByRole('link', { name: '前往安装' }).getAttribute('href')).toBe(url);
  expect(command).not.toHaveBeenCalled();
  for (const unsafe of [
    'https://example.org',
    '//example.org',
    '/market/skills',
    url + '&redirect=https://example.org'
  ]) {
    expect(
      catalogRequests([input, call({ items: [{ ...row, url: unsafe }] })], 's', 'member', 'tenant')
    ).toBeUndefined();
  }
});

it('preserves manual selections and a draft when toggling the entire header', async () => {
  command.mockResolvedValueOnce({ ...preview, items: [office, ppt] });
  mount(requests);
  const toggle = await screen.findByRole('button', { name: '申请企业授权', expanded: true });
  const selected = screen.getByRole('checkbox', { name: office.name });
  fireEvent.click(selected);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '准备演示' } });
  fireEvent.click(screen.getByText('林晓 · 仅本人可用 · 企业管理员审批'));
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
  fireEvent.click(toggle);
  expect(screen.getByDisplayValue('准备演示')).toBeTruthy();
  expect((screen.getByRole('checkbox', { name: office.name }) as HTMLInputElement).checked).toBe(
    true
  );
  expect((screen.getByRole('checkbox', { name: ppt.name }) as HTMLInputElement).checked).toBe(
    false
  );
  expect(command).toHaveBeenCalledTimes(1);
});

it('submits only checked live resources and an explicit reason, tracks mixed decisions and allows reapplying', async () => {
  const pending = { status: 'pending', reason: '制作汇报材料' };
  command
    .mockResolvedValueOnce({ ...preview, items: [office, ppt] })
    .mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce({
      ...preview,
      items: [
        { ...office, request: { ...pending, id: '1' } },
        { ...ppt, request: { ...pending, id: '2' } }
      ]
    })
    .mockResolvedValueOnce({
      ...preview,
      items: [{ ...ppt, request: { id: '2', status: 'rejected', reviewReason: '请补充项目名' } }],
      approved: [{ ...office, id: '1' }]
    });
  mount(requests);
  const textbox = await screen.findByRole('textbox');
  expect((textbox as HTMLTextAreaElement).value).toBe('');
  expect(command).toHaveBeenCalledTimes(1);
  expect(command.mock.calls[0]?.[0]).toBe(endpoint + '/preview');
  for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
  const submit = screen.getByRole('button', { name: /提交申请/ });
  expect((submit as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(textbox, { target: { value: ' 制作汇报材料 ' } });
  fireEvent.click(submit);
  await screen.findByText('等待管理员审批');
  expect(screen.getByText(pending.reason)).toBeTruthy();
  expect(command.mock.calls[1]).toEqual([
    endpoint,
    {
      applicantToken: 'proof',
      reason: '制作汇报材料',
      targets: [
        { kind: 'plugin', id: 'office-bundle' },
        { kind: 'skill', id: 'ppt' }
      ],
      resources: [
        { kind: 'Plugin', resourceId: 'office', binding: null },
        { kind: 'Skill', resourceId: ppt.resourceId, binding: 'revision' }
      ]
    },
    { inheritTenantScope: false }
  ]);
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '刷新状态' }));
  await screen.findByText('请补充项目名');
  expect(screen.getByText('已拒绝')).toBeTruthy();
  expect(screen.getByText('拒绝原因')).toBeTruthy();
  expect(screen.getByText('已通过')).toBeTruthy();
  expect(screen.queryByText(/继续任务/)).toBeNull();
  expect(command.mock.calls[3]?.[1]).toMatchObject({ pendingIds: ['1', '2'] });
  expect(screen.getAllByRole('checkbox')).toHaveLength(1);
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
});

it('preserves an unfinished purpose when a different resource is approved', async () => {
  command
    .mockResolvedValueOnce({
      ...preview,
      items: [office, { ...ppt, request: { id: 'ppt', reason: '项目周报', status: 'pending' } }]
    })
    .mockResolvedValueOnce({
      ...preview,
      applicantToken: 'new',
      items: [office],
      approved: [{ ...ppt, id: 'ppt' }]
    });
  mount(requests);
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: '整理报表' } });
  fireEvent.click(screen.getByRole('button', { name: '刷新状态' }));
  await screen.findByText('已通过');
  expect(screen.getByDisplayValue('整理报表')).toBeTruthy();
});

it('requires a refresh on a stale binding and drops a different account’s preview', async () => {
  command
    .mockResolvedValueOnce({ ...preview, items: [office] })
    .mockRejectedValueOnce(new ApiError(409, 'conflict'))
    .mockResolvedValueOnce({ ...preview, items: [office], applicantAccountId: 'other' });
  mount([input, call({ items: [plugin] })]);
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: '汇报' } });
  fireEvent.click(screen.getByRole('button', { name: /提交申请/ }));
  await screen.findByRole('alert');
  expect((screen.getByRole('button', { name: /提交申请/ }) as HTMLButtonElement).disabled).toBe(
    true
  );
  fireEvent.click(screen.getByRole('button', { name: '刷新状态' }));
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
});

it('displays only the submitted purpose with a protected admin link and waits for all approvals', async () => {
  command
    .mockResolvedValueOnce({
      ...preview,
      canManage: true,
      items: [
        { ...office, request: { id: 'unique', status: 'pending', reason: '整理季度财务报表' } }
      ],
      approved: [{ ...ppt, id: 'earlier' }]
    })
    .mockResolvedValueOnce({
      ...preview,
      items: [],
      approved: [
        { ...ppt, id: 'earlier' },
        { ...office, id: 'unique' }
      ]
    });
  mount(requests);
  expect((await screen.findByRole('link', { name: '前往审批' })).getAttribute('href')).toBe(
    '/console/resource-grants?tid=tenant&requests=pending&requestId=unique'
  );
  expect(screen.getByText('申请用途')).toBeTruthy();
  expect(screen.getByText('整理季度财务报表')).toBeTruthy();
  expect(screen.queryByText('private text')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByText(/继续任务/)).toBeNull();
  expect(command).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '刷新状态' }));
  await screen.findByRole('button', { name: '授权申请已通过', expanded: true });
  expect(screen.getByText(/继续任务/)).toBeTruthy();
  expect(screen.queryByRole('link')).toBeNull();
  expect(command).toHaveBeenCalledTimes(2);
});

it('only links to the verified administrator queue for this enterprise', () => {
  const reviewUrl = '/console/resource-grants?tid=tenant&requests=pending';
  const review = (url: string) => call({ reviewUrl: url, items: [] }, { reviewRequests: true });
  expect(
    catalogRequests([input, review('https://invalid.test')], 's', 'member', 'tenant')
  ).toBeUndefined();
  mount([input, review(reviewUrl)]);
  expect(screen.getByRole('link').getAttribute('href')).toBe(reviewUrl);
  const toggle = screen.getByRole('button', { name: '审批资源授权申请', expanded: true });
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByRole('link')).toBeNull();
  fireEvent.click(toggle);
  expect(screen.getByRole('link').getAttribute('href')).toBe(reviewUrl);
  expect(command).not.toHaveBeenCalled();
});

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConfigProvider } from '@keeco/components/basic';
import type { AppStorePlan } from '@keeco/contracts';
import {
  pluginResourcesApi,
  type PluginResourceInstallationDetail
} from '@keeco/shared/api/pluginResources';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ResourceInstallationSettings } from './ResourceInstallationSettings';
vi.mock('@keeco/shared/api/pluginResources', () => ({
  pluginResourcesApi: {
    installation: vi.fn(),
    plan: vi.fn(),
    commit: vi.fn(),
    credentialOptions: vi.fn(),
    issueCredentialReference: vi.fn(),
    revokeCredentialReference: vi.fn()
  }
}));
vi.mock('@keeco/plugins/feishu/client/ExternalAuthorization', () => ({
  ExternalAuthorization: ({
    onAuthorized
  }: {
    onAuthorized: (connection: { connectionId: string }) => void;
  }) => (
    <button onClick={() => onAuthorized({ connectionId: 'second-account' })}>完成账号授权</button>
  )
}));
const secretRef = '019f0000-0000-7000-8000-000000000001';
const base = {
  installation: {
    id: 'install-one',
    itemId: 'main',
    controlRevision: 3,
    effectiveRevisionId: 'revision-one',
    versionPolicy: 'fixed',
    desiredState: 'enabled',
    realizationState: 'ready',
    admissionOpen: true
  },
  operation: { phase: 'succeeded' },
  candidate: null,
  effective: {
    revision: { id: 'revision-one' },
    version: { id: 'version-one', label: '1.0' },
    plan: {
      id: 'plan-one',
      itemId: 'main',
      versionId: 'version-one',
      host: 'web',
      versionPolicy: 'fixed',
      graph: [
        {
          itemId: 'main',
          versionId: 'version-one',
          manifest: {
            permissions: ['files.read'],
            capabilities: [{ name: '内容分析' }],
            configuration: [
              { key: 'language', kind: 'string', required: true },
              { key: 'count', kind: 'number', required: true },
              { key: 'enabled', kind: 'boolean', required: true },
              { key: 'credential', kind: 'secret-reference', required: true }
            ]
          },
          settings: { language: 'zh', count: 2, enabled: false, credential: { secretRef } }
        },
        {
          itemId: 'dep',
          versionId: 'dep-version',
          manifest: {
            permissions: ['files.list'],
            capabilities: [{ name: '文件读取' }],
            configuration: []
          },
          settings: { retained: 'value' }
        }
      ]
    }
  }
} as unknown as PluginResourceInstallationDetail;
function mount(value = base) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  });
  const tree = (installation: PluginResourceInstallationDetail, unavailable = false) => (
    <ConfigProvider theme={{ token: { motion: false } }}>
      <QueryClientProvider client={client}>
        <ResourceInstallationSettings
          installation={installation}
          queryScope={['app-store', 'isolated-settings']}
          unavailable={unavailable}
        />
      </QueryClientProvider>
    </ConfigProvider>
  );
  const view = render(tree(value));
  return {
    ...view,
    update: (next: PluginResourceInstallationDetail, unavailable = false) =>
      view.rerender(tree(next, unavailable))
  };
}
beforeEach(() => {
  vi.mocked(pluginResourcesApi.credentialOptions).mockImplementation(
    async (_item, configurationKey, value) => ({
      configurationKey,
      options: [
        { externalAuthorizationId: 'authorization', label: '已有服务授权', available: true }
      ],
      selected: value
        ? {
            secretRef: value,
            externalAuthorizationId: 'authorization',
            label: '已有服务授权',
            available: true
          }
        : null
    })
  );
  vi.mocked(pluginResourcesApi.installation).mockResolvedValue(base);
  vi.mocked(pluginResourcesApi.plan).mockImplementation(
    async (_item, _version, input) =>
      ({
        ...base.effective!.plan,
        id: 'new-plan',
        installationId: 'install-one',
        expectedRevision: 3,
        ...input,
        graph: base.effective!.plan.graph.map((node) => ({
          ...node,
          settings:
            input?.configuration?.find((entry) => entry.itemId === node.itemId)?.values ??
            node.settings
        }))
      }) as AppStorePlan
  );
  vi.mocked(pluginResourcesApi.commit).mockResolvedValue({
    installation: { ...base.installation, realizationState: 'pending', controlRevision: 4 }
  });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
it('previews typed settings and preserves dependency values, host and current policy before submission', async () => {
  mount();
  fireEvent.change(screen.getByLabelText('language'), { target: { value: 'en' } });
  fireEvent.change(screen.getByRole('spinbutton', { name: 'count' }), { target: { value: '5' } });
  fireEvent.click(screen.getByRole('switch', { name: 'enabled' }));
  fireEvent.click(screen.getByRole('button', { name: '检查变更' }));
  await screen.findByRole('button', { name: '确认提交' });
  expect(pluginResourcesApi.commit).not.toHaveBeenCalled();
  expect(pluginResourcesApi.plan).toHaveBeenCalledWith('main', 'version-one', {
    installationId: base.installation.id,
    host: 'web',
    versionPolicy: 'fixed',
    configuration: [
      {
        itemId: 'main',
        values: { language: 'en', count: 5, enabled: true, credential: { secretRef } }
      },
      { itemId: 'dep', values: { retained: 'value' } }
    ]
  });
  fireEvent.click(screen.getByRole('button', { name: '确认提交' }));
  await screen.findByText('已提交，正在应用。');
  expect(screen.queryByText('保存成功')).toBeNull();
});
it('retains the same plan and replay key after an ambiguous commit failure', async () => {
  vi.mocked(pluginResourcesApi.commit).mockRejectedValueOnce(new Error('网络中断'));
  mount();
  fireEvent.change(screen.getByLabelText('language'), { target: { value: 'en' } });
  fireEvent.click(screen.getByRole('button', { name: '检查变更' }));
  fireEvent.click(await screen.findByRole('button', { name: '确认提交' }));
  await screen.findByText('网络中断');
  fireEvent.click(screen.getByRole('button', { name: '重试提交' }));
  await waitFor(() => expect(pluginResourcesApi.commit).toHaveBeenCalledTimes(2));
  expect(vi.mocked(pluginResourcesApi.commit).mock.calls[0]).toEqual(
    vi.mocked(pluginResourcesApi.commit).mock.calls[1]
  );
  expect(pluginResourcesApi.plan).toHaveBeenCalledTimes(1);
});
it('rejects a plan for another installation without losing the edited settings', async () => {
  vi.mocked(pluginResourcesApi.plan).mockResolvedValue({
    ...base.effective!.plan,
    id: 'wrong-plan',
    installationId: 'other',
    expectedRevision: 3
  } as AppStorePlan);
  mount();
  fireEvent.change(screen.getByLabelText('language'), { target: { value: 'en' } });
  fireEvent.click(screen.getByRole('button', { name: '检查变更' }));
  await screen.findByText('安装状态已变化，请刷新后重新检查。');
  expect((screen.getByLabelText('language') as HTMLInputElement).value).toBe('en');
  expect(pluginResourcesApi.commit).not.toHaveBeenCalled();
});
it('does not accept plaintext in a secret reference field', async () => {
  mount();
  await screen.findByText('已有服务授权');
  fireEvent.change(screen.getByLabelText('外部授权'), { target: { value: 'actual-api-secret' } });
  fireEvent.click(screen.getByRole('button', { name: '检查变更' }));
  await waitFor(() => expect(pluginResourcesApi.plan).toHaveBeenCalledTimes(1));
  expect(
    vi.mocked(pluginResourcesApi.plan).mock.calls[0]![2]?.configuration?.[0]?.values.credential
  ).toEqual({ secretRef });
  expect(pluginResourcesApi.issueCredentialReference).not.toHaveBeenCalled();
});
it('does not silently overwrite a draft when the effective revision changes', async () => {
  const view = mount();
  fireEvent.change(screen.getByLabelText('language'), { target: { value: 'en' } });
  view.update({ ...base, installation: { ...base.installation, controlRevision: 4 } });
  expect((screen.getByLabelText('language') as HTMLInputElement).value).toBe('en');
  fireEvent.click(screen.getByRole('button', { name: '检查变更' }));
  await screen.findByText('安装状态已变化，请刷新后重新检查。');
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
});
it('previews an explicitly chosen version policy and allows editing before any commit', async () => {
  mount();
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '版本策略' }));
  fireEvent.click(
    await screen.findByText('跟随最新生效版本', { selector: '.ant-select-item-option-content' })
  );
  fireEvent.click(screen.getByRole('button', { name: '检查变更' }));
  await screen.findByRole('button', { name: '确认提交' });
  expect(vi.mocked(pluginResourcesApi.plan).mock.calls[0]![2]?.versionPolicy).toBe(
    'follow-installed'
  );
  fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
  expect(screen.getByRole('button', { name: '检查变更' })).toBeTruthy();
  expect(pluginResourcesApi.commit).not.toHaveBeenCalled();
});
it('does not report a failed realization as currently applying', async () => {
  vi.mocked(pluginResourcesApi.commit).mockResolvedValue({
    installation: { ...base.installation, realizationState: 'failed', controlRevision: 4 }
  });
  mount();
  fireEvent.change(screen.getByLabelText('language'), { target: { value: 'en' } });
  fireEvent.click(screen.getByRole('button', { name: '检查变更' }));
  fireEvent.click(await screen.findByRole('button', { name: '确认提交' }));
  await screen.findByText('已提交，应用失败。请查看安装状态。');
  expect(screen.queryByText('已提交，正在应用。')).toBeNull();
});

it('does not roll back the effective plan when preparation finishes without advancing controlRevision', async () => {
  const pending = {
    ...base,
    installation: { ...base.installation, realizationState: 'pending' as const },
    operation: { ...base.operation, phase: 'preparing' as const }
  };
  const view = mount(pending);
  const ready = {
    ...base,
    installation: { ...base.installation, effectiveRevisionId: 'revision-two' },
    effective: {
      ...base.effective!,
      revision: { ...base.effective!.revision, id: 'revision-two' },
      plan: { ...base.effective!.plan, id: 'plan-two' }
    }
  };
  vi.mocked(pluginResourcesApi.installation).mockResolvedValue(ready);
  view.update(ready);
  fireEvent.click(screen.getByRole('button', { name: '检查变更' }));
  await waitFor(() =>
    expect(screen.getByRole('alert').textContent).toBe('安装状态已变化，请刷新后重新检查。')
  );
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
});

it.each(['revision', 'plan'] as const)(
  'rechecks the effective %s before preparing a settings update',
  async (changed) => {
    mount();
    fireEvent.change(screen.getByLabelText('language'), { target: { value: 'en' } });
    vi.mocked(pluginResourcesApi.installation).mockResolvedValue({
      ...base,
      installation: {
        ...base.installation,
        effectiveRevisionId:
          changed === 'revision' ? 'revision-two' : base.installation.effectiveRevisionId
      },
      effective: {
        ...base.effective!,
        plan: {
          ...base.effective!.plan,
          id: changed === 'plan' ? 'plan-two' : base.effective!.plan.id
        }
      }
    });
    fireEvent.click(screen.getByRole('button', { name: '检查变更' }));
    await screen.findByRole('alert');
    expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
    expect((screen.getByLabelText('language') as HTMLInputElement).value).toBe('en');
  }
);

it.each(['empty', 'failure'] as const)(
  'keeps the draft when reloading returns %s',
  async (result) => {
    const view = mount();
    fireEvent.change(screen.getByLabelText('language'), { target: { value: 'en' } });
    view.update({ ...base, installation: { ...base.installation, controlRevision: 4 } });
    if (result === 'empty')
      vi.mocked(pluginResourcesApi.installation).mockResolvedValue({ ...base, effective: null });
    else vi.mocked(pluginResourcesApi.installation).mockRejectedValue(new Error('配置读取失败'));
    fireEvent.click(screen.getByRole('button', { name: '放弃修改并重新载入' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe(
        result === 'empty' ? '尚无生效配置，请稍后重新载入。' : '配置读取失败'
      )
    );
    expect((screen.getByLabelText('language') as HTMLInputElement).value).toBe('en');
    expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
  }
);

it('preserves a draft while installation reads fail and blocks a new plan', async () => {
  const view = mount();
  fireEvent.change(screen.getByLabelText('language'), { target: { value: 'en' } });
  view.update(base, true);
  expect((screen.getByLabelText('language') as HTMLInputElement).value).toBe('en');
  const check = screen.getByRole('button', { name: '检查变更' }) as HTMLButtonElement;
  expect(check.disabled).toBe(true);
  fireEvent.click(check);
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
});

it('allows replaying an uncertain commit even when installation reads later fail', async () => {
  vi.mocked(pluginResourcesApi.commit).mockRejectedValueOnce(new Error('网络中断'));
  const view = mount();
  fireEvent.change(screen.getByLabelText('language'), { target: { value: 'en' } });
  fireEvent.click(screen.getByRole('button', { name: '检查变更' }));
  fireEvent.click(await screen.findByRole('button', { name: '确认提交' }));
  await screen.findByText('网络中断');
  view.update(base, true);
  fireEvent.click(screen.getByRole('button', { name: '重试提交' }));
  await waitFor(() => expect(pluginResourcesApi.commit).toHaveBeenCalledTimes(2));
  expect(vi.mocked(pluginResourcesApi.commit).mock.calls[1]).toEqual(
    vi.mocked(pluginResourcesApi.commit).mock.calls[0]
  );
});

it('blocks the first commit when installation reads fail after previewing', async () => {
  const view = mount();
  fireEvent.change(screen.getByLabelText('language'), { target: { value: 'en' } });
  fireEvent.click(screen.getByRole('button', { name: '检查变更' }));
  await screen.findByRole('button', { name: '确认提交' });
  view.update(base, true);
  const confirm = screen.getByRole('button', { name: '确认提交' }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  fireEvent.click(confirm);
  expect(pluginResourcesApi.commit).not.toHaveBeenCalled();
});

it('blocks checking an installation while its credential revocation is unresolved', async () => {
  let resolve!: (value: { revoked: true }) => void;
  vi.mocked(pluginResourcesApi.revokeCredentialReference).mockImplementation(
    () =>
      new Promise((r) => {
        resolve = r;
      })
  );
  mount();
  fireEvent.click(await screen.findByRole('button', { name: '撤销凭据引用' }));
  fireEvent.click(await screen.findByRole('button', { name: '确认撤销' }));
  await waitFor(() =>
    expect(pluginResourcesApi.revokeCredentialReference).toHaveBeenCalledTimes(1)
  );
  expect((screen.getByRole('button', { name: '检查变更' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
  await act(async () => resolve({ revoked: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: '检查变更' }));
  await screen.findByText('外部授权：必填项。');
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
});

it('clears the plugin-declared dependent calendar selection when its account changes', async () => {
  const current = structuredClone(base);
  current.actions = { openAvailable: false, feishuCalendarsAvailable: true };
  const node = current.effective!.plan.graph[0]!;
  node.manifest.configuration!.push({ key: 'calendarIds', kind: 'string-list', required: false });
  node.settings.calendarIds = ['previous-calendar'];
  const replacement = '019f0000-0000-7000-8000-000000000002';
  vi.mocked(pluginResourcesApi.credentialOptions).mockImplementation(
    async (_item, configurationKey, value) => ({
      configurationKey,
      options: [{ externalAuthorizationId: 'second-account', label: '新账号', available: true }],
      selected: value
        ? {
            secretRef: value,
            externalAuthorizationId: value === replacement ? 'second-account' : 'previous-account',
            label: '当前账号',
            available: true
          }
        : null
    })
  );
  vi.mocked(pluginResourcesApi.issueCredentialReference).mockResolvedValue({
    secretRef: replacement
  });
  mount(current);
  expect(await screen.findByText('已选择 1 个日历')).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: '更换飞书账号' }));
  fireEvent.click(await screen.findByRole('button', { name: '完成账号授权' }));
  expect(await screen.findByText('尚未选择日历')).toBeTruthy();
  expect((screen.getByRole('button', { name: '选择日历' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
});

it('restores calendar selections as editable lines and retries a failed plan without losing them', async () => {
  const current = structuredClone(base);
  const node = current.effective!.plan.graph[0]!;
  node.manifest.configuration!.push({ key: 'calendarIds', kind: 'string-list', required: false });
  node.settings.calendarIds = ['calendar-one', 'calendar-two'];
  vi.mocked(pluginResourcesApi.installation).mockResolvedValue(current);
  vi.mocked(pluginResourcesApi.plan).mockRejectedValueOnce(new Error('暂时无法检查'));
  mount(current);
  const field = screen.getByRole('textbox', { name: '日历 ID' }) as HTMLTextAreaElement;
  expect(field.value).toBe('calendar-one\ncalendar-two');
  fireEvent.change(field, { target: { value: 'calendar-two\ncalendar-three' } });
  fireEvent.click(screen.getByRole('button', { name: '检查变更' }));
  await screen.findByText('暂时无法检查');
  expect(field.value).toBe('calendar-two\ncalendar-three');
  fireEvent.click(screen.getByRole('button', { name: '检查变更' }));
  await screen.findByRole('button', { name: '确认提交' });
  const configuration = vi.mocked(pluginResourcesApi.plan).mock.calls.at(-1)![2]?.configuration;
  expect(configuration?.find((row) => row.itemId === 'main')?.values.calendarIds).toEqual([
    'calendar-two',
    'calendar-three'
  ]);
});

it('rejects duplicate calendar selections before submitting a new plan', async () => {
  const current = structuredClone(base);
  current.effective!.plan.graph[0]!.manifest.configuration!.push({
    key: 'calendarIds',
    kind: 'string-list',
    required: false
  });
  vi.mocked(pluginResourcesApi.installation).mockResolvedValue(current);
  mount(current);
  fireEvent.change(screen.getByRole('textbox', { name: '日历 ID' }), {
    target: { value: 'same\nsame' }
  });
  fireEvent.click(screen.getByRole('button', { name: '检查变更' }));
  await screen.findByText('日历 ID：请每行填写一个不同的值。');
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
});

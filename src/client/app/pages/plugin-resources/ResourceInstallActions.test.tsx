import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AppStoreInstallation, AppStoreManifest, AppStorePlan } from '@keeco/contracts';
import {
  pluginResourcesApi,
  type PluginResourceDetail,
  type PluginResourceInstallationDetail
} from '@keeco/shared/api/pluginResources';
import { ConfigProvider } from 'antd';
import { ResourceInstallActions } from './ResourceInstallActions';
import { resourceInstallationView } from './resourceInstallationView';
import { ApiError } from '@keeco/shared/api/errors';

vi.mock('@keeco/shared/api/pluginResources', () => ({
  pluginResourcesApi: {
    configurationGraph: vi.fn(),
    plan: vi.fn(),
    credentialOptions: vi.fn(),
    issueCredentialReference: vi.fn(),
    revokeCredentialReference: vi.fn(),
    commit: vi.fn(),
    control: vi.fn(),
    uninstallImpact: vi.fn(),
    detail: vi.fn(),
    installation: vi.fn()
  }
}));
type LegacyDetail = PluginResourceDetail & {
  version: PluginResourceDetail['version'] & {
    manifest: Extract<AppStoreManifest, { schemaVersion: 1 }>;
  };
};
const detail = {
  installAvailable: true,
  installationHosts: ['desktop'],
  item: { id: 'item', name: '技能', kind: 'skill' },
  version: {
    id: 'new-version',
    manifest: {
      schemaVersion: 1,
      hosts: ['desktop'],
      capabilities: [],
      permissions: [],
      configuration: [
        { key: 'language', kind: 'string', required: true },
        { key: 'secret', kind: 'secret-reference', required: true }
      ]
    }
  }
} as unknown as LegacyDetail;
const installation = {
  id: 'installation',
  itemId: 'item',
  controlRevision: 3,
  realizationState: 'ready',
  desiredState: 'enabled',
  versionPolicy: 'follow-installed',
  admissionOpen: true
} as AppStoreInstallation;
const installedDetail = {
  installation,
  operation: { phase: 'succeeded' },
  effective: {
    version: { id: 'old-version', label: '1' },
    plan: {
      host: 'desktop',
      graph: [
        {
          itemId: 'item',
          versionId: 'old-version',
          manifest: { ...detail.version.manifest, permissions: [], capabilities: [] },
          settings: { language: 'zh', secret: { secretRef: 'existing-secret-reference' } }
        }
      ]
    }
  }
} as unknown as PluginResourceInstallationDetail;
const simpleDetail = {
  ...detail,
  version: { ...detail.version, manifest: { ...detail.version.manifest, configuration: [] } }
};
function mount(
  records: AppStoreInstallation[] = [],
  entry: PluginResourceDetail = records.length ? detail : simpleDetail
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onInstalled = vi.fn();
  const tree = (
    entry: PluginResourceDetail,
    records: AppStoreInstallation[],
    unavailable = false,
    queryScope = ['app-store', 'isolated']
  ) => (
    <ConfigProvider theme={{ token: { motion: false } }}>
      <QueryClientProvider client={client}>
        <ResourceInstallActions
          detail={entry}
          installations={records}
          queryScope={queryScope}
          unavailable={unavailable}
          onInstalled={onInstalled}
        />
      </QueryClientProvider>
    </ConfigProvider>
  );
  const result = render(tree(entry, records));
  return {
    ...result,
    client,
    onInstalled,
    update: (
      nextEntry: PluginResourceDetail,
      nextRecords = records,
      unavailable = false,
      queryScope = ['app-store', 'isolated']
    ) => result.rerender(tree(nextEntry, nextRecords, unavailable, queryScope))
  };
}
beforeEach(() => {
  vi.mocked(pluginResourcesApi.credentialOptions).mockImplementation(
    async (_item, configurationKey, secretRef) => ({
      configurationKey,
      options: [
        { externalAuthorizationId: 'authorization', label: '已有服务授权', available: true }
      ],
      selected: secretRef
        ? {
            secretRef,
            externalAuthorizationId: 'authorization',
            label: '已有服务授权',
            available: true
          }
        : null
    })
  );
  vi.mocked(pluginResourcesApi.issueCredentialReference).mockResolvedValue({
    secretRef: firstSecretRef
  });
  vi.mocked(pluginResourcesApi.installation).mockResolvedValue(installedDetail);
  vi.mocked(pluginResourcesApi.detail).mockResolvedValue(detail);
  vi.mocked(pluginResourcesApi.plan).mockResolvedValue({
    id: 'plan',
    installationId: null,
    expectedRevision: 0
  } as AppStorePlan);
  vi.mocked(pluginResourcesApi.commit).mockResolvedValue({
    installation: { ...installation, realizationState: 'pending' }
  });
  vi.mocked(pluginResourcesApi.control).mockResolvedValue({});
  vi.mocked(pluginResourcesApi.uninstallImpact).mockResolvedValue({
    installationId: installation.id,
    controlRevision: installation.controlRevision,
    available: true,
    effects: {
      newUses: 'denied',
      runningUses: 'next-use-revalidated',
      sourceContent: 'retained',
      otherInstallations: 'retained'
    },
    activeRunIds: [],
    moreActiveRuns: false
  });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
it('selects a credential editor only for the matching resource brand', () => {
  const field = { key: 'credential', kind: 'secret-reference' as const, required: true };
  expect(
    resourceInstallationView({ resource: detail }).field?.(field)?.authorizationProvider
  ).toBeUndefined();
  const branded = resourceInstallationView({ resource: { ...detail, brandKey: 'feishu' } });
  expect(branded.field?.(field)?.authorizationProvider).toBe('feishu');
});

it('installs through plan and commit and reuses the commit key after ambiguous network failure', async () => {
  vi.mocked(pluginResourcesApi.commit).mockRejectedValueOnce(new Error('网络中断'));
  mount();
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  await screen.findByText('网络中断');
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '安装' }) as HTMLButtonElement).disabled).toBe(false)
  );
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  await waitFor(() => expect(pluginResourcesApi.commit).toHaveBeenCalledTimes(2));
  expect(pluginResourcesApi.plan).toHaveBeenCalledTimes(1);
  expect(vi.mocked(pluginResourcesApi.commit).mock.calls[0]).toEqual(
    vi.mocked(pluginResourcesApi.commit).mock.calls[1]
  );
});
it.each(['mobile', 'web'] as const)(
  'uses the projected %s host for a first installation',
  async (host) => {
    mount([], { ...simpleDetail, installationHosts: [host] });
    fireEvent.click(screen.getByRole('button', { name: '安装' }));
    await waitFor(() => expect(pluginResourcesApi.commit).toHaveBeenCalledTimes(1));
    expect(pluginResourcesApi.plan).toHaveBeenCalledWith('item', 'new-version', {
      host,
      versionPolicy: 'fixed',
      configuration: []
    });
  }
);
it('defers optional resource selection until use while submitting first installation without invented resource IDs', async () => {
  const entry: LegacyDetail = structuredClone(simpleDetail);
  entry.version.manifest.configuration = [
    { key: 'calendarIds', kind: 'string-list', required: false, configureAt: 'usage' }
  ];
  vi.mocked(pluginResourcesApi.plan).mockResolvedValue({ ...configuredPlan(), graph: [] });
  mount([], entry);
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  await waitFor(() => expect(pluginResourcesApi.plan).toHaveBeenCalled());
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(vi.mocked(pluginResourcesApi.plan).mock.calls[0]![2]?.configuration).toEqual([]);
});
it.each([undefined, []])('refuses a new plan without a supported host projection: %j', (hosts) => {
  mount([], { ...simpleDetail, installationHosts: hosts });
  const install = screen.getByRole('button', { name: '安装' }) as HTMLButtonElement;
  expect(install.disabled).toBe(true);
  expect(screen.getByRole('status').textContent).toBe(
    hosts ? '当前宿主暂不支持安装' : '安装平台信息不可用'
  );
  fireEvent.click(install);
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
});
it('requires an explicit platform choice when several hosts are projected and retains the choice after cancelling', async () => {
  vi.mocked(pluginResourcesApi.plan).mockResolvedValue({ ...configuredPlan(), graph: [] });
  mount([], { ...simpleDetail, installationHosts: ['desktop', 'mobile'] });
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  const dialog = await screen.findByRole('dialog');
  expect(
    (within(dialog).getByRole('button', { name: '检查安装' }) as HTMLButtonElement).disabled
  ).toBe(true);
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
  fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: '安装平台' }));
  fireEvent.click(await screen.findByText('手机与平板'));
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  fireEvent.click(screen.getByRole('button', { name: '检查安装' }));
  await screen.findByRole('button', { name: '确认安装' });
  expect(pluginResourcesApi.plan).toHaveBeenCalledWith('item', 'new-version', {
    host: 'mobile',
    versionPolicy: 'fixed',
    configuration: []
  });
  expect(pluginResourcesApi.commit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '确认安装' }));
  await waitFor(() => expect(pluginResourcesApi.commit).toHaveBeenCalledTimes(1));
});
it('fences a configuration draft and a checked plan when the supported host projection changes', async () => {
  vi.mocked(pluginResourcesApi.plan).mockResolvedValue(configuredPlan());
  const view = mount([], { ...detail, installationHosts: ['web'] });
  await fillInstallation();
  view.update({ ...detail, installationHosts: ['mobile'] });
  expect((screen.getByRole('button', { name: '检查安装' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect((screen.getByLabelText('language') as HTMLInputElement).value).toBe('zh');
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
  view.update({ ...detail, installationHosts: ['web'] });
  fireEvent.click(screen.getByRole('button', { name: '检查安装' }));
  await screen.findByRole('button', { name: '确认安装' });
  view.update({ ...detail, installationHosts: ['mobile'] });
  expect((screen.getByRole('button', { name: '确认安装' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect(pluginResourcesApi.commit).not.toHaveBeenCalled();
});
it('replays an ambiguous first commit with its original plan when supported hosts become unavailable', async () => {
  vi.mocked(pluginResourcesApi.commit).mockRejectedValueOnce(new Error('网络中断'));
  const view = mount([], { ...simpleDetail, installationHosts: ['web'] });
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  await screen.findByText('网络中断');
  view.update({ ...simpleDetail, installationHosts: [] });
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  await waitFor(() => expect(pluginResourcesApi.commit).toHaveBeenCalledTimes(2));
  expect(pluginResourcesApi.plan).toHaveBeenCalledTimes(1);
  expect(vi.mocked(pluginResourcesApi.commit).mock.calls[0]).toEqual(
    vi.mocked(pluginResourcesApi.commit).mock.calls[1]
  );
});
it('updates the same installation preserving host, version policy and settings', async () => {
  vi.mocked(pluginResourcesApi.plan).mockResolvedValue({
    id: 'plan',
    installationId: installation.id,
    expectedRevision: 3
  } as AppStorePlan);
  mount([installation], { ...detail, installationHosts: [] });
  fireEvent.click(await screen.findByRole('button', { name: '更新' }));
  await waitFor(() => expect(pluginResourcesApi.commit).toHaveBeenCalledTimes(1));
  expect(pluginResourcesApi.plan).toHaveBeenCalledWith('item', 'new-version', {
    host: 'desktop',
    versionPolicy: 'follow-installed',
    configuration: [{ itemId: 'item', values: installedDetail.effective!.plan.graph[0]!.settings }]
  });
});
it('does not commit a plan for a different control revision', async () => {
  vi.mocked(pluginResourcesApi.plan).mockResolvedValue({
    id: 'plan',
    installationId: installation.id,
    expectedRevision: 4
  } as AppStorePlan);
  mount([installation]);
  fireEvent.click(await screen.findByRole('button', { name: '更新' }));
  await screen.findByText('安装状态已变化，请刷新后重试。');
  expect(pluginResourcesApi.commit).not.toHaveBeenCalled();
});
it('updates after removing a dependency and a setting without sending obsolete configuration', async () => {
  vi.mocked(pluginResourcesApi.plan).mockResolvedValue({
    id: 'plan',
    installationId: installation.id,
    expectedRevision: 3
  } as AppStorePlan);
  vi.mocked(pluginResourcesApi.installation).mockResolvedValue({
    ...installedDetail,
    effective: {
      ...installedDetail.effective!,
      plan: {
        ...installedDetail.effective!.plan,
        graph: [
          ...installedDetail.effective!.plan.graph,
          { itemId: 'removed-dependency', settings: { stale: 'old' } } as never
        ]
      }
    }
  });
  mount([installation], {
    ...detail,
    version: {
      ...detail.version,
      manifest: {
        ...detail.version.manifest,
        configuration: [{ key: 'secret', kind: 'secret-reference', required: true }]
      }
    }
  });
  fireEvent.click(await screen.findByRole('button', { name: '更新' }));
  await waitFor(() => expect(pluginResourcesApi.commit).toHaveBeenCalledTimes(1));
  expect(pluginResourcesApi.plan).toHaveBeenCalledWith('item', 'new-version', {
    host: 'desktop',
    versionPolicy: 'follow-installed',
    configuration: [
      { itemId: 'item', values: { secret: { secretRef: 'existing-secret-reference' } } }
    ]
  });
});
it('keeps the old installation and offers retry when new dependency declarations cannot be read', async () => {
  vi.mocked(pluginResourcesApi.configurationGraph).mockRejectedValue(new Error('依赖读取失败'));
  mount([installation], {
    ...detail,
    version: {
      ...detail.version,
      manifest: {
        ...detail.version.manifest,
        dependencies: [{ itemId: 'new-dependency', versionId: 'new-version' }]
      }
    }
  });
  fireEvent.click(await screen.findByRole('button', { name: '更新' }));
  await screen.findByText('依赖读取失败');
  expect(screen.getByRole('button', { name: '重新读取配置' })).toBeTruthy();
  expect((screen.getByRole('button', { name: '检查更新' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
  expect(pluginResourcesApi.commit).not.toHaveBeenCalled();
});
it('confirms uninstall separately, allows cancellation, and submits the real revision', async () => {
  mount([installation]);
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '卸载' }) as HTMLButtonElement).disabled).toBe(false)
  );
  fireEvent.click(screen.getByRole('button', { name: '卸载' }));
  await screen.findByRole('dialog');
  expect(pluginResourcesApi.control).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: '卸载' }));
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '确认卸载' }) as HTMLButtonElement).disabled).toBe(
      false
    )
  );
  fireEvent.click(screen.getByRole('button', { name: '确认卸载' }));
  await waitFor(() =>
    expect(pluginResourcesApi.control).toHaveBeenCalledWith('installation', {
      action: 'uninstall',
      expectedRevision: 3,
      idempotencyKey: expect.any(String)
    })
  );
});
it('reinstalls an uninstalled record using its retained identity and revision', async () => {
  const removed = {
    ...installation,
    desiredState: 'uninstalled' as const,
    realizationState: 'uninstalled' as const
  };
  vi.mocked(pluginResourcesApi.installation).mockResolvedValue({
    ...installedDetail,
    installation: removed,
    effective: null
  });
  vi.mocked(pluginResourcesApi.plan).mockResolvedValue({
    id: 'plan',
    installationId: installation.id,
    expectedRevision: 3
  } as AppStorePlan);
  mount([removed], simpleDetail);
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '安装' }) as HTMLButtonElement).disabled).toBe(false)
  );
  fireEvent.click(await screen.findByRole('button', { name: '安装' }));
  await waitFor(() => expect(pluginResourcesApi.commit).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('button', { name: '卸载' })).toBeNull();
});
it('does not enable installation when unsupported or advertise an update without a known effective version', async () => {
  const view = mount([], { ...detail, installAvailable: false });
  expect((screen.getByRole('button', { name: '安装' }) as HTMLButtonElement).disabled).toBe(true);
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
  view.unmount();
  vi.mocked(pluginResourcesApi.installation).mockRejectedValue(new Error('版本读取失败'));
  mount([installation]);
  await screen.findByText('版本读取失败');
  expect(screen.queryByRole('button', { name: '更新' })).toBeNull();
});

it('requires selection when active and retained uninstalled instances coexist', async () => {
  mount([
    installation,
    {
      ...installation,
      id: 'historical',
      realizationState: 'uninstalled',
      desiredState: 'uninstalled'
    }
  ]);
  expect((screen.getByRole('button', { name: '安装' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText('请选择安装记录')).toBeTruthy();
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
});

it('previews real permissions and dependencies before committing an installation', async () => {
  vi.mocked(pluginResourcesApi.plan).mockResolvedValue({
    id: 'plan',
    installationId: null,
    expectedRevision: 0,
    graph: [
      {
        itemId: 'item',
        versionId: 'new-version',
        manifest: { capabilities: [{ name: '技能' }], permissions: ['files.read'] },
        settings: {}
      },
      {
        itemId: 'dependency',
        versionId: 'dependency-version',
        manifest: { capabilities: [{ name: '文件' }], permissions: ['files.list'] },
        settings: {}
      }
    ]
  } as unknown as AppStorePlan);
  mount();
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  await screen.findByRole('dialog');
  expect(screen.getByText('files.read')).toBeTruthy();
  expect(screen.getByText('files.list')).toBeTruthy();
  expect(pluginResourcesApi.commit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '确认安装' }));
  await waitFor(() => expect(pluginResourcesApi.commit).toHaveBeenCalledTimes(1));
});

const firstSecretRef = '019f0000-0000-7000-8000-000000000001';
function configuredPlan(
  values = { language: 'zh', secret: { secretRef: firstSecretRef } }
): AppStorePlan {
  return {
    id: 'configured-plan',
    itemId: 'item',
    versionId: 'new-version',
    installationId: null,
    expectedRevision: 0,
    graph: [
      {
        itemId: 'item',
        versionId: 'new-version',
        manifest: {
          ...detail.version.manifest,
          permissions: ['files.read'],
          capabilities: [{ name: '技能' }]
        },
        settings: values
      }
    ]
  } as unknown as AppStorePlan;
}
async function fillInstallation() {
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  await screen.findByRole('dialog');
  fireEvent.change(await screen.findByLabelText('language'), { target: { value: 'zh' } });
  const select = await screen.findByRole('combobox', { name: 'secret' });
  await waitFor(() => expect((select as HTMLInputElement).disabled).toBe(false));
  fireEvent.mouseDown(select);
  fireEvent.click(await screen.findByText('已有服务授权'));
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '检查安装' }) as HTMLButtonElement).disabled).toBe(
      false
    )
  );
  await waitFor(() => expect(pluginResourcesApi.issueCredentialReference).toHaveBeenCalled());
}
it('collects declared required settings before planning and confirms the returned plan before installing', async () => {
  vi.mocked(pluginResourcesApi.plan).mockResolvedValue(configuredPlan());
  mount([], detail);
  await fillInstallation();
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '检查安装' }));
  await screen.findByRole('button', { name: '确认安装' });
  expect(pluginResourcesApi.plan).toHaveBeenCalledWith('item', 'new-version', {
    host: 'desktop',
    versionPolicy: 'fixed',
    configuration: [
      { itemId: 'item', values: { language: 'zh', secret: { secretRef: firstSecretRef } } }
    ]
  });
  expect(pluginResourcesApi.commit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '确认安装' }));
  await waitFor(() => expect(pluginResourcesApi.commit).toHaveBeenCalledTimes(1));
});
it('keeps a cancelled install draft and validates required and secret-reference fields locally', async () => {
  mount([], detail);
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  await screen.findByRole('dialog');
  fireEvent.click(screen.getByRole('button', { name: '检查安装' }));
  await screen.findByText('language：必填项。');
  fireEvent.change(screen.getByLabelText('language'), { target: { value: 'zh' } });
  fireEvent.change(screen.getByLabelText('secret'), { target: { value: 'plaintext-secret' } });
  fireEvent.click(screen.getByRole('button', { name: '检查安装' }));
  await screen.findByText('secret：必填项。');
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  expect(((await screen.findByLabelText('language')) as HTMLInputElement).value).toBe('zh');
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
});
it('rejects a changed catalog version while preserving the original draft', async () => {
  const view = mount([], detail);
  await fillInstallation();
  view.update({ ...detail, version: { ...detail.version, id: 'newer-version' } });
  expect((screen.getByLabelText('language') as HTMLInputElement).value).toBe('zh');
  const check = screen.getByRole('button', { name: '检查安装' }) as HTMLButtonElement;
  expect(check.disabled).toBe(true);
  expect(screen.getByText('版本或安装状态已变化，请重新读取配置。')).toBeTruthy();
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
});
it('preserves an uncertain configured commit and retries the same payload and key after a background read fails', async () => {
  vi.mocked(pluginResourcesApi.plan).mockResolvedValue(configuredPlan());
  vi.mocked(pluginResourcesApi.commit).mockRejectedValueOnce(new Error('网络中断'));
  const view = mount([], detail);
  await fillInstallation();
  fireEvent.click(screen.getByRole('button', { name: '检查安装' }));
  fireEvent.click(await screen.findByRole('button', { name: '确认安装' }));
  await waitFor(() =>
    expect(within(screen.getByRole('dialog')).getByRole('alert').textContent).toBe('网络中断')
  );
  view.update(detail, [], true);
  fireEvent.click(screen.getByRole('button', { name: '重试提交' }));
  await waitFor(() => expect(pluginResourcesApi.commit).toHaveBeenCalledTimes(2));
  expect(vi.mocked(pluginResourcesApi.commit).mock.calls[1]).toEqual(
    vi.mocked(pluginResourcesApi.commit).mock.calls[0]
  );
  expect(pluginResourcesApi.plan).toHaveBeenCalledTimes(1);
});

it('collects zero and false without silently supplying optional values', async () => {
  const entry = {
    ...detail,
    version: {
      ...detail.version,
      manifest: {
        ...detail.version.manifest,
        configuration: [
          ...(detail.version.manifest.configuration ?? []),
          { key: 'limit', kind: 'number' as const, required: true },
          { key: 'send', kind: 'boolean' as const, required: true },
          { key: 'optional', kind: 'string' as const, required: false }
        ]
      }
    }
  };
  vi.mocked(pluginResourcesApi.plan).mockResolvedValue(configuredPlan());
  mount([], entry);
  await fillInstallation();
  fireEvent.change(screen.getByRole('spinbutton', { name: 'limit' }), { target: { value: '0' } });
  fireEvent.mouseDown(screen.getByRole('combobox', { name: 'send' }));
  fireEvent.click(await screen.findByText('关闭', { selector: '.ant-select-item-option-content' }));
  fireEvent.click(screen.getByRole('button', { name: '检查安装' }));
  await screen.findByRole('button', { name: '确认安装' });
  expect(vi.mocked(pluginResourcesApi.plan).mock.calls[0]![2]?.configuration).toEqual([
    {
      itemId: 'item',
      values: {
        language: 'zh',
        secret: { secretRef: firstSecretRef },
        limit: 0,
        send: false
      }
    }
  ]);
});

it('keeps configuration while reads fail and blocks the first commit when the version changes after preview', async () => {
  vi.mocked(pluginResourcesApi.plan).mockResolvedValue(configuredPlan());
  const view = mount([], detail);
  await fillInstallation();
  view.update(detail, [], true);
  expect((screen.getByRole('button', { name: '检查安装' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect((screen.getByLabelText('language') as HTMLInputElement).value).toBe('zh');
  view.update(detail);
  fireEvent.click(screen.getByRole('button', { name: '检查安装' }));
  await screen.findByRole('button', { name: '确认安装' });
  view.update({ ...detail, version: { ...detail.version, id: 'newer-version' } });
  expect((screen.getByRole('button', { name: '确认安装' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect(pluginResourcesApi.commit).not.toHaveBeenCalled();
});

it('reports an unresolved dependency configuration without guessing values or committing', async () => {
  const { graph } = dependencyFixture();
  vi.mocked(pluginResourcesApi.configurationGraph).mockResolvedValue({
    ...graph,
    graph: graph.graph.map((node) => ({
      ...node,
      configuration: node.itemId === 'item' ? detail.version.manifest.configuration! : []
    }))
  });
  const entry = {
    ...detail,
    version: {
      ...detail.version,
      manifest: {
        ...detail.version.manifest,
        dependencies: [{ itemId: 'dependency', versionId: 'dependency-version' }]
      }
    }
  };
  vi.mocked(pluginResourcesApi.plan).mockRejectedValue(
    new ApiError(409, 'configuration invalid', {
      error: { code: 'app_store_configuration_invalid' }
    })
  );
  mount([], entry);
  await fillInstallation();
  fireEvent.click(screen.getByRole('button', { name: '检查安装' }));
  await screen.findByText('当前版本或依赖的配置未通过校验，请重新读取配置后重试。');
  expect((screen.getByLabelText('language') as HTMLInputElement).value).toBe('zh');
  expect(vi.mocked(pluginResourcesApi.plan).mock.calls[0]![2]?.configuration).toHaveLength(1);
  expect(pluginResourcesApi.commit).not.toHaveBeenCalled();
});

it('shows actual update differences without exposing secret values', async () => {
  const previous = {
    ...installedDetail,
    effective: {
      ...installedDetail.effective!,
      plan: {
        ...installedDetail.effective!.plan,
        versionPolicy: 'follow-installed',
        graph: [
          {
            itemId: 'item',
            versionId: 'old-version',
            manifest: {
              ...detail.version.manifest,
              capabilities: [{ name: '技能' }],
              permissions: ['files.read']
            },
            settings: { language: 'zh', secret: { secretRef: firstSecretRef } }
          },
          {
            itemId: 'dependency',
            versionId: 'old-dependency',
            manifest: { configuration: [], capabilities: [{ name: '文件' }], permissions: [] },
            settings: {}
          }
        ]
      }
    }
  } as unknown as PluginResourceInstallationDetail;
  const nextDetail = {
    ...detail,
    version: {
      ...detail.version,
      manifest: {
        ...detail.version.manifest,
        dependencies: [],
        configuration: [{ key: 'secret', kind: 'secret-reference' as const, required: true }],
        capabilities: [
          {
            key: 'skill',
            name: '技能',
            role: 'native' as const,
            systemApp: null,
            operations: ['read']
          }
        ],
        permissions: ['files.write']
      }
    }
  };
  vi.mocked(pluginResourcesApi.installation).mockResolvedValue(previous);
  vi.mocked(pluginResourcesApi.plan).mockResolvedValue({
    ...configuredPlan(),
    id: 'updated-plan',
    installationId: installation.id,
    expectedRevision: 3,
    versionPolicy: 'follow-installed',
    graph: [
      {
        itemId: 'item',
        versionId: 'new-version',
        artifactDigest: 'a'.repeat(64),
        manifest: nextDetail.version.manifest,
        settings: { secret: { secretRef: firstSecretRef } }
      }
    ]
  } as AppStorePlan);
  mount([installation], nextDetail);
  fireEvent.click(await screen.findByRole('button', { name: '更新' }));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText('技能：新增权限声明 files.write')).toBeTruthy();
  expect(within(dialog).getByText('技能：移除权限声明 files.read')).toBeTruthy();
  expect(within(dialog).getByText('文件：移除依赖')).toBeTruthy();
  expect(within(dialog).getByText('技能 · language：配置已修改')).toBeTruthy();
  expect(within(dialog).queryByText(firstSecretRef)).toBeNull();
  expect(pluginResourcesApi.commit).not.toHaveBeenCalled();
});

it.each([
  'host',
  'hosts-empty',
  'item',
  'scope',
  'instance',
  'version',
  'unavailable',
  'unmount'
] as const)('does not commit a delayed plan after changing %s', async (change) => {
  let finish!: (plan: AppStorePlan) => void;
  vi.mocked(pluginResourcesApi.plan).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const entry: PluginResourceDetail = { ...simpleDetail, installationHosts: ['web'] };
  const view = mount([], entry);
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  await waitFor(() => expect(pluginResourcesApi.plan).toHaveBeenCalledTimes(1));
  if (change === 'unmount') view.unmount();
  else if (change === 'host') view.update({ ...entry, installationHosts: ['mobile'] });
  else if (change === 'hosts-empty') view.update({ ...entry, installationHosts: [] });
  else if (change === 'item') view.update({ ...entry, item: { ...entry.item, id: 'other-item' } });
  else if (change === 'scope') view.update(entry, [], false, ['app-store', 'other-owner']);
  else if (change === 'instance') view.update(entry, [installation]);
  else if (change === 'version')
    view.update({ ...entry, version: { ...entry.version, id: 'next-version' } });
  else view.update(entry, [], true);
  await act(async () => {
    finish({ ...configuredPlan(), host: 'web', graph: [] });
  });
  expect(pluginResourcesApi.commit).not.toHaveBeenCalled();
  expect(view.onInstalled).not.toHaveBeenCalled();
});

it.each(['item', 'scope', 'unmount'] as const)(
  'does not navigate a delayed installation result after changing %s',
  async (change) => {
    let finish!: (result: { installation: AppStoreInstallation }) => void;
    vi.mocked(pluginResourcesApi.commit).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const view = mount();
    fireEvent.click(screen.getByRole('button', { name: '安装' }));
    await waitFor(() => expect(pluginResourcesApi.commit).toHaveBeenCalledTimes(1));
    if (change === 'unmount') view.unmount();
    else if (change === 'item')
      view.update({ ...simpleDetail, item: { ...simpleDetail.item, id: 'other-item' } });
    else view.update(simpleDetail, [], false, ['app-store', 'other-owner']);
    await act(async () => {
      finish({ installation });
    });
    expect(view.onInstalled).not.toHaveBeenCalled();
  }
);

it('still locates its own new installation when the list refreshes before commit acknowledgement', async () => {
  let finish!: (result: { installation: AppStoreInstallation }) => void;
  vi.mocked(pluginResourcesApi.commit).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const view = mount();
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  await waitFor(() => expect(pluginResourcesApi.commit).toHaveBeenCalledTimes(1));
  view.update(simpleDetail, [installation]);
  await act(async () => {
    finish({ installation });
  });
  expect(view.onInstalled).toHaveBeenCalledWith(installation);
});

it('does not replay an uncertain update against a different selected installation', async () => {
  vi.mocked(pluginResourcesApi.installation).mockImplementation(async (id) => ({
    ...installedDetail,
    installation: { ...installation, id }
  }));
  vi.mocked(pluginResourcesApi.plan).mockResolvedValue({
    ...configuredPlan(),
    installationId: installation.id,
    expectedRevision: 3
  });
  vi.mocked(pluginResourcesApi.commit).mockRejectedValue(new Error('网络中断'));
  const view = mount([installation]);
  fireEvent.click(await screen.findByRole('button', { name: '更新' }));
  fireEvent.click(await screen.findByRole('button', { name: '确认更新' }));
  await within(screen.getByRole('dialog')).findByText('网络中断');
  view.update(detail, [{ ...installation, id: 'other-installation' }]);
  fireEvent.click(screen.getByRole('button', { name: '重试提交' }));
  await within(screen.getByRole('dialog')).findByText('请返回原安装记录核对提交结果。');
  expect(pluginResourcesApi.commit).toHaveBeenCalledTimes(1);
});

it('does not uninstall the newly selected instance from a confirmation opened for another instance', async () => {
  const view = mount([installation]);
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '卸载' }) as HTMLButtonElement).disabled).toBe(false)
  );
  fireEvent.click(screen.getByRole('button', { name: '卸载' }));
  const dialog = await screen.findByRole('dialog');
  const other = { ...installation, id: 'second-installation', controlRevision: 8 };
  vi.mocked(pluginResourcesApi.installation).mockResolvedValue({
    ...installedDetail,
    installation: other
  });
  view.update(detail, [other]);
  await waitFor(() =>
    expect(pluginResourcesApi.installation).toHaveBeenCalledWith(other.id, expect.any(AbortSignal))
  );
  await act(async () => {});
  fireEvent.click(within(dialog).getByRole('button', { name: /^确认/ }));
  await act(async () => {});
  expect(pluginResourcesApi.control).not.toHaveBeenCalled();
});

it('blocks the first plan while an external authorization reference is being issued', async () => {
  let resolve!: (value: { secretRef: string }) => void;
  vi.mocked(pluginResourcesApi.issueCredentialReference).mockImplementation(
    () =>
      new Promise((r) => {
        resolve = r;
      })
  );
  mount([], detail);
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  await screen.findByRole('dialog');
  fireEvent.change(screen.getByLabelText('language'), { target: { value: 'zh' } });
  const select = screen.getByRole('combobox', { name: 'secret' });
  await waitFor(() => expect((select as HTMLInputElement).disabled).toBe(false));
  fireEvent.mouseDown(select);
  fireEvent.click(await screen.findByText('已有服务授权'));
  await waitFor(() => expect(pluginResourcesApi.issueCredentialReference).toHaveBeenCalledTimes(1));
  expect((screen.getByRole('button', { name: '检查安装' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
  await act(async () => resolve({ secretRef: firstSecretRef }));
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '检查安装' }) as HTMLButtonElement).disabled).toBe(
      false
    )
  );
});

function dependencyFixture() {
  const entry = {
    ...simpleDetail,
    version: {
      ...simpleDetail.version,
      manifest: {
        ...simpleDetail.version.manifest,
        dependencies: [{ itemId: 'dependency', versionId: 'dependency-version' }]
      }
    }
  };
  const graph = {
    itemId: 'item',
    versionId: 'new-version',
    host: 'desktop' as const,
    graph: [
      {
        itemId: 'item',
        versionId: 'new-version',
        artifactDigest: 'root-digest',
        name: '技能',
        kind: 'skill' as const,
        configuration: [],
        dependencies: entry.version.manifest.dependencies
      },
      {
        itemId: 'dependency',
        versionId: 'dependency-version',
        artifactDigest: 'dependency-digest',
        name: '资料来源',
        kind: 'skill' as const,
        configuration: [{ key: 'endpoint', kind: 'string' as const, required: true }],
        dependencies: []
      }
    ]
  };
  const plan = {
    id: 'dependency-plan',
    installationId: null,
    expectedRevision: 0,
    graph: graph.graph.map((node) => ({
      ...node,
      manifest: {
        configuration: node.configuration,
        permissions: [],
        capabilities: [],
        dependencies: node.dependencies
      },
      settings: node.itemId === 'dependency' ? { endpoint: 'https://source.invalid' } : {}
    }))
  } as unknown as AppStorePlan;
  vi.mocked(pluginResourcesApi.configurationGraph).mockResolvedValue(graph);
  vi.mocked(pluginResourcesApi.plan).mockResolvedValue(plan);
  return { entry, graph, plan };
}

it('collects required dependency fields before creating a plan and confirms the exact graph', async () => {
  const { entry } = dependencyFixture();
  mount([], entry);
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  const field = await screen.findByLabelText('endpoint');
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '检查安装' }));
  await screen.findByText('endpoint：必填项。');
  fireEvent.change(field, { target: { value: 'https://source.invalid' } });
  fireEvent.click(screen.getByRole('button', { name: '检查安装' }));
  await screen.findByRole('button', { name: '确认安装' });
  expect(pluginResourcesApi.plan).toHaveBeenCalledWith(
    'item',
    'new-version',
    expect.objectContaining({
      configuration: [{ itemId: 'dependency', values: { endpoint: 'https://source.invalid' } }]
    })
  );
  expect(pluginResourcesApi.commit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '确认安装' }));
  await waitFor(() => expect(pluginResourcesApi.commit).toHaveBeenCalledTimes(1));
});

it('rejects a plan whose dependency revision changed after configuration was read', async () => {
  const { entry, plan } = dependencyFixture();
  vi.mocked(pluginResourcesApi.plan).mockResolvedValue({
    ...plan,
    graph: plan.graph.map((n) =>
      n.itemId === 'dependency' ? { ...n, versionId: 'changed-version' } : n
    )
  });
  mount([], entry);
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  fireEvent.change(await screen.findByLabelText('endpoint'), {
    target: { value: 'https://source.invalid' }
  });
  fireEvent.click(screen.getByRole('button', { name: '检查安装' }));
  await screen.findByText('依赖版本已变化，请重新读取配置。');
  expect(pluginResourcesApi.commit).not.toHaveBeenCalled();
});

it('collects newly required dependency configuration during update while retaining the old installation', async () => {
  const { entry, plan } = dependencyFixture();
  vi.mocked(pluginResourcesApi.plan).mockResolvedValue({
    ...plan,
    installationId: installation.id,
    expectedRevision: installation.controlRevision
  });
  mount([installation], entry);
  fireEvent.click(await screen.findByRole('button', { name: '更新' }));
  fireEvent.change(await screen.findByLabelText('endpoint'), {
    target: { value: 'https://source.invalid' }
  });
  expect(pluginResourcesApi.control).not.toHaveBeenCalled();
  expect(pluginResourcesApi.commit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '检查更新' }));
  await screen.findByRole('button', { name: '确认更新' });
  expect(pluginResourcesApi.plan).toHaveBeenCalledWith(
    'item',
    'new-version',
    expect.objectContaining({
      host: 'desktop',
      versionPolicy: 'follow-installed',
      configuration: [{ itemId: 'dependency', values: { endpoint: 'https://source.invalid' } }]
    })
  );
  fireEvent.click(screen.getByRole('button', { name: '确认更新' }));
  await waitFor(() => expect(pluginResourcesApi.commit).toHaveBeenCalledTimes(1));
});

it('retries unavailable dependency declarations without creating or committing a plan', async () => {
  const { entry, graph } = dependencyFixture();
  vi.mocked(pluginResourcesApi.configurationGraph)
    .mockRejectedValueOnce(new Error('依赖读取失败'))
    .mockResolvedValue(graph);
  mount([], entry);
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  await screen.findByText('依赖读取失败');
  expect((screen.getByRole('button', { name: '检查安装' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  fireEvent.click(screen.getByRole('button', { name: '重新读取配置' }));
  await screen.findByLabelText('endpoint');
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
  expect(pluginResourcesApi.commit).not.toHaveBeenCalled();
});

it('keeps dependency declarations and drafts isolated when installation host changes', async () => {
  const { entry, graph } = dependencyFixture();
  let resolve!: (value: typeof graph) => void;
  vi.mocked(pluginResourcesApi.configurationGraph).mockImplementation((input) =>
    input.host === 'desktop'
      ? new Promise((r) => {
          resolve = r;
        })
      : Promise.resolve({
          ...graph,
          host: 'mobile',
          graph: graph.graph.map((n) => ({
            ...n,
            configuration:
              n.itemId === 'dependency' ? [{ key: 'folder', kind: 'string', required: true }] : []
          }))
        })
  );
  mount([], { ...entry, installationHosts: ['desktop', 'mobile'] });
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '安装平台' }));
  fireEvent.click(await screen.findByText('桌面'));
  await waitFor(() => expect(pluginResourcesApi.configurationGraph).toHaveBeenCalledTimes(1));
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '安装平台' }));
  fireEvent.click(await screen.findByText('手机与平板'));
  await screen.findByLabelText('folder');
  await act(async () => resolve(graph));
  expect(screen.queryByLabelText('endpoint')).toBeNull();
  expect(pluginResourcesApi.plan).not.toHaveBeenCalled();
});

it('returns from dependency plan preview to the same draft without committing', async () => {
  const { entry } = dependencyFixture();
  mount([], entry);
  fireEvent.click(screen.getByRole('button', { name: '安装' }));
  fireEvent.change(await screen.findByLabelText('endpoint'), {
    target: { value: 'https://source.invalid' }
  });
  fireEvent.click(screen.getByRole('button', { name: '检查安装' }));
  await screen.findByRole('button', { name: '确认安装' });
  fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
  expect(((await screen.findByLabelText('endpoint')) as HTMLInputElement).value).toBe(
    'https://source.invalid'
  );
  expect(pluginResourcesApi.commit).not.toHaveBeenCalled();
});

it('refreshes the menu update notice when a polled installation becomes effective', async () => {
  const mounted = mount([installation]);
  await screen.findByRole('button', { name: '更新' });
  const key = ['app-store', 'isolated', 'updates'];
  mounted.client.setQueryData(key, { itemIds: ['item'] });
  expect(mounted.client.getQueryState(key)?.isInvalidated).toBe(false);
  await act(async () => {
    mounted.client.setQueryData(['app-store', 'isolated', 'installation', installation.id], {
      ...installedDetail,
      installation: { ...installation, effectiveRevisionId: 'new-effective-revision' },
      effective: { ...installedDetail.effective, version: { id: detail.version.id, label: '2' } }
    });
  });
  await waitFor(() => expect(mounted.client.getQueryState(key)?.isInvalidated).toBe(true));
  expect(screen.queryByRole('button', { name: '更新' })).toBeNull();
});

it('keeps selected calendar IDs when preparing an installed application update', async () => {
  const next = structuredClone(detail);
  next.version.manifest.configuration!.push({
    key: 'calendarIds',
    kind: 'string-list',
    required: false
  });
  const previous = structuredClone(installedDetail);
  previous.effective!.plan.graph[0]!.manifest.configuration!.push({
    key: 'calendarIds',
    kind: 'string-list',
    required: false
  });
  previous.effective!.plan.graph[0]!.settings.calendarIds = ['calendar-one', 'calendar-two'];
  vi.mocked(pluginResourcesApi.installation).mockResolvedValue(previous);
  mount([installation], next);
  fireEvent.click(await screen.findByRole('button', { name: '更新' }));
  await waitFor(() => expect(pluginResourcesApi.plan).toHaveBeenCalled());
  expect(
    vi.mocked(pluginResourcesApi.plan).mock.calls[0]![2]?.configuration?.[0]?.values.calendarIds
  ).toEqual(['calendar-one', 'calendar-two']);
});

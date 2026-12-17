// @vitest-environment jsdom

import { App } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OrgSyncDrawer } from './OrgSyncDrawer';
import { ApiError } from '@keeco/shared/api/errors';

const orgState = vi.hoisted(() => ({
  previewArgs: [] as Array<Record<string, unknown>>,
  applyArgs: [] as Array<Record<string, unknown>>,
  applyError: null as unknown,
  settings: null as Array<Record<string, unknown>> | null
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

vi.mock('@keeco/shared/auth', () => ({
  useCan: () => true
}));

vi.mock('@keeco/shared/api', async () => ({
  ...(await import('@keeco/shared/api/errors')),
  apiOrgValidationIssues: () => [],
  localizedApiErrorMessage: (_error: unknown, _t: unknown, fallback: string) => fallback
}));

vi.mock('@keeco/shared/hooks', () => ({
  useEnterpriseAuthSettings: () => ({
    isLoading: false,
    error: null,
    data: orgState.settings ?? [
      { provider: 'feishu', orgSyncProvider: 'feishu', enabled: true, corpId: 'cli_a1b2c3' }
    ]
  }),
  useTeams: () => ({
    isLoading: false,
    error: null,
    data: [
      { id: 'team-root', name: '总部', status: 'active', memberCount: 3 },
      {
        id: 'team-dev',
        name: '研发组',
        status: 'active',
        memberCount: 2,
        parentTeamId: 'team-root'
      }
    ]
  }),
  usePreviewOrgSync: () => ({
    isPending: false,
    mutateAsync: async (args: Record<string, unknown>) => {
      orgState.previewArgs.push(args);
      return { mode: 'dry_run', snapshotDigest: 'sha256:preview', summary: {} };
    }
  }),
  useApplyOrgSync: () => ({
    isPending: false,
    mutateAsync: async (args: Record<string, unknown>) => {
      orgState.applyArgs.push(args);
      if (orgState.applyError) throw orgState.applyError;
      return { mode: 'apply', summary: {} };
    }
  })
}));

vi.mock('@keeco/components/basic', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/components/basic')>()),
  FormActions: (props: { children: React.ReactNode }) => <div>{props.children}</div>,
  useResponsiveDrawerWidth: () => 480
}));

afterEach(() => {
  cleanup();
  orgState.previewArgs = [];
  orgState.applyArgs = [];
  orgState.settings = null;
  orgState.applyError = null;
});

describe('OrgSyncDrawer target team', () => {
  it('defaults the sync target to the tenant root and passes it through preview', () => {
    renderDrawer();
    expect(screen.getByText('settings.enterprise.orgTargetLabel')).toBeTruthy();

    fireEvent.click(screen.getByText('settings.enterprise.orgPreview'));

    expect(orgState.previewArgs).toEqual([
      { provider: 'feishu', strategy: 'merge', targetTeamId: '' }
    ]);
  });

  it('anchors preview and apply under the selected team', async () => {
    renderDrawer();

    await chooseTargetTeam('研发组');
    fireEvent.click(screen.getByText('settings.enterprise.orgPreview'));
    // 预览成功后才会解锁执行按钮。
    await screen.findByText('settings.enterprise.orgPreviewReady');
    expect(orgState.previewArgs.at(-1)).toMatchObject({ targetTeamId: 'team-dev' });

    fireEvent.click(screen.getByText('settings.enterprise.orgApply'));
    await waitFor(() =>
      expect(orgState.applyArgs.at(-1)).toMatchObject({
        provider: 'feishu',
        targetTeamId: 'team-dev'
      })
    );
    expect(await screen.findByRole('button', { name: '完成' })).toBeTruthy();
  });

  it.each(['replacement_preview_changed', 'replacement_preview_required', 'snapshot_conflict'])(
    'preserves the target and requires a new preview after %s',
    async (code) => {
      renderDrawer();
      await chooseTargetTeam('研发组');
      fireEvent.mouseDown(screen.getByLabelText('settings.enterprise.orgStrategyLabel'));
      fireEvent.click(await screen.findByText('settings.enterprise.orgReplace'));
      fireEvent.click(screen.getByText('settings.enterprise.orgPreview'));
      await screen.findByText('settings.enterprise.orgPreviewReady');
      orgState.applyError = new ApiError(409, 'Preview changed', { code });
      fireEvent.click(screen.getByText('settings.enterprise.orgApply'));
      const dialog = await screen.findByRole('dialog', {
        name: 'settings.enterprise.orgReplaceConfirmTitle'
      });
      fireEvent.click(dialog.querySelector('button.ant-btn-dangerous')!);
      await waitFor(() => {
        for (const element of document.querySelectorAll('.ant-zoom-leave, .ant-fade-leave')) {
          fireEvent.animationEnd(element);
          fireEvent.transitionEnd(element);
        }
        expect(
          screen.queryByRole('dialog', { name: 'settings.enterprise.orgReplaceConfirmTitle' })
        ).toBeNull();
      });
      expect(screen.queryByText('settings.enterprise.orgPreviewReady')).toBeNull();
      expect(
        (screen.getByText('settings.enterprise.orgApply').closest('button') as HTMLButtonElement)
          .disabled
      ).toBe(true);
      expect(orgState.applyArgs).toHaveLength(1);
      orgState.applyError = null;
      fireEvent.click(screen.getByText('settings.enterprise.orgPreview'));
      await screen.findByText('settings.enterprise.orgPreviewReady');
      expect(orgState.previewArgs.at(-1)).toMatchObject({
        provider: 'feishu',
        strategy: 'replace',
        targetTeamId: 'team-dev'
      });
    }
  );

  it('keeps a valid preview after a network failure so the original operation can be retried', async () => {
    renderDrawer();
    fireEvent.click(screen.getByText('settings.enterprise.orgPreview'));
    await screen.findByText('settings.enterprise.orgPreviewReady');
    orgState.applyError = new ApiError(0, 'Network unavailable');
    fireEvent.click(screen.getByText('settings.enterprise.orgApply'));
    await screen.findByText('settings.enterprise.orgSyncFailed');
    expect(screen.getByText('settings.enterprise.orgPreviewReady')).toBeTruthy();
    orgState.applyError = null;
    fireEvent.click(screen.getByText('settings.enterprise.orgApply'));
    await waitFor(() => expect(orgState.applyArgs).toHaveLength(2));
    expect(orgState.applyArgs[1]).toEqual(orgState.applyArgs[0]);
  });

  it('lists Excel import and DingTalk as unavailable sources', () => {
    renderDrawer();
    const sources = screen.getByRole('list', { name: '同步来源' });
    expect(within(sources).getByText('飞书通讯录')).toBeTruthy();
    expect(within(sources).getAllByText('暂不可用')).toHaveLength(2);
    expect(screen.queryByText('settings.enterprise.orgExcelDrop')).toBeNull();
  });

  it('points to the Feishu binding when no working source is configured', () => {
    orgState.settings = [
      { provider: 'dingtalk', orgSyncProvider: 'dingtalk', enabled: true, corpId: 'ding' }
    ];
    renderDrawer();
    expect(screen.getByText('没有可用的同步来源')).toBeTruthy();
    expect(screen.getByRole('button', { name: '在企业集成中配置飞书' })).toBeTruthy();
    expect(screen.queryByText('settings.enterprise.orgPreview')).toBeNull();
  });
});

function renderDrawer() {
  return render(
    <MemoryRouter initialEntries={['/tenant/teams?tid=tenant-a&section=sync']}>
      <App>
        <OrgSyncDrawer open onClose={() => undefined} onApplied={() => undefined} />
      </App>
    </MemoryRouter>
  );
}

async function chooseTargetTeam(name: string) {
  const selected = screen.getAllByText('settings.enterprise.orgTargetRoot')[0];
  const select = selected.closest('.ant-select');
  if (!select) throw new Error('tree select not found');
  fireEvent.mouseDown(select);
  fireEvent.click(await screen.findByText(name));
}

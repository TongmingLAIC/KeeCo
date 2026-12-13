import { App, Button, Select, Switch } from '@keeco/components/basic';
import { DetailSection, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { useMemo, useState } from 'react';
import type { AvailableAgentGrant } from '@keeco/shared/api';
import {
  useAgentReleaseCatalog,
  useUpdateAgentGrant,
  useUpgradeAgentGrant
} from '@keeco/plugins/agents/client/hooks/catalog';
import { presentReleaseChannel } from '@keeco/plugins/authoring/client/agentWorkflow/model/agentCatalogPresentation';
import { formatActivityDateTime } from '@keeco/shared/format';
import { useUsers } from '@keeco/shared/hooks';
import { VISIBILITY_SCOPE_OPTIONS } from './sandboxManifestConstants';
import { SandboxInstallationConfigurationPanel } from './SandboxInstallationConfigurationPanel';

export interface SandboxManifestGrantsTabProps {
  grantEntry: AvailableAgentGrant;
  packageKey?: string;
  disabled?: boolean;
}

export function SandboxManifestGrantsTab({
  grantEntry,
  packageKey,
  disabled
}: SandboxManifestGrantsTabProps) {
  const { message, modal } = App.useApp();
  const updateGrant = useUpdateAgentGrant();
  const upgradeGrant = useUpgradeAgentGrant();
  const usersQuery = useUsers();
  const releasesQuery = useAgentReleaseCatalog(packageKey);
  const [upgradeReleaseId, setUpgradeReleaseId] = useState<string>();
  const [choosingMembers, setChoosingMembers] = useState(false);

  const { grant, release } = grantEntry;
  const userName = useMemo(() => {
    const names = new Map(
      (usersQuery.data ?? []).map((user) => [user.id, user.displayName || user.email || user.id])
    );
    return (id: string) => names.get(id) ?? id;
  }, [usersQuery.data]);
  const userOptions = useMemo(
    () =>
      (usersQuery.data ?? []).map((user) => ({
        value: user.id,
        label: user.displayName || user.email || user.id
      })),
    [usersQuery.data]
  );
  const releaseOptions = useMemo(
    () =>
      (releasesQuery.data ?? [])
        .filter((row) => row.agentId === grant.agentId && row.status === 'published')
        .filter((row) => row.releaseId !== grant.currentReleaseId)
        .map((row) => ({
          value: row.releaseId,
          label: `${presentReleaseChannel(row.channel)} · ${formatActivityDateTime(row.publishedAt)}`
        })),
    [grant.agentId, grant.currentReleaseId, releasesQuery.data]
  );
  const busy = disabled || updateGrant.isPending;
  const scope = choosingMembers ? 'users' : grant.visibility.scope;
  const audience =
    grant.visibility.scope === 'tenant'
      ? '企业全部成员'
      : grant.visibility.scope === 'private'
        ? `仅 ${userName(grant.ownerUserId)}`
        : grant.visibility.userIds.length
          ? grant.visibility.userIds.map(userName).join('、')
          : '尚未选择成员';

  async function persist(body: Parameters<typeof updateGrant.mutateAsync>[0]['body']) {
    try {
      await updateGrant.mutateAsync({ grantId: grant.grantId, body });
      void message.success('使用范围已更新');
    } catch (error) {
      void message.error(error instanceof Error ? error.message : '使用范围更新失败');
    }
  }

  function changeEnabled(enabled: boolean) {
    if (enabled) {
      void persist({ status: 'enabled' });
      return;
    }
    modal.confirm({
      title: '停用这项授权？',
      content: '停用后成员将不能再使用此智能体，可以随时重新启用。',
      okText: '停用授权',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => persist({ status: 'disabled' })
    });
  }

  function confirmUpgrade() {
    if (!upgradeReleaseId) return;
    modal.confirm({
      title: '切换到所选版本？',
      content: `${grant.displayName || '此智能体'} 将切换到所选发布版本，成员下次打开时使用新版本。`,
      okText: '切换版本',
      cancelText: '取消',
      onOk: async () => {
        try {
          await upgradeGrant.mutateAsync({
            grantId: grant.grantId,
            body: { releaseId: upgradeReleaseId }
          });
          void message.success('已切换到所选版本');
          setUpgradeReleaseId(undefined);
        } catch (error) {
          void message.error(error instanceof Error ? error.message : '版本切换失败');
          throw error;
        }
      }
    });
  }

  return (
    <>
      <DetailSection
        title="谁可以使用"
        description="授权启用后，范围内的成员可在 AgentHub 中使用此智能体。"
      >
        <FieldGrid
          items={[
            { label: '当前范围', value: audience, wide: true },
            { label: '授权人', value: userName(grant.ownerUserId) },
            { label: '授权时间', value: formatActivityDateTime(grant.grantedAt) }
          ]}
        />
        <div className="agent-grant-controls">
          <label className="agent-grant-switch">
            <Switch
              aria-label="启用授权"
              checked={grant.status === 'enabled'}
              disabled={busy}
              onChange={changeEnabled}
            />
            <span>
              <strong>启用授权</strong>
              <small>关闭后范围内成员不能再使用此智能体。</small>
            </span>
          </label>
          <label className="agent-grant-switch">
            <Switch
              aria-label="在 AgentHub 置顶"
              checked={grant.pinned}
              disabled={busy}
              onChange={(pinned) => void persist({ pinned })}
            />
            <span>
              <strong>在 AgentHub 置顶</strong>
              <small>置顶后显示在成员智能体列表的最前面。</small>
            </span>
          </label>
          <div className="agent-grant-field">
            <span className="agent-grant-label">可见范围</span>
            <Select
              aria-label="可见范围"
              value={scope}
              disabled={busy}
              options={VISIBILITY_SCOPE_OPTIONS}
              onChange={(next) => {
                setChoosingMembers(next === 'users');
                if (next !== 'users') void persist({ visibility: { scope: next, userIds: [] } });
              }}
            />
          </div>
          {scope === 'users' && (
            <div className="agent-grant-field">
              <span className="agent-grant-label">可见成员</span>
              <Select
                mode="multiple"
                aria-label="可见成员"
                placeholder="选择可以使用的成员"
                disabled={busy}
                loading={usersQuery.isLoading}
                value={grant.visibility.userIds}
                options={userOptions}
                onChange={(userIds) => void persist({ visibility: { scope: 'users', userIds } })}
              />
            </div>
          )}
        </div>
      </DetailSection>
      <DetailSection title="当前版本">
        <FieldGrid
          items={[
            { label: '发布渠道', value: presentReleaseChannel(release.channel) },
            { label: '发布时间', value: formatActivityDateTime(release.publishedAt) },
            { label: '发布版本', value: grant.currentReleaseId, copy: true, wide: true }
          ]}
        />
        <div className="agent-grant-upgrade">
          <Select
            allowClear
            aria-label="切换版本"
            placeholder={
              releasesQuery.isLoading || releaseOptions.length
                ? '选择其他已发布版本'
                : '没有其他已发布版本'
            }
            disabled={disabled || !releaseOptions.length}
            loading={releasesQuery.isLoading}
            value={upgradeReleaseId}
            options={releaseOptions}
            onChange={setUpgradeReleaseId}
          />
          <Button
            disabled={disabled || !upgradeReleaseId || upgradeGrant.isPending}
            loading={upgradeGrant.isPending}
            onClick={confirmUpgrade}
          >
            切换版本
          </Button>
        </div>
      </DetailSection>
      {release.sandbox && grant.installationId ? (
        <DetailSection title="运行参数">
          <SandboxInstallationConfigurationPanel
            installationId={grant.installationId}
            disabled={disabled}
          />
        </DetailSection>
      ) : null}
    </>
  );
}

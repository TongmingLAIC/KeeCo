import { agentGrants } from '@keeco/shared/pluginUI/agentGrants';
import { agentAuthoring } from '@keeco/shared/pluginUI/agentAuthoring';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { UserRoundKey } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { App, Button, Drawer, Select, Switch, Disclosure } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { DetailSection, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import type {
  AgentVisibilityScope,
  AvailableAgentGrant,
  UpdateAgentGrantRequest
} from '@keeco/shared/api';
import { useManagementDraft } from '@keeco/shared/auth/managementDrafts';

import { formatActivityDateTime } from '@keeco/shared/format';
import { useUsers } from '@keeco/shared/hooks';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { RecordOverlayTitle } from '../../RecordOverlayTitle';
import { VISIBILITY_SCOPE_OPTIONS } from './sandboxManifestConstants';
import { SandboxInstallationConfigurationPanel } from './SandboxInstallationConfigurationPanel';

interface Props {
  grantEntry: AvailableAgentGrant;
  name: string;
  tenantName?: string;
  disabled: boolean;
  onClose: () => void;
  children: ReactNode;
  resourceAction?: ReactNode;
}

export function AgentGrantDrawer({
  grantEntry,
  name,
  tenantName,
  disabled,
  onClose,
  resourceAction,
  children
}: Props) {
  if (!agentGrants || !agentAuthoring) return <UnavailableSurface />;
  const { useUpdateAgentGrant, useAgentReleaseCatalog } = agentGrants;
  const { agentLifecycleApi, presentReleaseChannel } = agentAuthoring;

  const { grant, release } = grantEntry;
  const { message, modal } = App.useApp();
  const client = useQueryClient();
  const update = useUpdateAgentGrant();
  const users = useUsers();
  const releases = useAgentReleaseCatalog();
  const [draft, setDraft] = useState<UpdateAgentGrantRequest>({});
  const [error, setError] = useState<string>();
  const visibility = draft.visibility ?? grant.visibility;
  const releaseId = draft.releaseId ?? grant.currentReleaseId;
  const enabled = draft.status ? draft.status === 'enabled' : grant.status !== 'disabled';
  const pinned = draft.pinned ?? grant.pinned;
  const choices = (releases.data ?? []).filter(
    (row) =>
      row.agentId === grant.agentId &&
      row.releaseId !== grant.currentReleaseId &&
      row.status === 'published'
  );
  const switching = releaseId !== grant.currentReleaseId;
  const unavailable = release.status !== 'published' || grant.status === 'suspended';
  const activeMembers = (users.data ?? []).filter((member) => member.status === 'active');
  const missingMembers =
    visibility.scope === 'users' &&
    (!visibility.userIds.length ||
      visibility.userIds.some((id) => !activeMembers.some((member) => member.id === id)));
  const install = useMutation({
    mutationFn: () => agentLifecycleApi.installRelease(grant.agentId, grant.currentReleaseId),
    onSuccess: async () => {
      await Promise.all(
        [queryKeys.agentCenter.tenantAll, queryKeys.agentCenter.selfAll].map((queryKey) =>
          client.invalidateQueries({ queryKey })
        )
      );
      void message.success('已安装授权版本');
    }
  });
  const busy = disabled || update.isPending || install.isPending;
  const changes: UpdateAgentGrantRequest = {};
  if (switching) changes.releaseId = releaseId;
  if (pinned !== grant.pinned) changes.pinned = pinned;
  if (enabled !== (grant.status !== 'disabled')) changes.status = enabled ? 'enabled' : 'disabled';
  if (
    visibility.scope !== grant.visibility.scope ||
    visibility.userIds.length !== grant.visibility.userIds.length ||
    visibility.userIds.some((id) => !grant.visibility.userIds.includes(id))
  )
    changes.visibility = visibility;
  const dirty = Object.keys(changes).length > 0;
  const guard = useManagementDraft(dirty, update.isPending);
  const canInstall =
    !dirty &&
    grant.status === 'enabled' &&
    !unavailable &&
    !grant.installationId &&
    release.releaseId === grant.currentReleaseId &&
    release.agentId === grant.agentId;
  const invalid =
    (switching && (releases.error || !choices.some((row) => row.releaseId === releaseId))) ||
    (changes.visibility?.scope === 'users' && (missingMembers || users.error || users.isLoading)) ||
    (unavailable && enabled && !switching);

  function edit(next: UpdateAgentGrantRequest) {
    setError(undefined);
    setDraft((current) => ({ ...current, ...next }));
  }
  function confirmInstall() {
    if (!canInstall || busy) return;
    modal.confirm({
      title: '安装授权版本？',
      content: `将为当前企业安装「${name}」的${presentReleaseChannel(release.channel)}。如果已安装其他版本，将替换该版本。执行时仍需通过资源权限检查。`,
      okText: '确认安装',
      cancelText: '取消',
      onOk: async () => {
        setError(undefined);
        try {
          await install.mutateAsync();
        } catch (failure) {
          setError(
            failure instanceof Error ? failure.message : '安装失败，请检查版本和权限后重试。'
          );
        }
      }
    });
  }
  async function save() {
    if (busy || invalid || !dirty) return;
    setError(undefined);
    try {
      const saved = await update.mutateAsync({ grantId: grant.grantId, body: changes });
      setDraft({});
      void message.success(
        saved.status === 'enabled' && !saved.installationId
          ? '授权已保存，请继续安装授权版本'
          : '授权已保存'
      );
      if (saved.installationId || saved.status === 'disabled') {
        if (guard) guard.navigate(onClose);
        else onClose();
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '授权保存失败，请重试。');
    }
  }
  function submit() {
    if (!enabled && grant.status !== 'disabled') {
      modal.confirm({
        title: '停用这项授权？',
        content: '停用后，原授权范围内的成员将不能再使用此智能体。',
        okText: '停用授权',
        okButtonProps: { danger: true },
        cancelText: '取消',
        onOk: save
      });
    } else void save();
  }

  return (
    <Drawer
      open
      title={<RecordOverlayTitle icon={UserRoundKey}>使用授权</RecordOverlayTitle>}
      overlaySize="standard"
      onClose={() => {
        if (!update.isPending && !install.isPending) onClose();
      }}
      footer={
        <div className="agent-grant-actions">
          <Button disabled={update.isPending || install.isPending} onClick={onClose}>
            {canInstall ? '关闭' : '取消'}
          </Button>
          {canInstall ? (
            <Button
              type="primary"
              disabled={busy}
              loading={install.isPending}
              onClick={confirmInstall}
            >
              安装授权版本
            </Button>
          ) : (
            <Button
              type="primary"
              disabled={busy || !dirty || Boolean(invalid)}
              loading={update.isPending}
              onClick={submit}
            >
              保存授权
            </Button>
          )}
        </div>
      }
    >
      <div className="agent-grant-editor">
        <p className="agent-grant-context">{tenantName && `${tenantName} · `}企业资源</p>
        <div className="agent-grant-field">
          <span>智能体</span>
          <strong>{name}</strong>
        </div>
        <div className="agent-grant-field">
          <span>发布版本</span>
          <Select
            aria-label="发布版本"
            value={releaseId}
            disabled={busy || Boolean(releases.error)}
            loading={releases.isLoading}
            options={[release, ...choices].map((item) => ({
              value: item.releaseId,
              label: [
                presentReleaseChannel(item.channel),
                formatActivityDateTime(item.publishedAt),
                item.status === 'revoked' && '已撤销'
              ]
                .filter(Boolean)
                .join(' · '),
              disabled: item.status === 'revoked'
            }))}
            onChange={(value) => edit({ releaseId: value })}
          />
        </div>
        {releases.error && (
          <StatusNotice
            role="alert"
            tone="error"
            actions={<Button onClick={() => void releases.refetch()}>重试</Button>}
          >
            其他版本读取失败
          </StatusNotice>
        )}
        <div className="agent-grant-field">
          <span>可见范围</span>
          <Select
            aria-label="可见范围"
            value={visibility.scope}
            disabled={busy}
            options={VISIBILITY_SCOPE_OPTIONS.map((option) =>
              option.value === 'private' ? { ...option, label: '仅授权人' } : option
            )}
            onChange={(scope: AgentVisibilityScope) =>
              edit({
                visibility: { scope, userIds: scope === 'users' ? grant.visibility.userIds : [] }
              })
            }
          />
        </div>
        {visibility.scope === 'users' && (
          <>
            <div className="agent-grant-field">
              <span>可见成员</span>
              <Select
                mode="multiple"
                aria-label="可见成员"
                placeholder="选择至少一名有效成员"
                disabled={busy || Boolean(users.error)}
                loading={users.isLoading}
                value={visibility.userIds}
                options={activeMembers.map((member) => ({
                  value: member.id,
                  label: member.displayName || member.email || member.id
                }))}
                onChange={(userIds) => edit({ visibility: { scope: 'users', userIds } })}
              />
            </div>
            {users.error ? (
              <StatusNotice
                tone="error"
                role="alert"
                actions={<Button onClick={() => void users.refetch()}>重试</Button>}
              >
                成员列表读取失败
              </StatusNotice>
            ) : (
              !users.isLoading &&
              missingMembers && (
                <StatusNotice tone="warning">
                  请至少选择一名有效成员，并移除已停用的成员。
                </StatusNotice>
              )
            )}
          </>
        )}
        <div className="agent-grant-field">
          <span>启用授权</span>
          <div className="agent-grant-toggle">
            <Switch
              aria-label="启用授权"
              checked={enabled}
              disabled={busy || (unavailable && !switching && !enabled)}
              onChange={(checked) => edit({ status: checked ? 'enabled' : 'disabled' })}
            />
            {unavailable && !switching ? '版本已失效' : enabled ? '开启' : '关闭'}
          </div>
        </div>
        <StatusNotice tone={unavailable && !switching ? 'warning' : 'info'}>
          {unavailable && !switching ? (
            '当前版本已失效。请选择其他已发布版本，或停用授权。'
          ) : !enabled ? (
            '授权停用后，成员无法使用此智能体。'
          ) : switching ? (
            '保存后请检查新版本的安装状态。旧版本的安装不会自动切换。'
          ) : !grant.installationId ? (
            '尚未安装授权版本。安装后可为成员分配资源使用权限。'
          ) : (
            <>已安装授权版本。使用时还会核对成员的资源授权。{resourceAction}</>
          )}
        </StatusNotice>
        {error && (
          <StatusNotice role="alert" tone="error">
            {error}
          </StatusNotice>
        )}
        <Disclosure className="agent-grant-options">
          <Disclosure.Summary>授权详情与置顶设置</Disclosure.Summary>
          <div className="agent-grant-drawer">
            {children}
            <FieldGrid
              items={[
                {
                  label: '授权人',
                  value:
                    users.data?.find((member) => member.id === grant.ownerUserId)?.displayName ||
                    grant.ownerUserId
                },
                { label: '授权时间', value: formatActivityDateTime(grant.grantedAt) },
                { label: '当前版本', value: grant.currentReleaseId, copy: true, wide: true }
              ]}
            />
            <label className="agent-grant-toggle">
              <Switch
                aria-label="在成员列表置顶"
                checked={pinned}
                disabled={busy}
                onChange={(value) => edit({ pinned: value })}
              />
              在成员的智能体列表置顶
            </label>
          </div>
        </Disclosure>
        {release.sandbox && grant.installationId && !switching && !unavailable && (
          <DetailSection title="运行参数">
            <SandboxInstallationConfigurationPanel
              installationId={grant.installationId}
              disabled={busy}
            />
          </DetailSection>
        )}
      </div>
    </Drawer>
  );
}

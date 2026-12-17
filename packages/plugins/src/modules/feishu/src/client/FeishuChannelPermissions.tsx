import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { Button, ContentState, Modal, StatusNotice, Tag } from '@keeco/components/basic';
import { operationScopes, type FeishuPermissionReport } from '@keeco/contracts';
import { apiGet } from '@keeco/shared/api/client';
import {
  credentialAudienceFor,
  getManagementGeneration,
  managementRequestHeaders
} from '@keeco/shared/api/credentialAudience';
import { ApiError } from '@keeco/shared/api/errors';
import { getSessionGeneration, isSessionAttemptPending } from '@keeco/shared/api/session';
import { getActiveTenantScope } from '@keeco/shared/api/tenantScope';
import { AuthContext } from '@keeco/shared/auth/AuthContext';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { ManagedPluginSnapshot } from '@keeco/shared/pluginUI/catalogManagement';
import { useContext, useEffect, useRef, useState } from 'react';

const installations = '/api/v1/standard-plugins/installations';
type Source = 'channel' | 'directory';
type Installation = {
  installation: ManagedPluginSnapshot['installation'] & {
    tenantId: string;
    scopeKind: string;
    scopeId: string | null;
    desiredState: string;
  };
  revision: ManagedPluginSnapshot['revision'] & { owner: { kind: string; id: string } };
  control: {
    phase: string;
    acquisitions: (ManagedPluginSnapshot['control']['acquisitions'][number] & {
      packageId: string;
      controlVersion: number;
      resourceId: string | null;
      released: boolean;
    })[];
  };
  codeApproved: boolean;
};
type Result = {
  clientId: string;
  checkedAt: string;
  permissions: { id: string; title: string; status: '已开通' | '未开通' | '无法确认' }[];
};

function observation(
  report: FeishuPermissionReport,
  identity: string,
  source: Source
): Result | undefined {
  const { platform, selectedId, identities, features } = report;
  const matches = identities.filter((row) => row.id === identity && row.kind === 'app');
  if (
    selectedId !== identity ||
    matches.length !== 1 ||
    platform.status !== 'verified' ||
    !platform.clientId ||
    platform.clientId !== matches[0]?.clientId
  )
    return;
  const applicable = features.filter(
    (feature) => feature.appAuthorization && feature.id.startsWith(source + '/')
  );
  if (!applicable.length) return;
  const typed = new Set(platform.scopes.filter((s) => s.scopeType).map((s) => s.scopeName));
  const scopes = platform.scopes.filter(
    (scope) => scope.scopeType === 'tenant' || !typed.has(scope.scopeName)
  );
  const granted = scopes.filter((scope) => scope.grantStatus === 1).map((scope) => scope.scopeName);
  const denied = scopes.filter((scope) => scope.grantStatus === 2).map((scope) => scope.scopeName);
  return {
    clientId: platform.clientId,
    checkedAt: platform.checkedAt,
    permissions: applicable.map((feature) => {
      const needed = operationScopes(feature, granted);
      const status =
        needed.length && needed.every((scope) => granted.includes(scope))
          ? '已开通'
          : needed.some((scope) => denied.includes(scope))
            ? '未开通'
            : '无法确认';
      return { id: feature.id, title: feature.title, status };
    })
  };
}

function failureMessage(source: Source, error: unknown) {
  const status = error instanceof ApiError ? error.status : 0;
  if (status === 404)
    return source === 'channel'
      ? '请检查企业的飞书机器人配置和插件查看权限。'
      : '请检查飞书企业绑定、团队管理和创建成员权限。';
  if (status === 401) return '请重新进入当前企业的管理页面后再检查。';
  if (status === 403 || status === 409 || status === 503) return '请检查插件的启用状态和访问权限。';
  return '无法核验飞书平台权限，请检查应用授权后重试。';
}

export function FeishuChannelPermissions({ tenantId }: { tenantId: string }) {
  const user = useContext(AuthContext)?.user;
  const scope = useContext(ManagementScopeContext);
  if (
    !tenantId ||
    !user?.accountId ||
    user.kind !== 'account' ||
    scope?.kind !== 'organization' ||
    scope.tenantId !== tenantId ||
    user.tenantId !== tenantId
  )
    return null;
  const session = getSessionGeneration();
  const management = getManagementGeneration();
  return (
    <PermissionChecks
      key={JSON.stringify([tenantId, user.accountId, user.roles, session, management])}
      tenantId={tenantId}
      isCurrent={() =>
        session === getSessionGeneration() &&
        !isSessionAttemptPending() &&
        management === getManagementGeneration() &&
        getActiveTenantScope() === tenantId &&
        credentialAudienceFor(installations) === 'management' &&
        managementRequestHeaders(installations, 'management', undefined)[
          'X-KeeCo-Management-Scope'
        ] ===
          'tenant/' + tenantId
      }
    />
  );
}

function PermissionChecks({ tenantId, isCurrent }: { tenantId: string; isCurrent(): boolean }) {
  const language = useInterfaceLanguage();
  const [check, setCheck] = useState<{ source: Source; data?: Result; error?: string }>();
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const close = () => {
    pending.current?.abort();
    setCheck(undefined);
  };
  async function inspect(source: Source) {
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    const { signal } = request;
    function current() {
      if (signal.aborted) return false;
      if (isCurrent()) return true;
      setCheck({ source, error: '请重新进入当前企业的管理页面后再检查。' });
      return false;
    }
    if (!current()) return;
    setCheck({ source });
    try {
      const rows = await apiGet<Installation[]>(installations, { signal, query: { tenantId } });
      if (!current()) return;
      const ready = rows.filter(
        ({ installation, revision, control, codeApproved }) =>
          revision.packageKey === '@keeco/plugins/feishu' &&
          revision.owner.kind === 'enterprise' &&
          revision.owner.id === tenantId &&
          installation.tenantId === tenantId &&
          installation.scopeKind === 'tenant' &&
          installation.scopeId === null &&
          installation.packageId === revision.packageId &&
          installation.desiredState === 'enabled' &&
          ['active', 'partially_active'].includes(installation.observedState) &&
          control.phase === 'idle' &&
          codeApproved &&
          control.acquisitions.some(
            (item) =>
              item.componentId === 'host' &&
              item.packageId === installation.packageId &&
              item.controlVersion === installation.controlVersion &&
              item.released === false &&
              item.resourceId &&
              !item.failure
          )
      );
      const id = ready.length === 1 && ready[0]?.installation.id;
      if (!id) {
        setCheck({ source, error: '请确认当前企业已安装并启用飞书插件，且你有权查看插件。' });
        return;
      }
      const identity = source === 'channel' ? id : 'directory';
      const report = await apiGet<FeishuPermissionReport>(
        installations + '/' + encodeURIComponent(id) + '/feishu-permissions',
        { signal, query: { tenantId, identity } }
      );
      if (!current()) return;
      const data = observation(report, identity, source);
      if (data) setCheck({ source, data });
      else setCheck({ source, error: '无法核验飞书平台权限，请检查应用授权后重试。' });
    } catch (error) {
      if (!current()) return;
      setCheck({ source, error: failureMessage(source, error) });
    }
  }
  return (
    <>
      <FieldGrid
        columns={1}
        items={[
          {
            label: copy('飞书平台权限'),
            value: (
              <>
                <Button type="link" aria-haspopup="dialog" onClick={() => void inspect('channel')}>
                  {copy('检查消息权限')}
                </Button>
                <Button
                  type="link"
                  aria-haspopup="dialog"
                  onClick={() => void inspect('directory')}
                >
                  {copy('检查通讯录权限')}
                </Button>
              </>
            )
          }
        ]}
      />
      {check && (
        <Modal
          open
          centered
          title={copy(check.source === 'channel' ? '企业渠道应用' : '企业通讯录应用')}
          okText={copy('重新检查')}
          cancelText={copy('关闭')}
          onCancel={close}
          okButtonProps={{ disabled: !check.data && !check.error }}
          onOk={() => void inspect(check.source)}
        >
          {check.error ? (
            <StatusNotice role="alert" tone="warning">
              {copy(check.error)}
            </StatusNotice>
          ) : !check.data ? (
            <ContentState busy title={copy('正在检查飞书平台权限')} />
          ) : (
            <>
              <FieldGrid
                columns={1}
                items={[
                  { label: copy('飞书应用'), value: check.data.clientId, copy: true },
                  {
                    label: copy('检查时间'),
                    value: new Date(check.data.checkedAt).toLocaleString(language)
                  },
                  ...check.data.permissions.map(({ id, title, status }) => ({
                    key: id,
                    label: copy(title),
                    value: (
                      <Tag
                        variant="filled"
                        color={
                          status === '已开通'
                            ? 'success'
                            : status === '未开通'
                              ? 'warning'
                              : 'default'
                        }
                      >
                        {copy(status)}
                      </Tag>
                    )
                  }))
                ]}
              />
              <StatusNotice as="p" tone="info" role="status">
                {copy(
                  check.source === 'channel'
                    ? '收消息还需在飞书启用机器人并订阅接收消息事件。响应群聊需在 KeeCo 开启群聊提及。'
                    : '同步范围由飞书通讯录授权决定。请在「团队与成员」中发起同步。'
                )}
              </StatusNotice>
            </>
          )}
        </Modal>
      )}
    </>
  );
}

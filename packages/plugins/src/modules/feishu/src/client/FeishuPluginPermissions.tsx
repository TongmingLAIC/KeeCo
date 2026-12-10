import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import './FeishuPluginPermissions.css';
import { browserAuthMethods } from '@keeco/plugins/connections/client/connectionRows';
import { FeishuAuthorizationStatus, FeishuWebRegistration } from './FeishuWebRegistration';
import {
  PluginConnectionMessage,
  PluginConnectionSection,
  PluginAccountRow,
  ConnectAccountRow
} from '@keeco/components/advanced/market/PluginAccountRow';
import { useEffect, useId, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Ellipsis } from 'lucide-react';
import { operationScopes, type FeishuPermissionReport } from '@keeco/contracts';
import {
  Button,
  Drawer,
  Dropdown,
  IconButton,
  Modal,
  Select,
  Switch
} from '@keeco/components/basic';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import {
  FeishuConnectionDialog,
  feishuAccountPermissionGroups
} from '@keeco/plugins/feishu/client';
import { GenericConnectionDialog } from '@keeco/plugins/connections/client/GenericConnectionDialog';
import {
  disconnectConnection,
  migrateLegacyConnection
} from '@keeco/plugins/connections/client/connectionAttempt';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId, isLocalOwner } from '@keeco/shared/auth/subject';
import { apiCommand, apiGet, apiRequest } from '@keeco/shared/api/client';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  reserveAuthorizationWindow,
  returnToDesktopAfterAuthorization
} from '@keeco/shared/authorizationWindow';
import { feishuAuthorizationUrl } from '@keeco/plugins/feishu/authorization-url';

type Props = {
  pkg: Parameters<typeof feishuAccountPermissionGroups>[0];
  installationId?: string | undefined;
};
type PermissionGroup = ReturnType<typeof feishuAccountPermissionGroups>[number];

function moduleGrant(group: PermissionGroup, granted: readonly string[]) {
  const missing = new Set<string>();
  let approved = 0;
  for (const entry of group.entries) {
    if (!entry.scopes.length) continue;
    const operation = { requiredScopes: [], requiredScopeAlternatives: entry.scopes };
    if (operationScopes(operation, granted).every((scope) => granted.includes(scope))) {
      approved++;
      continue;
    }
    // A scope already requested by another action in this module can satisfy a compound grant.
    for (const scope of operationScopes(operation, [...granted, ...missing])) {
      if (!granted.includes(scope)) missing.add(scope);
    }
  }
  return { approved, missing: [...missing] };
}

type Consent = {
  title: string;
  name?: string;
  connectionId?: string;
  appId?: string;
  enableModule?: string;
  method: 'device-code' | 'oauth-pkce';
  scopes: string[];
};

export function FeishuPluginPermissions(props: Props) {
  const { user } = useAuth();
  const owner = JSON.stringify([authSubjectId(user), user?.tenantId, props.installationId]);
  return <PersonalAccounts key={owner} {...props} owner={owner} />;
}

function PersonalAccounts({ pkg, installationId, owner }: Props & { owner: string }) {
  const { user } = useAuth();
  const language = useInterfaceLanguage();
  const listFormat = new Intl.ListFormat(language, { type: 'conjunction' });
  const client = useQueryClient();
  const descriptionId = useId();
  const browser = useRef<ReturnType<typeof reserveAuthorizationWindow> | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      browser.current?.cancel();
    };
  }, []);
  const [selectedId, setSelectedId] = useState<string>();
  const [consent, setConsent] = useState<Consent>();
  const authPanel = useRef<HTMLDivElement>(null);
  const authorizing = !!consent;
  useEffect(() => {
    if (authorizing) authPanel.current?.focus();
  }, [authorizing]);
  const [registering, setRegistering] = useState(false);
  const [renew, setRenew] = useState<{
    id: string;
    label: string;
    requestedScopes: string[];
    authorizeUrl?: string;
    enableModule?: string;
  }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const prefix = ['feishu-plugin-permissions', owner];
  const permissionsPath = `/api/v1/standard-plugins/installations/${encodeURIComponent(installationId ?? '')}/feishu-permissions`;
  const reportOptions = (id?: string) => ({
    queryKey: [...prefix, id ?? ''],
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      apiGet<FeishuPermissionReport>(permissionsPath, {
        signal,
        query: { view: 'account', identity: id }
      }),
    enabled: !!installationId,
    // Let the bounded API read surface a transport error instead of pausing indefinitely.
    networkMode: 'always' as const,
    retry: false as const
  });
  const list = useQuery(reportOptions());
  const accounts = list.data?.identities.filter((row) => row.kind === 'user') ?? [];
  const selected =
    accounts.find((row) => row.id === selectedId) ??
    (accounts.length === 1 ? accounts[0] : undefined);
  const scoped = useQuery({
    ...reportOptions(selected?.id),
    enabled: !!selected && selected.id !== list.data?.selectedId
  });
  const report = selected && (list.data?.selectedId === selected.id ? list.data : scoped.data);
  const account = report?.selectedId === selected?.id ? report?.account : null;
  const legacyCalendarAccount =
    !!report?.legacyConnectionId && report.legacyConnectionId === selected?.id;
  const groups = feishuAccountPermissionGroups(pkg, language, legacyCalendarAccount);
  const [detailGroupId, setDetailGroupId] = useState<string>();
  const detailGroup = groups.find((group) => group.id === detailGroupId);
  const [disableTarget, setDisableTarget] = useState<{
    connectionId: string;
    group: PermissionGroup;
  }>();
  const modalOpen = !!disableTarget && disableTarget.connectionId === selected?.id;
  function saveAccess(connectionId: string, module: string, enabled: boolean) {
    return apiRequest<void>(permissionsPath, {
      method: 'PATCH',
      body: { connectionId, module, enabled }
    });
  }
  async function confirmDisable() {
    if (busy || !modalOpen) return;
    setBusy(true);
    setError('');
    try {
      await saveAccess(disableTarget.connectionId, disableTarget.group.id, false);
      await refresh();
      if (live.current) setDisableTarget(undefined);
    } catch (cause) {
      if (live.current)
        setError(cause instanceof Error ? cause.message : copy('保存失败，请重试。'));
    } finally {
      if (live.current) setBusy(false);
    }
  }
  async function afterConsent(id: string, enableModule?: string) {
    try {
      if (enableModule) {
        const value = await boundReport(id);
        const group = groups.find((entry) => entry.id === enableModule);
        if (
          group &&
          value.account?.status === 'active' &&
          value.account.disabledModules?.includes(group.id) &&
          !moduleGrant(group, value.account.scopes).missing.length
        )
          await saveAccess(id, group.id, true);
      }
    } finally {
      await refresh();
    }
  }
  async function refresh() {
    await Promise.all(
      ['feishu-plugin-permissions', 'connections-view', 'agent-connector-accounts'].map((key) =>
        client.invalidateQueries({ queryKey: [key] })
      )
    );
  }
  async function boundReport(id: string) {
    const value = await client.fetchQuery({ ...reportOptions(id), staleTime: 0 });
    if (
      !live.current ||
      value.selectedId !== id ||
      !value.account ||
      !value.identities.some((row) => row.id === id && row.kind === 'user')
    )
      throw Error(copy('无法确认原账号，请刷新后重试。'));
    return value;
  }
  async function authorize(id: string, group?: PermissionGroup) {
    if (busy || consent || renew) return;
    setBusy(true);
    setError('');
    try {
      let value = await boundReport(id);
      const missingFor = (report: FeishuPermissionReport) =>
        group
          ? moduleGrant(group, report.account?.status === 'active' ? report.account.scopes : [])
              .missing
          : [];
      let scopes = missingFor(value);
      if ((!group || scopes.length) && value.legacyConnectionId === id && !isLocalOwner(user)) {
        await migrateLegacyConnection(id);
        value = await boundReport(id);
        scopes = missingFor(value);
      }
      if (group && !scopes.length) {
        browser.current?.cancel();
        if (value.account?.disabledModules?.includes(group.id))
          await saveAccess(id, group.id, true);
        await refresh();
        return;
      }
      const restore =
        group && value.account?.disabledModules?.includes(group.id)
          ? { enableModule: group.id }
          : {};
      if (value.legacyConnectionId === id && isLocalOwner(user)) {
        const legacy = { id, label: value.account!.label, requestedScopes: scopes, ...restore };
        if (group) {
          const result = await apiCommand<{ authorizeUrl: string }>('/api/v1/connectors/feishu', {
            action: 'authorize',
            connectionId: id,
            requestedScopes: scopes
          });
          if (!live.current) return;
          const authorizeUrl = feishuAuthorizationUrl(result.authorizeUrl);
          browser.current?.navigate(authorizeUrl);
          setRenew({ ...legacy, authorizeUrl });
        } else setRenew(legacy);
        return;
      }
      const binding = value.userBinding;
      if (binding?.connectionId !== id || binding.authMethod === 'client-credentials')
        throw Error(copy('无法确认原账号，请刷新后重试。'));
      setConsent({
        ...restore,
        title: group?.title ?? '重新连接',
        name: value.account!.label,
        connectionId: id,
        appId: binding.appId,
        method: binding.authMethod,
        scopes: [...new Set([...scopes, 'offline_access'])]
      });
    } catch (cause) {
      browser.current?.cancel();
      if (live.current)
        setError(cause instanceof Error ? cause.message : copy('授权失败，请重试。'));
    } finally {
      if (live.current) setBusy(false);
    }
  }
  async function disconnect(id: string) {
    const value = await boundReport(id);
    if (value.legacyConnectionId === id)
      await apiCommand('/api/v1/connectors/feishu', { action: 'disconnect', connectionId: id });
    else if (value.userBinding?.connectionId === id) await disconnectConnection(id);
    else throw Error(copy('无法确认原账号，请刷新后重试。'));
    await refresh();
  }
  const buttonText = accounts.length ? '连接另一个账号' : '去认证';
  function closeConsent() {
    browser.current?.cancel();
    browser.current = null;
    setConsent(undefined);
    setRegistering(false);
  }
  return (
    <>
      <PluginConnectionSection title={copy('账号认证')} label={copy('飞书账号')}>
        {!installationId ? (
          <PluginConnectionMessage>{copy('启用插件后可连接账号。')}</PluginConnectionMessage>
        ) : list.isPending && list.isFetching ? (
          <PluginConnectionMessage loading>{copy('正在读取账号状态')}</PluginConnectionMessage>
        ) : list.isError || list.isPending ? (
          <PluginConnectionMessage
            error
            action={
              <Button
                variant="outlined"
                loading={list.isFetching}
                onClick={() => void list.refetch()}
              >
                {copy('重试')}
              </Button>
            }
          >
            {copy('无法读取账号状态')}
          </PluginConnectionMessage>
        ) : (
          <>
            {accounts.map((row) => {
              const label =
                accounts.filter((a) => a.label === row.label).length > 1
                  ? [row.label, row.tenantKey, row.id.slice(-8)].filter(Boolean).join(' · ')
                  : row.label;
              const expired =
                row.status === 'expired' ||
                (list.data.selectedId === row.id && list.data.account?.status === 'expired');
              const active =
                row.status === 'active' ||
                (row.id === list.data.selectedId && list.data.account?.status === 'active');
              return (
                <PluginAccountRow
                  key={row.id}
                  name={label}
                  status={
                    expired ? copy('认证已过期') : active ? copy('已认证 · 网页授权') : undefined
                  }
                >
                  {expired && (
                    <Button
                      color="primary"
                      disabled={busy || !!consent || !!renew}
                      onClick={() => void authorize(row.id)}
                    >
                      {copy('重新连接')}
                    </Button>
                  )}
                  <ConfirmActionButton
                    confirmTitle={copy('断开「{{name}}」的连接？', { name: label })}
                    confirmLabel={copy('断开连接')}
                    confirmContent={copy(
                      '断开后，KeeCo 将停止通过这个账号访问服务。你可以随时重新连接。'
                    )}
                    onConfirm={() => disconnect(row.id)}
                    renderTrigger={(confirm) => (
                      <Dropdown
                        trigger={['click']}
                        menu={{
                          items: [
                            {
                              key: 'renew',
                              label: copy('重新连接'),
                              disabled: busy || !!consent || !!renew,
                              onClick: () => void authorize(row.id)
                            },
                            {
                              key: 'disconnect',
                              label: copy('断开连接'),
                              danger: true,
                              onClick: confirm
                            }
                          ]
                        }}
                      >
                        <IconButton
                          label={copy('{{v0}}的更多操作', { v0: label })}
                          aria-haspopup="menu"
                          icon={<Ellipsis size={18} />}
                        />
                      </Dropdown>
                    )}
                  />
                </PluginAccountRow>
              );
            })}
            {consent ? (
              <div
                ref={authPanel}
                tabIndex={-1}
                className="plugin-account-auth-flow"
                role="group"
                aria-label={
                  consent.name ? copy(consent.title) + ' · ' + consent.name : copy(consent.title)
                }
              >
                {registering && installationId ? (
                  <FeishuWebRegistration
                    installationId={installationId}
                    authorizationWindow={browser.current}
                    onCancel={closeConsent}
                    onReady={(appId) => {
                      setConsent({ ...consent, appId });
                      setRegistering(false);
                    }}
                  />
                ) : (
                  <GenericConnectionDialog
                    autoOpenAuthorization
                    authorizationWindow={browser.current}
                    renderBrowserStep={(url, userCode) => (
                      <FeishuAuthorizationStatus
                        message={
                          userCode
                            ? copy('请在飞书网页上完成授权。如需验证码，请输入 {{code}}。', {
                                code: userCode
                              })
                            : copy(url ? '请在飞书网页上完成账号授权。' : '正在发起授权…')
                        }
                        url={url}
                        onCancel={closeConsent}
                      />
                    )}
                    allowAppSetup={false}
                    onAppMissing={() => setRegistering(true)}
                    open
                    contentOnly
                    allowedAuthMethods={browserAuthMethods}
                    providerId="feishu"
                    authMethod={consent.method}
                    {...(consent.appId && { appId: consent.appId })}
                    {...(consent.connectionId && { connectionId: consent.connectionId })}
                    requestedScopes={consent.scopes}
                    includeGrantedScopes={!!consent.connectionId}
                    returnToKind="plugin-detail"
                    onClose={closeConsent}
                    onConnected={(row) => {
                      if (!live.current) return;
                      browser.current?.cancel();
                      returnToDesktopAfterAuthorization();
                      setSelectedId(row.connectionId);
                      void afterConsent(
                        row.connectionId,
                        !consent.connectionId || row.connectionId === consent.connectionId
                          ? consent.enableModule
                          : undefined
                      )
                        .catch((cause: unknown) => {
                          if (live.current)
                            setError(
                              cause instanceof Error ? cause.message : copy('保存失败，请重试。')
                            );
                        })
                        .finally(() => {
                          if (live.current)
                            setConsent((current) => (current === consent ? undefined : current));
                        });
                    }}
                  />
                )}
              </div>
            ) : (
              <ConnectAccountRow
                prompt={!accounts.length}
                label={copy(buttonText)}
                disabled={busy || !!renew}
                onConnect={() => {
                  browser.current = null;
                  setError('');
                  setConsent({
                    title: '飞书账号',
                    method: 'device-code',
                    scopes: ['offline_access']
                  });
                }}
              />
            )}
          </>
        )}
      </PluginConnectionSection>
      {error && !modalOpen && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
      {groups.length > 0 && (
        <section className="feishu-permission-section" aria-label={copy('访问权限')}>
          {accounts.length > 1 && (
            <Select
              disabled={busy || !!consent || !!renew}
              aria-label={copy('选择飞书账号')}
              placeholder={copy('选择飞书账号')}
              value={selected?.id}
              options={accounts.map((row) => ({
                value: row.id,
                label:
                  accounts.filter((a) => a.label === row.label).length > 1
                    ? row.label + ' · ' + row.id.slice(-8)
                    : row.label
              }))}
              onChange={(id) => {
                setSelectedId(id);
                setError('');
              }}
            />
          )}
          {legacyCalendarAccount && (
            <p>
              {copy(
                '此账号使用旧版日历连接。要在会话中读写文档和浏览知识库，请选择账号列表底部的加号并完成飞书授权。'
              )}
            </p>
          )}
          {selected && scoped.isError && selected.id !== list.data?.selectedId && (
            <LoadFailure title={copy('无法读取授权状态')} onRetry={scoped.refetch} />
          )}
          <ul className="feishu-account-permissions">
            {groups.map((group) => {
              const { approved, missing } = moduleGrant(
                group,
                account?.status === 'active' ? account.scopes : []
              );
              const total = group.entries.length;
              const locallyDisabled = account?.disabledModules?.includes(group.id) === true;
              const checked = !locallyDisabled && approved === total;
              const summary = listFormat.format(group.entries.map((entry) => entry.title));
              const summaryId = descriptionId + group.id;
              return (
                <li key={group.id}>
                  <div>
                    <strong>{group.title}</strong>
                    <p id={summaryId}>
                      {summary}
                      {locallyDisabled && ' · ' + copy('已在 KeeCo 停用')}
                      {!locallyDisabled &&
                        approved > 0 &&
                        !checked &&
                        ' · ' + copy('已授权 {{count}}/{{total}} 项', { count: approved, total })}
                    </p>
                  </div>
                  <Switch
                    aria-label={group.title}
                    aria-describedby={summaryId}
                    checked={checked}
                    disabled={
                      busy ||
                      !!consent ||
                      !!renew ||
                      !installationId ||
                      !list.isSuccess ||
                      (accounts.length > 0 &&
                        (!selected ||
                          !account ||
                          (selected.id !== list.data?.selectedId && scoped.isError))) ||
                      group.entries.some((entry) => !entry.scopes.length)
                    }
                    onChange={(enabled) => {
                      if (!enabled) {
                        setError('');
                        if (selected) setDisableTarget({ connectionId: selected.id, group });
                        return;
                      }
                      browser.current = missing.length ? reserveAuthorizationWindow() : null;
                      setError('');
                      if (selected) void authorize(selected.id, group);
                      else
                        setConsent({
                          title: group.title,
                          enableModule: group.id,
                          method: 'device-code',
                          scopes: [...missing, 'offline_access']
                        });
                    }}
                  />
                  <IconButton
                    label={copy('查看{{v0}}详情', { v0: group.title })}
                    icon={<ChevronRight size={18} aria-hidden />}
                    aria-haspopup="dialog"
                    onClick={() => setDetailGroupId(group.id)}
                  />
                </li>
              );
            })}
          </ul>
          <Drawer
            title={<h2 className="feishu-permission-title">{detailGroup?.title}</h2>}
            aria-label={detailGroup?.title}
            placement="right"
            closable={{ placement: 'end' }}
            open={!!detailGroup}
            onClose={() => setDetailGroupId(undefined)}
            destroyOnHidden
          >
            {detailGroup && (
              <dl className="feishu-permission-operations">
                {detailGroup.entries.map((operation) => (
                  <div key={operation.id}>
                    <dt>{operation.title}</dt>
                    <dd>{operation.description}</dd>
                  </div>
                ))}
              </dl>
            )}
          </Drawer>
          <Modal
            title={copy('在 KeeCo 中停用{{name}}？', { name: disableTarget?.group.title ?? '' })}
            open={modalOpen}
            overlaySize="compact"
            destroyOnHidden
            okText={copy('仅在 KeeCo 停用')}
            cancelText={copy('取消')}
            confirmLoading={busy}
            cancelButtonProps={{ disabled: busy }}
            closable={!busy}
            onOk={() => void confirmDisable()}
            onCancel={() => {
              if (!busy) {
                setDisableTarget(undefined);
                setError('');
              }
            }}
          >
            <StatusNotice as="p" tone="warning">
              {copy(
                '停用后，KeeCo 和智能体将无法通过「{{account}}」使用此模块。飞书端保留原授权，其他模块的设置不受影响。',
                { account: selected?.label ?? '' }
              )}
            </StatusNotice>
            {error && (
              <StatusNotice as="p" tone="error" role="alert">
                {error}
              </StatusNotice>
            )}
          </Modal>
        </section>
      )}
      {renew && (
        <FeishuConnectionDialog
          open
          returnAfterAuthorization
          renewAccount={renew}
          assertActive={() => {
            if (!live.current) throw Error(copy('当前身份已变化，请重新打开插件。'));
          }}
          onConnected={(id) => {
            if (id === renew.id) returnToDesktopAfterAuthorization();
            return afterConsent(renew.id, id === renew.id ? renew.enableModule : undefined);
          }}
          onClose={() => setRenew(undefined)}
          onSelectCalendar={async () => {}}
        />
      )}
    </>
  );
}

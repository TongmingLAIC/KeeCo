import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  ConnectAccountRow,
  PluginConnectionSection
} from '@keeco/components/advanced/market/PluginAccountRow';
import { SettingsSection } from '@keeco/components/advanced/PageSkeletons';
import { Button, Input, PrimaryActionButton, Select, Switch } from '@keeco/components/basic';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { ChoiceInput } from '@keeco/components/basic/SpecialFields';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { pluginStatusLabels } from '@keeco/shared/pluginUI/pluginStatusLabels';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, RotateCw, Trash2 } from 'lucide-react';
import { useContext, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { apiCommand, apiGet } from '../../shared/api/client';
import { useAuth } from '../../shared/auth';
import {
  standardPluginActionFailure,
  standardPluginFailure
} from '../plugins/catalog/standardFailure';
import { ClientPluginFailuresContext } from '../plugins/clientStatus';
import {
  refreshPluginInstallations,
  removablePlugin,
  revokePluginInstallation
} from './pluginInstallationActions';
import { RevokeMcpApproval } from './RevokeMcpApproval';
import './StandardPluginManagement.css';

import type {
  ManagedMcpApproval as Approval,
  CatalogConnectionPresentation,
  ManagedMcpComponent as Component,
  ManagedPluginSnapshot as Snapshot
} from '@keeco/shared/pluginUI/catalogManagement';
import { catalogMcpPresentation } from '../plugins/catalog/managementContributions';
export type {
  ManagedMcpApproval,
  ManagedMcpComponent,
  ManagedPluginSnapshot
} from '@keeco/shared/pluginUI/catalogManagement';

export function useManagedInstallation(
  packageKey: string,
  installationId?: string,
  digest?: string
) {
  const { user } = useAuth();
  const key = ['standard-plugin-management', authSubjectId(user), user?.tenantId, packageKey];
  return useQuery({
    enabled: Boolean(packageKey),
    queryKey: key,
    queryFn: async ({ signal }) => {
      const installations = await apiGet<Snapshot[]>('/api/v1/standard-plugins/installations', {
        signal
      });
      return {
        installations: installations.filter(
          (row) =>
            row.revision.packageKey === packageKey &&
            row.installation.observedState !== 'tombstoned'
        )
      };
    },
    select: (result) => ({
      installations: result.installations.filter(
        (row) =>
          (!installationId || row.installation.id === installationId) &&
          (!digest || row.revision.digest === digest)
      )
    }),
    refetchInterval: (query) =>
      query.state.status !== 'error' &&
      query.state.data?.installations.some((row) =>
        ['activating', 'releasing'].includes(row.control?.phase ?? '')
      )
        ? 1500
        : false,
    retry: false
  });
}

/** The same installation and approval controls are used on every host. */
export function StandardPluginManagement({
  packageKey,
  packageId,
  updateAvailable = false,
  installationId,
  componentId,
  digest,
  connectionOnly: singleConnection = false,
  registrySettings,
  connectionPresentation,
  enablePrompt,
  unavailableDigest,
  headerActions,
  showConnectionEditors = true,
  hideRemove = false,
  hideToggle = false
}: {
  packageKey: string;
  packageId?: string | undefined;
  updateAvailable?: boolean;
  installationId?: string;
  componentId?: string;
  digest?: string;
  connectionOnly?: boolean;
  registrySettings?: { publisher?: string | undefined };
  connectionPresentation?: CatalogConnectionPresentation | undefined;
  enablePrompt?: { title: string; label: string; description: string } | undefined;
  unavailableDigest?: string;
  headerActions?: HTMLElement | null;
  showConnectionEditors?: boolean;
  /** The capability pages and settings list own the enable switch. */
  hideToggle?: boolean;
  hideRemove?: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { user } = useAuth();
  const clientFailures = useContext(ClientPluginFailuresContext);
  const client = useQueryClient();
  const key = ['standard-plugin-management', authSubjectId(user), user?.tenantId, packageKey];
  const state = useManagedInstallation(packageKey, installationId, digest);
  const approvals = useQuery({
    queryKey: [...key, 'approvals', connectionPresentation?.key],
    queryFn: ({ signal }) =>
      apiGet<{ data: Approval[] }>('/api/v1/mcp/approvals', {
        signal,
        ...(connectionPresentation?.ownApprovals ? { query: { scope: 'own' } } : {})
      }),
    enabled: Boolean(
      (showConnectionEditors || singleConnection || connectionPresentation || registrySettings) &&
      state.data?.installations.some((row) =>
        row.revision.components.some((component) => component.kind === 'mcp-server')
      )
    ),
    retry: false
  });
  const [error, setError] = useState<{ id: string; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = () =>
    refreshPluginInstallations(client, key, connectionPresentation?.refreshKeys);
  const action = async (
    row: Snapshot,
    kind: 'enable' | 'disable' | 'recover' | 'upgrade' | 'revoke'
  ) => {
    if (busy || state.isError) return;
    setBusy(true);
    setError(null);
    try {
      if (kind === 'revoke') {
        await revokePluginInstallation(row);
        return;
      }
      const approveCode =
        kind === 'enable' &&
        !row.codeApproved &&
        row.revision.components.some((component) =>
          ['bundle-host', 'client-module'].includes(component.kind)
        );
      await apiCommand(`/api/v1/standard-plugins/installations/${row.installation.id}/${kind}`, {
        expectedControlVersion: row.installation.controlVersion,
        ...(approveCode ? { approvedDigest: row.revision.digest } : {}),
        ...(kind === 'upgrade' ? { targetPackageId: packageId } : {})
      });
    } catch (cause) {
      setError({ id: row.installation.id, message: standardPluginActionFailure(cause) });
      if (kind === 'revoke') throw cause;
    } finally {
      try {
        await refresh();
      } finally {
        setBusy(false);
      }
    }
  };
  const inHeader = headerActions !== undefined;
  if (state.isPending && inHeader) return null;
  if (state.isPending)
    return (
      <StatusNotice as="p" tone="loading" role="status">
        {interfaceCopy('正在读取插件安装…')}
      </StatusNotice>
    );
  if (state.isError && !state.data)
    return (
      <LoadFailure title={interfaceCopy('无法读取插件管理。')} onRetry={state.refetch} />
    );
  const connectionOnly =
    singleConnection &&
    state.data.installations.every(
      ({ revision }) =>
        revision.components.length === 1 && revision.components[0]?.kind === 'mcp-server'
    );
  if (!state.data.installations.length)
    return (
      <StatusNotice as="p" tone={digest ? 'info' : connectionOnly ? 'info' : 'warning'}>
        {interfaceCopy(
          digest ? '找不到此资源' : connectionOnly ? 'MCP 服务已移除' : '尚未安装此插件'
        )}
      </StatusNotice>
    );
  const Container = inHeader ? 'div' : 'section';
  return (
    <Container
      className={inHeader ? 'plugin-install-feedback' : 'standard-plugin-management'}
      aria-label={inHeader ? undefined : interfaceCopy('插件安装管理')}
    >
      {!inHeader &&
        !enablePrompt &&
        !connectionPresentation &&
        !connectionOnly &&
        !registrySettings && (
          <h2>
            {state.data.installations.some((row) =>
              row.revision.components.some((c) => c.kind === 'mcp-server')
            )
              ? interfaceCopy('安装与连接')
              : interfaceCopy('安装与启停')}
          </h2>
        )}
      {state.isError && (
        <StatusNotice as="p" tone="warning" role="alert">
          {interfaceCopy('无法确认最新安装状态。已有内容已保留，请刷新后继续。')}{' '}
          <Button type="text" onClick={() => void state.refetch()}>
            {interfaceCopy('刷新')}
          </Button>
        </StatusNotice>
      )}
      {state.data.installations
        .filter((row) => row.installation.observedState !== 'tombstoned')
        .map((row) => {
          const active = ['active', 'partially_active'].includes(row.installation.observedState);
          const transitioning = !!row.control && row.control.phase !== 'idle';
          const failed =
            !!row.control && ['activation_failed', 'release_failed'].includes(row.control.phase);
          // A completed disable retains the previous activation receipts for recovery and audit.
          const componentFailures =
            row.installation.observedState === 'installed_disabled' && row.control?.phase === 'idle'
              ? []
              : (row.control?.acquisitions?.filter((item) => item.failure) ?? []);
          const approved = row.revision.components
            .filter((c) => c.kind === 'mcp-server')
            .every((c) =>
              approvals.data?.data.some(
                (a) =>
                  a.installationId === row.installation.id &&
                  a.componentId === c.id &&
                  a.packageDigest === row.revision.digest &&
                  a.status === 'approved'
              )
            );
          const failure =
            error?.id === row.installation.id
              ? error.message
              : row.installation.lastError
                ? standardPluginFailure(row.installation.lastError)
                : null;
          const currentApproval = (component: Component) =>
            approvals.data?.data.find(
              (grant) =>
                grant.installationId === row.installation.id &&
                grant.componentId === component.id &&
                grant.packageDigest === row.revision.digest
            );
          const editor = (component: Component, compact = false) => {
            const approval = currentApproval(component);
            if (approvals.isError)
              return (
                <LoadFailure title={interfaceCopy('无法读取连接配置')} onRetry={approvals.refetch} />
              );
            if (approvals.isPending)
              return (
                <StatusNotice as="p" tone="loading" role="status" key={component.id}>
                  {interfaceCopy('正在读取连接配置…')}
                </StatusNotice>
              );
            return (
              <McpApprovalForm
                key={`${component.id}:${approval?.revision ?? 0}`}
                component={component}
                snapshot={row}
                approval={approval}
                changed={async () => {
                  await refresh();
                  setError((current) => (current?.id === row.installation.id ? null : current));
                }}
                compact={compact}
                connectionOnly={connectionOnly}
              />
            );
          };
          const connectionView = connectionPresentation?.render({
            snapshot: row,
            componentId,
            approvalReady: approvals.isSuccess,
            currentApproval,
            editor,
            failures: componentFailures,
            describeFailure: standardPluginFailure,
            revoke: (component, approval) => (
              <RevokeMcpApproval
                grant={approval}
                name={component.name}
                disabled={busy || state.isError}
              />
            ),
            busy: busy || state.isError,
            actionError: error?.id === row.installation.id ? error.message : undefined,
            act: (kind) => action(row, kind)
          });
          if (connectionView) return connectionView;
          const removeLabel = interfaceCopy(
            connectionOnly ? '移除 MCP 服务' : inHeader ? '卸载' : '移除安装'
          );
          const remove = !hideRemove && removablePlugin(row) && (
            <ConfirmActionButton
              type={connectionOnly && !registrySettings ? 'primary' : inHeader ? 'default' : 'text'}
              variant={registrySettings || inHeader ? 'outlined' : undefined}
              icon={inHeader ? <Trash2 size={16} aria-hidden /> : undefined}
              aria-label={inHeader ? removeLabel : undefined}
              className={connectionOnly ? 'mcp-remove-connector-button' : undefined}
              title={active ? interfaceCopy('请先停用插件，再卸载。') : removeLabel}
              disabled={busy || state.isError || active || transitioning}
              confirmTitle={removeLabel}
              confirmLabel={removeLabel}
              confirmContent={interfaceCopy(
                '此插件将不再可用于新任务。已有任务的执行绑定不会替换。'
              )}
              onConfirm={() => action(row, 'revoke')}
            >
              {inHeader ? undefined : removeLabel}
            </ConfirmActionButton>
          );
          const prompt =
            !hideToggle &&
            enablePrompt &&
            !active &&
            row.installation.observedState === 'installed_disabled' ? (
              <PluginConnectionSection title={enablePrompt.title}>
                <ConnectAccountRow
                  centered
                  label={enablePrompt.label}
                  hint={enablePrompt.description}
                  loading={busy}
                  disabled={
                    state.isError || transitioning || unavailableDigest === row.revision.digest
                  }
                  onConnect={() => void action(row, 'enable')}
                />
              </PluginConnectionSection>
            ) : null;
          const toggle =
            hideToggle || prompt ? null : (
              <Switch
                aria-label={interfaceCopy(connectionOnly ? '连接' : '启用插件')}
                checked={active}
                loading={busy}
                disabled={
                  state.isError ||
                  transitioning ||
                  (!active && unavailableDigest === row.revision.digest) ||
                  (connectionOnly && !active && (!approved || approvals.isError)) ||
                  (!active && row.installation.observedState !== 'installed_disabled')
                }
                onChange={(enabled) => void action(row, enabled ? 'enable' : 'disable')}
              />
            );
          const controls = (
            <>
              {registrySettings ? (
                <SettingsSection className="mcp-settings-section" title={interfaceCopy('运行状态')}>
                  <div className="mcp-runtime-setting">
                    <div>
                      <strong>{interfaceCopy(connectionOnly ? '连接服务' : '启用服务')}</strong>
                      <small>
                        {pluginStatusLabels[row.installation.observedState] ??
                          interfaceCopy('状态待确认')}
                      </small>
                    </div>
                    {toggle}
                  </div>
                </SettingsSection>
              ) : (
                toggle
              )}
              {(row.installation.observedState === 'failed' || transitioning) && (
                <Button
                  variant="outlined"
                  icon={<RotateCw size={16} aria-hidden />}
                  disabled={busy || state.isError}
                  onClick={() => void action(row, 'recover')}
                >
                  {interfaceCopy(connectionOnly ? '重试连接准备' : '恢复安装')}
                </Button>
              )}
              {!row.managedRevisionDigest &&
                packageId &&
                packageId !== row.installation.packageId && (
                  <>
                    <Button
                      variant="outlined"
                      icon={<Download size={16} aria-hidden />}
                      disabled={busy || state.isError || active || transitioning}
                      onClick={() => void action(row, 'upgrade')}
                    >
                      {interfaceCopy(updateAvailable ? '更新' : '切换到此版本')}
                    </Button>
                  </>
                )}
              {registrySettings && (
                <SettingsSection className="mcp-settings-section" title={interfaceCopy('安装信息')}>
                  <dl className="plugin-connection-facts">
                    <div>
                      <dt>{interfaceCopy('软件包')}</dt>
                      <dd>
                        <code>{row.revision.packageKey}</code>
                      </dd>
                    </div>
                    {registrySettings.publisher && (
                      <div>
                        <dt>{interfaceCopy('发布者')}</dt>
                        <dd>{registrySettings.publisher}</dd>
                      </div>
                    )}
                    <div>
                      <dt>{interfaceCopy('安装版本')}</dt>
                      <dd>{row.revision.originalVersion ?? row.revision.digest}</dd>
                    </div>
                  </dl>
                </SettingsSection>
              )}
              {registrySettings && remove ? (
                <section className="mcp-settings-section mcp-remove-section">
                  <div>
                    <h2>{removeLabel}</h2>
                    {active && <p>{interfaceCopy('请先停用插件，再卸载。')}</p>}
                  </div>
                  {remove}
                </section>
              ) : (
                (!inHeader || !active) && remove
              )}
            </>
          );
          return (
            <article key={row.installation.id}>
              {prompt}
              {!inHeader && !enablePrompt && !connectionOnly && !registrySettings && (
                <p>
                  {interfaceCopy('安装版本：')}
                  {row.revision.originalVersion ?? row.revision.digest} ·{' '}
                  {pluginStatusLabels[row.installation.observedState] ??
                    interfaceCopy('状态待确认')}
                </p>
              )}
              {failed && (
                <p>
                  {interfaceCopy(
                    connectionOnly
                      ? '重试会清理未完成的操作，之后可重新连接。'
                      : '恢复安装会清理未完成的操作，不会自动启用插件。'
                  )}
                </p>
              )}
              {!row.managedRevisionDigest &&
                packageId &&
                packageId !== row.installation.packageId &&
                active && <p>{interfaceCopy('切换版本前请先停用，再核对新版本的连接设置。')}</p>}
              {failure && (
                <StatusNotice as="p" tone="error" role="alert">
                  {failure}
                </StatusNotice>
              )}
              {clientFailures.has(row.installation.id) && (
                <StatusNotice as="p" tone="error" role="alert">
                  {interfaceCopy('此插件的界面未能加载。请刷新页面重试；宿主功能的状态单独显示。')}
                </StatusNotice>
              )}
              {componentFailures.map((item) => (
                <StatusNotice as="p" tone="error" key={item.componentId} role="status">
                  {
                    row.revision.components.find((component) => component.id === item.componentId)
                      ?.name
                  }
                  {': '}
                  {standardPluginFailure(item.failure!)}
                </StatusNotice>
              ))}
              {inHeader
                ? headerActions &&
                  createPortal(
                    <div className="plugin-header-install-actions">
                      {state.data.installations.length > 1 && (
                        <span>{row.revision.originalVersion ?? row.revision.digest}</span>
                      )}
                      {controls}
                    </div>,
                    headerActions
                  )
                : controls}
              {showConnectionEditors &&
                row.revision.components
                  .filter((c) => c.kind === 'mcp-server' && (!componentId || c.id === componentId))
                  .map((component) => editor(component))}
            </article>
          );
        })}
    </Container>
  );
}

function McpApprovalForm({
  component,
  snapshot,
  approval,
  changed,
  connectionOnly = false,
  compact = false
}: {
  component: Component;
  snapshot: Snapshot;
  approval?: Approval | undefined;
  changed(): Promise<void>;
  compact?: boolean;
  connectionOnly?: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const active = ['active', 'partially_active'].includes(snapshot.installation.observedState);
  const config = component.descriptor.config;
  const stdio = config?.type === 'stdio' || !!config?.command;
  const endpoint = stdio ? '' : (config?.url ?? '');
  const [addresses, setAddresses] = useState(() => {
    if (approval) return approval.addresses.join(', ');
    try {
      const hostname = new URL(endpoint).hostname;
      if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname)) return hostname;
      if (hostname.startsWith('[') && hostname.endsWith(']')) return hostname.slice(1, -1);
    } catch {
      /* Invalid endpoints remain subject to the existing validation. */
    }
    return '';
  });
  const presentation = catalogMcpPresentation(snapshot.revision.packageKey, component.id);
  const [privateNetwork, setPrivateNetwork] = useState(approval?.allowPrivateNetwork ?? false);
  const [credential, setCredential] = useState('');
  const [method, setMethod] = useState(
    !stdio && approval?.status !== 'approved'
      ? (presentation?.defaultCredentialMethod ?? 'preserve')
      : 'preserve'
  );
  const [headerName, setHeaderName] = useState('X-API-Key');
  const methodLabels = {
    none: interfaceCopy('无凭据'),
    bearer: 'Bearer Token',
    headers: interfaceCopy('请求头凭据'),
    environment: interfaceCopy('环境变量')
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const list = (value: string) =>
    value
      .split(/[,，\n]/)
      .map((part) => part.trim())
      .filter(Boolean);
  const requiresAddresses = !stdio && !list(addresses).length;
  const addressHintId = useId();
  const run = async (kind: 'approve' | 'resolve') => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (kind === 'resolve') {
        const result = await apiCommand<{ data: { addresses: string[] } }>(
          '/api/v1/mcp/endpoint-addresses',
          { url: endpoint }
        );
        setAddresses(result.data.addresses.join(', '));
        return;
      }
      const identity = {
        installationId: snapshot.installation.id,
        componentId: component.id,
        packageDigest: snapshot.revision.digest,
        expectedRevision: approval?.revision ?? null
      };
      if (['bearer', 'api-key', 'custom'].includes(method) && !credential.trim())
        throw new Error('Missing credential');
      if (method === 'api-key' && !/^[!#$%&'*+.^_`|~0-9a-zA-Z-]+$/.test(headerName))
        throw new Error('Invalid header name');
      const values: unknown =
        method === 'bearer'
          ? {
              Authorization:
                'Bearer ' +
                credential
                  .trim()
                  .replace(/^Bearer\s+/i, '')
                  .trim()
            }
          : method === 'api-key'
            ? { [headerName]: credential.trim() }
            : method === 'none' || method === 'preserve'
              ? {}
              : credential
                ? JSON.parse(credential)
                : {};
      if (
        !values ||
        typeof values !== 'object' ||
        Array.isArray(values) ||
        Object.values(values).some((v) => typeof v !== 'string')
      )
        throw new Error('Invalid credentials');
      await apiCommand('/api/v1/mcp/approvals', {
        ...identity,
        url: endpoint,
        addresses: stdio ? [] : list(addresses),
        allowPrivateNetwork: stdio ? false : privateNetwork,
        profile: 'auto',
        headers: stdio ? {} : values,
        ...(stdio ? { environment: values } : {}),
        ...(method === 'preserve' && approval?.status === 'approved'
          ? { preserveCredentials: true }
          : {})
      });
      setCredential('');
      setMethod('preserve');
      await changed();
    } catch {
      setError(
        kind === 'resolve'
          ? '无法解析服务地址，请检查域名或手动填写 IP。'
          : '连接配置未保存，请核对地址、IP 和凭据格式。'
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <section
      className="mcp-connection-form"
      aria-label={interfaceCopy('MCP 连接 {{v0}}', { v0: component.name })}
    >
      {!compact && (
        <>
          {!connectionOnly && <h2>{component.name}</h2>}
          {presentation?.tools?.({ active, approval })}
          {!presentation?.tools && !!approval?.tools.length && (
            <ul aria-label={interfaceCopy('服务提供的工具')}>
              {approval.tools.map((name) => (
                <li key={name}>{name}</li>
              ))}
            </ul>
          )}
          <p>
            {approval?.status === 'approved'
              ? interfaceCopy('已配置连接')
              : interfaceCopy('连接未配置')}
          </p>
          <p>
            {stdio
              ? interfaceCopy('宿主程序：{{v0}}（仅可使用宿主明确批准的程序）', {
                  v0: config?.executableId ?? config?.command ?? ''
                })
              : interfaceCopy('服务地址：{{v0}}', { v0: endpoint })}
          </p>
          {stdio && config?.command && (
            <p>
              {interfaceCopy('参数：')}
              {config.args?.map((value) => JSON.stringify(value)).join(' ') || interfaceCopy('无')}
              <br />
              {interfaceCopy('工作目录：')}
              {config.cwd ?? '${PLUGIN_ROOT}'}
              <br />
              {interfaceCopy('启用后将以当前系统账号运行该版本的插件程序；插件数据在升级后保留。')}
            </p>
          )}
          {!connectionOnly && (
            <dl className="plugin-connection-facts">
              <div>
                <dt>{interfaceCopy('可配置的凭据方式')}</dt>
                <dd>
                  {stdio
                    ? interfaceCopy('环境变量')
                    : interfaceCopy('Bearer Token、API Key、自定义请求头')}
                </dd>
              </div>
              <div>
                <dt>{interfaceCopy('使用的凭据方式')}</dt>
                <dd>
                  {approval?.status !== 'approved'
                    ? interfaceCopy('连接未配置')
                    : approval.credentialMethod
                      ? methodLabels[approval.credentialMethod]
                      : interfaceCopy('旧授权未记录凭据方式')}
                </dd>
              </div>
            </dl>
          )}
        </>
      )}
      <section className="plugin-connection-editor" aria-label={interfaceCopy('配置连接')}>
        {!compact && <h3>{interfaceCopy('连接设置')}</h3>}
        {approval?.connectionInfo ? (
          <dl className="plugin-connection-facts" aria-label={interfaceCopy('最近成功连接')}>
            <div>
              <dt>{interfaceCopy('实际协议版本')}</dt>
              <dd>{approval.connectionInfo.protocolVersion}</dd>
            </div>
            <div>
              <dt>{interfaceCopy('服务名称')}</dt>
              <dd>{approval.connectionInfo.server.name}</dd>
            </div>
            <div>
              <dt>{interfaceCopy('服务版本')}</dt>
              <dd>{approval.connectionInfo.server.version}</dd>
            </div>
            <div>
              <dt>{interfaceCopy('最近成功连接')}</dt>
              <dd>
                <time dateTime={approval.connectionInfo.connectedAt}>
                  {new Date(approval.connectionInfo.connectedAt).toLocaleString(interfaceLanguage)}
                </time>
              </dd>
            </div>
          </dl>
        ) : (
          <p>{interfaceCopy('尚无成功连接记录，实际协议版本将在连接成功后显示。')}</p>
        )}
        <fieldset disabled={busy || active}>
          {!stdio && (
            <>
              <label>
                {interfaceCopy('允许的 IP 地址')}
                <Input
                  aria-label={interfaceCopy('{{v0}} 允许的 IP 地址', { v0: component.name })}
                  aria-describedby={requiresAddresses ? addressHintId : undefined}
                  value={addresses}
                  onChange={(e) => setAddresses(e.target.value)}
                  disabled={busy}
                />
              </label>
              <Button
                type={!compact && connectionOnly ? 'primary' : undefined}
                variant={compact || !connectionOnly ? 'outlined' : undefined}
                disabled={busy}
                onClick={() => void run('resolve')}
              >
                {interfaceCopy('解析地址')}
              </Button>
              <ChoiceInput
                className="mcp-network-toggle"
                checked={privateNetwork}
                disabled={busy || active}
                onChange={(event) => setPrivateNetwork(event.target.checked)}
              >
                {interfaceCopy('允许访问私有网络')}
              </ChoiceInput>
            </>
          )}
          <label>
            {interfaceCopy('凭据方式')}
            <Select
              aria-label={interfaceCopy('{{v0}} 凭据方式', { v0: component.name })}
              value={method}
              disabled={busy || active}
              onChange={(value) => {
                setMethod(value);
                setCredential('');
              }}
              options={[
                {
                  value: 'preserve',
                  label:
                    approval?.status === 'approved'
                      ? interfaceCopy('保留已保存凭据')
                      : interfaceCopy('不提供凭据')
                },
                ...(stdio
                  ? [{ value: 'custom', label: interfaceCopy('环境变量（JSON）') }]
                  : [
                      { value: 'bearer', label: 'Bearer Token' },
                      { value: 'api-key', label: 'API Key' },
                      { value: 'custom', label: interfaceCopy('自定义请求头（JSON）') }
                    ]),
                ...(approval?.status === 'approved'
                  ? [{ value: 'none', label: interfaceCopy('清除凭据') }]
                  : [])
              ]}
            />
          </label>
          {method === 'api-key' && (
            <label>
              {interfaceCopy('请求头名称')}
              <Input
                aria-label={interfaceCopy('请求头名称')}
                value={headerName}
                onChange={(event) => setHeaderName(event.target.value)}
              />
            </label>
          )}
          {!['preserve', 'none'].includes(method) && (
            <label>
              {method === 'custom'
                ? stdio
                  ? interfaceCopy('程序环境变量（JSON）')
                  : interfaceCopy('出站请求头（JSON）')
                : method === 'bearer'
                  ? 'Token'
                  : 'API Key'}
              <Input.Password
                aria-label={interfaceCopy('{{v0}} 连接凭据', { v0: component.name })}
                value={credential}
                disabled={busy || active}
                autoComplete="off"
                onChange={(e) => setCredential(e.target.value)}
              />
            </label>
          )}
          {method === 'none' && (
            <StatusNotice as="p" tone="warning">
              {interfaceCopy('保存后将清除已保存的凭据，连接可能无法使用。')}
            </StatusNotice>
          )}
        </fieldset>
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {interfaceCopy(error)}
          </StatusNotice>
        )}
        {requiresAddresses && (
          <StatusNotice as="p" tone="info" id={addressHintId} role="status">
            {interfaceCopy('请先点击「解析地址」，或填写允许的 IP 地址，才能保存连接配置。')}
          </StatusNotice>
        )}
        {active && (
          <p>
            {interfaceCopy(
              connectionOnly ? '请先断开连接，再修改设置。' : '请先停用插件，再修改连接设置。'
            )}
          </p>
        )}
        <div className="mcp-connection-actions">
          <PrimaryActionButton
            disabled={busy || active || requiresAddresses}
            onClick={() => void run('approve')}
          >
            {interfaceCopy('保存连接配置')}
          </PrimaryActionButton>
          {approval?.status === 'approved' && (
            <RevokeMcpApproval grant={approval} name={component.name} disabled={busy} />
          )}
        </div>
      </section>
    </section>
  );
}

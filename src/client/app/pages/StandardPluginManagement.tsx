import { ContentState } from '@keeco/components/basic/ContentState';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  ConnectAccountRow,
  PluginConnectionSection
} from '@keeco/components/advanced/market/PluginAccountRow';
import { SettingsSection } from '@keeco/components/advanced/PageSkeletons';
import { Button, MultilineInput, PrimaryActionButton, Switch } from '@keeco/components/basic';
import { ChoiceInput } from '@keeco/components/basic/SpecialFields';
import {
  parseMcpRegistrationDocument,
  type McpRegistrationCredentialDraft,
  type McpRegistrationServer
} from '@keeco/contracts';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { pluginStatusLabels } from '@keeco/shared/pluginUI/pluginStatusLabels';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, RotateCw, Trash2 } from 'lucide-react';
import { Fragment, useId, useState, type ReactNode } from 'react';
import { PluginVersionSection } from '@keeco/components/advanced/market/PluginVersionSection';
import { PluginCatalogStatus } from './PluginCatalogStatus';
import { pluginControlFailed } from './pluginEnablement';
import { apiCommand, apiGet } from '../../shared/api/client';
import { ApiError, apiProblemCode } from '../../shared/api/errors';
import { useAuth } from '../../shared/auth';
import { PluginUninstallConfirmation } from './PluginUninstallConfirmation';
import {
  standardPluginActionFailure,
  standardPluginFailure
} from '../plugins/catalog/standardFailure';
import { PluginDependencyStatus } from './PluginDependencyStatus';
import { useInstallationOptions } from './standardPluginPackages';
import {
  refreshPluginInstallations,
  removablePlugin,
  upgradePluginInstallation,
  revokePluginInstallation
} from './pluginInstallationActions';
import { RevokeMcpApproval } from './RevokeMcpApproval';
import './StandardPluginManagement.css';
import {
  confirmModelServiceRemoval,
  reviewModelServiceEndpoints
} from '../model-services/modelServiceReview';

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
  return useQuery({
    ...useInstallationOptions(null, !!packageKey),
    select: (rows): { installations: Snapshot[] } => ({
      installations: rows.filter(
        (row) =>
          row.revision.packageKey === packageKey &&
          (!installationId || row.installation.id === installationId) &&
          (!digest || row.revision.digest === digest)
      )
    }),
    refetchInterval: (query) =>
      query.state.status !== 'error' &&
      query.state.data?.some(
        (row) =>
          row.revision.packageKey === packageKey &&
          ['activating', 'releasing'].includes(row.control?.phase ?? '')
      )
        ? 1500
        : false
  });
}

/** The same installation and approval controls are used on every host. */
export function StandardPluginManagement({
  packageKey,
  packageId,
  builtinTarget,
  updateAvailable = false,
  installationId,
  componentId,
  digest,
  connectionOnly: singleConnection = false,
  registrySettings,
  connectionPresentation,
  enablePrompt,
  unavailableDigest,
  catalog,
  showConnectionEditors = true,
  hideRemove = false,
  hideToggle = false,
  mcpCredentialDraft
}: {
  packageKey: string;
  packageId?: string | undefined;
  builtinTarget?: { key: string; digest: string };
  updateAvailable?: boolean;
  installationId?: string;
  componentId?: string;
  digest?: string;
  connectionOnly?: boolean;
  registrySettings?: { publisher?: string | undefined };
  connectionPresentation?: CatalogConnectionPresentation | undefined;
  enablePrompt?: { title: string; label: string; description: string } | undefined;
  unavailableDigest?: string;
  catalog?: {
    version: string | null;
    digest: string;
    status: ReactNode;
    actionFailure?: { message: string; installationId?: string } | undefined;
    onActionFailure: (issue?: { message: string; installationId: string }) => void;
    onBusyChange: (busy: boolean) => void;
    busy: boolean;
  };
  showConnectionEditors?: boolean;
  /** The capability pages and settings list own the enable switch. */
  hideToggle?: boolean;
  mcpCredentialDraft?: McpRegistrationCredentialDraft | undefined;
  hideRemove?: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { user } = useAuth();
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
  const [localError, setLocalError] = useState<{ installationId: string; message: string }>();
  const error = catalog ? catalog.actionFailure : localError;
  const setError = catalog?.onActionFailure ?? setLocalError;
  const [acting, setActing] = useState(false);
  const setBusy = catalog?.onBusyChange ?? setActing;
  const busy = acting || !!catalog?.busy;
  const refresh = () =>
    refreshPluginInstallations(client, key, connectionPresentation?.refreshKeys);
  const action = async (
    row: Snapshot,
    kind: 'enable' | 'disable' | 'recover' | 'reconnect' | 'upgrade' | 'revoke',
    removeLocalFiles = false
  ) => {
    if (busy || state.isError) return;
    if (
      (kind === 'disable' || kind === 'revoke' || kind === 'upgrade') &&
      row.installation.observedState !== 'installed_disabled' &&
      !(await confirmModelServiceRemoval(row.revision.components))
    )
      return;
    setBusy(true);
    setError(undefined);
    try {
      if (kind === 'revoke') {
        await revokePluginInstallation(row, removeLocalFiles);
        return;
      }
      if (kind === 'upgrade') {
        const target = builtinTarget ?? (packageId && { packageId, digest: catalog?.digest });
        if (target) await upgradePluginInstallation(row, target);
        return;
      }
      const approveCode =
        kind === 'enable' &&
        !row.codeApproved &&
        row.revision.components.some((component) =>
          ['bundle-host', 'client-module', 'model-service'].includes(component.kind)
        );
      if (
        approveCode &&
        row.revision.components.some(({ kind }) => kind === 'model-service') &&
        !(await reviewModelServiceEndpoints(row.revision.components))
      )
        return;
      const path = `/api/v1/standard-plugins/installations/${row.installation.id}`;
      const updated = await apiCommand<Snapshot['installation']>(
        `${path}/${kind === 'reconnect' ? 'recover' : kind}`,
        {
          expectedControlVersion: row.installation.controlVersion,
          ...(approveCode ? { approvedDigest: row.revision.digest } : {})
        }
      );
      if (kind === 'reconnect' && updated.observedState === 'installed_disabled')
        await apiCommand(`${path}/enable`, { expectedControlVersion: updated.controlVersion });
    } catch (cause) {
      setError({
        installationId: row.installation.id,
        message: standardPluginActionFailure(cause)
      });
      if (kind === 'revoke') throw cause;
    } finally {
      try {
        await refresh();
      } finally {
        setBusy(false);
      }
    }
  };
  if (state.isPending && catalog) return null;
  if (state.isPending) return <ContentState busy title={interfaceCopy('正在读取插件安装…')} />;
  if (state.isError && !state.data)
    return <LoadFailure title={interfaceCopy('无法读取插件管理。')} onRetry={state.refetch} />;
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
  const approvalStatus = !approvals.isEnabled ? null : approvals.isError ? (
    <LoadFailure title={interfaceCopy('无法读取连接配置')} onRetry={approvals.refetch} />
  ) : approvals.isPending ? (
    <ContentState busy title={interfaceCopy('正在读取连接配置…')} />
  ) : null;
  const Container = catalog ? Fragment : 'section';
  return (
    <Container
      {...(!catalog && {
        className: 'standard-plugin-management',
        'aria-label': interfaceCopy('插件安装管理')
      })}
    >
      {!catalog &&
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
        <StatusNotice
          as="div"
          tone="warning"
          role="alert"
          actions={
            <Button
              variant="outlined"
              icon={<RotateCw size={16} />}
              onClick={() => void state.refetch()}
            >
              {interfaceCopy('刷新')}
            </Button>
          }
        >
          {interfaceCopy('无法确认最新安装状态。已有内容已保留，请刷新后继续。')}
        </StatusNotice>
      )}
      {!connectionPresentation && approvalStatus}
      {state.data.installations
        .filter((row) => row.installation.observedState !== 'tombstoned')
        .map((row, index) => {
          const active = ['active', 'partially_active'].includes(row.installation.observedState);
          const transitioning = !!row.control && row.control.phase !== 'idle';
          const failed = pluginControlFailed(row.control?.phase);
          const needsRecovery = row.installation.observedState === 'failed' || failed;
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
          const reconnect =
            connectionOnly &&
            approved &&
            approvals.isSuccess &&
            row.installation.observedState === 'failed' &&
            (!transitioning || failed);
          const describeFailure = (reason: string) =>
            reason === 'connection_failed' &&
            connectionOnly &&
            row.revision.components[0]?.descriptor.config?.url
              ? interfaceCopy('未能连接 MCP 服务。请检查网络和 JSON 中的服务地址后重试。')
              : standardPluginFailure(reason);
          const actionFailure = (
            error?.installationId ? error.installationId === row.installation.id : index === 0
          )
            ? error?.message
            : undefined;
          const failure =
            actionFailure ||
            (row.installation.lastError && !componentFailures.length
              ? describeFailure(row.installation.lastError)
              : null);
          const currentApproval = (component: Component) =>
            approvals.data?.data.find(
              (grant) =>
                grant.installationId === row.installation.id &&
                grant.componentId === component.id &&
                grant.packageDigest === row.revision.digest
            );
          const editor = (component: Component, compact = false, readOnly = false) => {
            if (!approvals.isSuccess) return connectionPresentation ? approvalStatus : null;
            const approval = currentApproval(component);
            return (
              <McpApprovalForm
                key={`${row.revision.digest}:${component.id}:${approval?.revision ?? 0}`}
                component={component}
                snapshot={row}
                approval={approval}
                changed={async () => {
                  await refresh();
                  if (actionFailure) setError(undefined);
                }}
                compact={compact}
                connectionOnly={connectionOnly}
                readOnly={readOnly || (transitioning && !failed)}
                draft={
                  row.revision.packageId === mcpCredentialDraft?.packageId
                    ? mcpCredentialDraft
                    : undefined
                }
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
            describeFailure,
            revoke: (component, approval) => (
              <RevokeMcpApproval
                grant={approval}
                name={component.name}
                disabled={busy || state.isError}
              />
            ),
            busy: busy || state.isError,
            actionError: actionFailure,
            act: (kind) => action(row, kind)
          });
          if (connectionView)
            return (
              <Fragment key={row.installation.id}>
                <PluginDependencyStatus row={row} />
                {connectionView}
              </Fragment>
            );
          const removeLabel = interfaceCopy(
            connectionOnly ? '移除 MCP 服务' : catalog ? '卸载' : '移除安装'
          );
          const remove = !hideRemove && removablePlugin(row) && (
            <PluginUninstallConfirmation
              localFilesRemovable={Boolean(row.localFilesRemovable)}
              variant="outlined"
              icon={catalog ? <Trash2 size={16} aria-hidden /> : undefined}
              aria-label={catalog ? removeLabel : undefined}
              className={connectionOnly ? 'mcp-remove-connector-button' : undefined}
              title={active ? interfaceCopy('请先停用插件，再卸载。') : removeLabel}
              disabled={busy || state.isError || active || transitioning}
              confirmTitle={removeLabel}
              confirmLabel={removeLabel}
              confirmContent={interfaceCopy(
                '此插件将不再可用于新任务。已有任务的执行绑定不会替换。'
              )}
              describeError={(error) => standardPluginActionFailure(error)}
              onConfirm={(removeLocalFiles) => action(row, 'revoke', removeLocalFiles)}
            >
              {catalog ? undefined : removeLabel}
            </PluginUninstallConfirmation>
          );
          const prompt =
            !hideToggle &&
            enablePrompt &&
            !active &&
            row.installation.observedState === 'installed_disabled' ? (
              <PluginConnectionSection title={enablePrompt.title}>
                <ConnectAccountRow
                  prompt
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
            hideToggle || prompt || (catalog && needsRecovery) ? null : (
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
          const different = catalog && row.revision.digest !== catalog.digest;
          const sameVersion =
            different &&
            !updateAvailable &&
            catalog.version &&
            catalog.version === row.revision.originalVersion;
          const canSwitchVersion = builtinTarget
            ? row.revision.digest !== builtinTarget.digest &&
              row.revision.components.some((component) => component.kind === 'bundle-host')
            : packageId && packageId !== row.installation.packageId && (!catalog || different);
          const upgradeLabel = interfaceCopy(
            updateAvailable ? '更新' : sameVersion ? '更换安装包' : '切换到此版本'
          );
          const upgradeDisabled =
            busy ||
            state.isError ||
            transitioning ||
            (!active && row.installation.observedState !== 'installed_disabled') ||
            (!!unavailableDigest && unavailableDigest === catalog?.digest);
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
              {(needsRecovery || (!catalog && transitioning)) && (
                <Button
                  variant="outlined"
                  icon={<RotateCw size={16} aria-hidden />}
                  disabled={busy || state.isError}
                  onClick={() => void action(row, reconnect ? 'reconnect' : 'recover')}
                >
                  {interfaceCopy(
                    reconnect ? '重试连接' : connectionOnly ? '重试连接准备' : '恢复安装'
                  )}
                </Button>
              )}
              {canSwitchVersion &&
                !(catalog && (needsRecovery || transitioning)) &&
                (active && catalog ? (
                  <ConfirmActionButton
                    key={JSON.stringify([
                      row.installation.id,
                      row.installation.controlVersion,
                      catalog.digest
                    ])}
                    variant="outlined"
                    danger={false}
                    icon={<Download size={16} aria-hidden />}
                    disabled={upgradeDisabled}
                    confirmTitle={interfaceCopy('更换安装包并重新启用？')}
                    confirmContent={interfaceCopy(
                      '插件会暂时停用。更换完成后，KeeCo 会尝试启用新安装包。'
                    )}
                    confirmLabel={interfaceCopy('更换并启用')}
                    onConfirm={() => action(row, 'upgrade')}
                  >
                    {upgradeLabel}
                  </ConfirmActionButton>
                ) : (
                  <Button
                    variant="outlined"
                    icon={<Download size={16} aria-hidden />}
                    disabled={upgradeDisabled || active}
                    onClick={() => void action(row, 'upgrade')}
                  >
                    {upgradeLabel}
                  </Button>
                ))}
              {registrySettings && !connectionOnly && (
                <SettingsSection className="mcp-settings-section" title={interfaceCopy('安装信息')}>
                  <dl className="plugin-connection-facts">
                    {registrySettings.publisher && (
                      <div>
                        <dt>{interfaceCopy('发布者')}</dt>
                        <dd>{registrySettings.publisher}</dd>
                      </div>
                    )}
                    <div>
                      <dt>{interfaceCopy('安装版本')}</dt>
                      <dd>{row.revision.originalVersion ?? interfaceCopy('未声明版本')}</dd>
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
                (!catalog || !active) && remove
              )}
            </>
          );
          const connectionEditors =
            showConnectionEditors &&
            row.revision.components
              .filter((c) => c.kind === 'mcp-server' && (!componentId || c.id === componentId))
              .map((component) => editor(component));
          const feedback = (
            <>
              {needsRecovery && !reconnect && (
                <p>
                  {interfaceCopy(
                    connectionOnly
                      ? '重试会清理未完成的操作，之后可重新连接。'
                      : canSwitchVersion && catalog
                        ? '恢复安装会清理未完成的操作。恢复后插件会保持停用，可更换安装包。'
                        : '恢复安装会清理未完成的操作，不会自动启用插件。'
                  )}
                </p>
              )}
              {!catalog && canSwitchVersion && active && !needsRecovery && (
                <p>{interfaceCopy('切换版本前请先停用，再核对新版本的连接设置。')}</p>
              )}
              {failure && (
                <StatusNotice as="p" tone="error" role="alert">
                  {failure}
                </StatusNotice>
              )}
              <PluginDependencyStatus row={row} />
              {componentFailures
                .filter((item) => describeFailure(item.failure!) !== failure)
                .map((item) => (
                  <StatusNotice as="p" tone="error" key={item.componentId} role="status">
                    {!connectionOnly && (
                      <>
                        {
                          row.revision.components.find(
                            (component) => component.id === item.componentId
                          )?.name
                        }
                        {': '}
                      </>
                    )}
                    {describeFailure(item.failure!)}
                  </StatusNotice>
                ))}
            </>
          );
          if (catalog) {
            const multiple = state.data.installations.length > 1;
            const status = needsRecovery ? (
              <PluginCatalogStatus state="failed" label={interfaceCopy('安装需要恢复')} />
            ) : transitioning ? (
              <PluginCatalogStatus state={row.installation.observedState} />
            ) : sameVersion ? (
              <PluginCatalogStatus state="other-version" label={interfaceCopy('安装包有变化')} />
            ) : multiple ? (
              <PluginCatalogStatus
                state={
                  different
                    ? updateAvailable
                      ? 'update-available'
                      : 'other-version'
                    : row.installation.observedState
                }
              />
            ) : (
              catalog.status
            );
            if (
              !status &&
              !different &&
              !toggle &&
              !remove &&
              !failure &&
              !componentFailures.length &&
              !transitioning
            )
              return (
                <Fragment key={row.installation.id}>
                  {prompt}
                  {feedback}
                </Fragment>
              );
            return (
              <PluginVersionSection
                key={row.installation.id}
                version={catalog.version}
                installedVersion={row.revision.originalVersion}
                status={status}
                actions={controls}
              >
                {prompt}
                {feedback}
              </PluginVersionSection>
            );
          }
          return (
            <article key={row.installation.id}>
              {prompt}
              {!enablePrompt && !connectionOnly && !registrySettings && (
                <p>
                  {interfaceCopy('安装版本：')}
                  {row.revision.originalVersion ?? interfaceCopy('未声明版本')} ·{' '}
                  {pluginStatusLabels[row.installation.observedState] ??
                    interfaceCopy('状态待确认')}
                </p>
              )}
              {feedback}
              {connectionOnly && connectionEditors}
              {controls}
              {!connectionOnly && connectionEditors}
            </article>
          );
        })}
    </Container>
  );
}

function sameMcpTarget(declared: McpRegistrationServer, incoming: McpRegistrationServer) {
  if ('url' in declared && 'url' in incoming) {
    return (
      URL.parse(declared.url)?.href === URL.parse(incoming.url)?.href &&
      (declared.type === 'sse') === (incoming.type === 'sse')
    );
  }
  return (
    'command' in declared &&
    'command' in incoming &&
    declared.command === incoming.command &&
    JSON.stringify(declared.args ?? []) === JSON.stringify(incoming.args ?? [])
  );
}

function McpApprovalForm({
  component,
  snapshot,
  approval,
  changed,
  connectionOnly = false,
  compact = false,
  readOnly = false,
  draft
}: {
  component: Component;
  snapshot: Snapshot;
  approval?: Approval | undefined;
  changed(): Promise<void>;
  compact?: boolean;
  connectionOnly?: boolean;
  readOnly?: boolean;
  draft?: McpRegistrationCredentialDraft | undefined;
}) {
  const language = useInterfaceLanguage();
  const active = ['active', 'partially_active'].includes(snapshot.installation.observedState);
  const locked = active || readOnly;
  const config = component.descriptor.config;
  const command = config?.executableId ?? config?.command;
  const declared: McpRegistrationServer | null = command
    ? { type: 'stdio', command, ...(config?.args ? { args: config.args } : {}) }
    : config?.url
      ? { type: config.type === 'sse' ? 'sse' : 'streamableHttp', url: config.url }
      : null;
  const imported = declared && draft && sameMcpTarget(declared, draft.server) ? draft : undefined;
  const configured = approval?.status === 'approved';
  const registeredName = snapshot.revision.originalManifest?.description;
  const name =
    imported?.name ??
    (snapshot.standaloneMcp && typeof registeredName === 'string'
      ? registeredName
      : component.name);
  const document = (server: McpRegistrationServer) =>
    JSON.stringify({ mcpServers: { [name]: server } }, null, 2);
  const safeConfig = declared ? document(declared) : '';
  const [text, setText] = useState(() =>
    imported && !approval ? document(imported.server) : safeConfig
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [privateNetworkRequired, setPrivateNetworkRequired] = useState(false);
  const [privateNetworkConsent, setPrivateNetworkConsent] = useState(false);
  const hintId = useId();
  const presentation = catalogMcpPresentation(snapshot.revision.packageKey, component.id);

  async function save() {
    if (busy || locked || !declared) return;
    const input = parseMcpRegistrationDocument(text);
    if (!input) {
      setError('请输入包含 mcpServers 对象的有效 JSON。');
      return;
    }
    const direct = input.mcpServers[name];
    const matching = Object.values(input.mcpServers).filter((server) =>
      sameMcpTarget(declared, server)
    );
    const server =
      direct && sameMcpTarget(declared, direct)
        ? direct
        : matching.length === 1
          ? matching[0]
          : undefined;
    if (!server) {
      setError('JSON 中需要包含此连接的原服务配置。更换服务地址或程序请重新导入。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const endpoint = 'url' in declared ? declared.url : '';
      let addresses: string[] = [];
      let needsPrivateNetwork = false;
      if (endpoint) {
        const network = await apiCommand<{
          data: { addresses: string[]; privateNetwork: boolean };
        }>('/api/v1/mcp/endpoint-addresses', { url: endpoint });
        addresses = network.data.addresses;
        needsPrivateNetwork = network.data.privateNetwork;
        if (needsPrivateNetwork && !(approval?.allowPrivateNetwork || privateNetworkConsent)) {
          setPrivateNetworkRequired(true);
          return;
        }
      }
      const credentials = 'url' in server ? server.headers : server.env;
      await apiCommand('/api/v1/mcp/approvals', {
        installationId: snapshot.installation.id,
        componentId: component.id,
        packageDigest: snapshot.revision.digest,
        expectedRevision: approval?.revision ?? null,
        url: endpoint,
        addresses,
        allowPrivateNetwork: needsPrivateNetwork,
        profile: 'auto',
        headers: endpoint ? (credentials ?? {}) : {},
        ...(!endpoint ? { environment: credentials ?? {} } : {}),
        ...(credentials === undefined && configured ? { preserveCredentials: true } : {})
      });
      setText(safeConfig);
      setPrivateNetworkRequired(false);
      setPrivateNetworkConsent(false);
      await changed();
    } catch (cause) {
      const code = cause instanceof ApiError ? apiProblemCode(cause) : undefined;
      setError(
        code === 'mcp_endpoint_unresolved'
          ? '无法解析服务域名，请检查 JSON 中的地址和网络连接。'
          : code === 'credential_header_forbidden'
            ? '请检查 JSON 中的请求头或环境变量。'
            : '连接配置保存失败，请重试。'
      );
    } finally {
      setBusy(false);
    }
  }

  if (!declared)
    return (
      <StatusNotice as="p" tone="warning">
        {interfaceCopy('无法读取连接配置')}
      </StatusNotice>
    );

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
              {approval.tools.map((tool) => (
                <li key={tool}>{tool}</li>
              ))}
            </ul>
          )}
          <p>{interfaceCopy(configured ? '已配置连接' : '连接未配置')}</p>
        </>
      )}
      <label>
        {interfaceCopy('MCP 配置（JSON）')}
        <MultilineInput
          value={locked ? safeConfig : text}
          rows={7}
          monospace
          spellCheck={false}
          readOnly={locked}
          disabled={busy}
          aria-describedby={
            !locked && configured && approval?.credentialMethod !== 'none' ? hintId : undefined
          }
          onChange={(event) => {
            setText(event.target.value);
            setError('');
            setPrivateNetworkRequired(false);
            setPrivateNetworkConsent(false);
          }}
        />
      </label>
      {!locked && configured && approval?.credentialMethod !== 'none' && (
        <p id={hintId}>{interfaceCopy('凭据已加密保存。可在 JSON 中填入新凭据进行更新。')}</p>
      )}
      {!locked && privateNetworkRequired && (
        <>
          <StatusNotice as="p" tone="warning" role="status">
            {interfaceCopy(
              '请核对「{{name}}」的服务地址。只有信任此服务时，才允许它访问私有网络。',
              { name: component.name }
            )}
          </StatusNotice>
          <ChoiceInput
            className="mcp-network-toggle"
            checked={privateNetworkConsent}
            disabled={busy}
            onChange={(event) => setPrivateNetworkConsent(event.target.checked)}
          >
            {interfaceCopy('允许访问私有网络')}
          </ChoiceInput>
        </>
      )}
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {interfaceCopy(error)}
        </StatusNotice>
      )}
      {!locked && (
        <div className="mcp-connection-actions">
          <PrimaryActionButton
            loading={busy}
            disabled={!text.trim() || (privateNetworkRequired && !privateNetworkConsent)}
            onClick={() => void save()}
          >
            {interfaceCopy('保存连接配置')}
          </PrimaryActionButton>
          {!compact && configured && (
            <RevokeMcpApproval grant={approval} name={component.name} disabled={busy} />
          )}
        </div>
      )}
      {!compact && approval?.connectionInfo && (
        <dl className="plugin-connection-facts" aria-label={interfaceCopy('最近成功连接')}>
          <div>
            <dt>{interfaceCopy('服务名称')}</dt>
            <dd>{approval.connectionInfo.server.name}</dd>
          </div>
          <div>
            <dt>{interfaceCopy('服务版本')}</dt>
            <dd>{approval.connectionInfo.server.version}</dd>
          </div>
          <div>
            <dt>{interfaceCopy('协商协议版本')}</dt>
            <dd>
              <code>{approval.connectionInfo.protocolVersion}</code>
            </dd>
          </div>
          <div>
            <dt>{interfaceCopy('最近成功连接')}</dt>
            <dd>
              <time dateTime={approval.connectionInfo.connectedAt}>
                {new Date(approval.connectionInfo.connectedAt).toLocaleString(language)}
              </time>
            </dd>
          </div>
        </dl>
      )}
    </section>
  );
}

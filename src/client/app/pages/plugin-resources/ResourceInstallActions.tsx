import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { resourceInstallationView } from './resourceInstallationView';
import { usePluginResourceClient } from '@keeco/shared/api/pluginResourceContext';
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Form, Modal, Select } from '@keeco/components/basic';
import type {
  AppStoreConfigurationGraph,
  AppStoreInstallation,
  AppStorePlan,
  AppStoreSettings
} from '@keeco/contracts';
import { type PluginResourceDetail } from '@keeco/shared/api/pluginResources';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { resourceUpdateConfiguration } from './resourceUpdateConfiguration';
import { ResourceUninstallConfirmation } from './ResourceUninstallConfirmation';
import { ResourcePlanChanges } from './ResourcePlanChanges';
import { resourcePermissionLabel, resourceSettingLabel } from './resourceLabels';
import {
  ResourceConfigurationFields,
  readAppStoreConfiguration,
  type AppStoreConfigurationDraft
} from './ResourceConfigurationFields';
import { useAppStoreCredentialPending } from './credentialField';

function configurationDraft(settings: AppStoreSettings = {}): AppStoreConfigurationDraft {
  return Object.fromEntries(
    Object.entries(settings).map(([key, value]) => [
      key,
      Array.isArray(value)
        ? value.join('\n')
        : typeof value === 'object' && value !== null
          ? value.secretRef
          : value
    ])
  );
}

/** One lifecycle control surface shared by catalog cards and their details. */
export function ResourceInstallActions({
  detail,
  installations,
  queryScope,
  compact = false,
  unavailable = false,
  onInstalled
}: {
  detail: PluginResourceDetail;
  installations: AppStoreInstallation[];
  queryScope: string[];
  compact?: boolean;
  unavailable?: boolean;
  onInstalled?: (installation: AppStoreInstallation) => void;
}) {
  const api = usePluginResourceClient();
  const view = resourceInstallationView({ resource: detail });
  const client = useQueryClient();
  const credentialPending = useAppStoreCredentialPending();
  const needsSelection = installations.length > 1;
  const installation = installations.length === 1 ? installations[0] : undefined;
  const state = useQuery({
    queryKey: [...queryScope, 'installation', installation?.id],
    queryFn: ({ signal }) => api.installation(installation!.id, signal),
    enabled: !!installation,
    retry: false,
    refetchInterval: (query) =>
      ['pending', 'preparing'].includes(query.state.data?.operation.phase ?? '') ? 500 : false
  });
  const current = state.data?.installation ?? installation;
  const updateQueryKey = JSON.stringify([...queryScope, 'updates']);
  const observedRevision = state.data?.installation.effectiveRevisionId;
  const observedState = state.data?.installation.realizationState;
  useEffect(() => {
    if (observedState)
      void client.invalidateQueries({ queryKey: JSON.parse(updateQueryKey) as string[] });
  }, [client, updateQueryKey, observedRevision, observedState]);
  // Catalog entries may omit availability. Resolve the same detail used by the full page.
  const availability = useQuery({
    queryKey: [...queryScope, 'detail', detail.item.id],
    queryFn: ({ signal }) => api.detail(detail.item.id, signal),
    enabled: detail.installAvailable === undefined,
    retry: false
  });
  const supported = (detail.installAvailable ?? availability.data?.installAvailable) === true;
  const availabilityError = detail.installAvailable === undefined ? availability.error : null;
  const busy =
    current &&
    (['pending', 'uninstalling'].includes(current.realizationState) ||
      ['pending', 'preparing'].includes(state.data?.operation.phase ?? ''));
  const effective = state.data?.effective;
  const installed = !!current && current.realizationState !== 'uninstalled';
  const updateAvailable =
    installed && !!effective?.version && effective.version.id !== detail.version.id;
  const attempt = useRef<{
    target: string;
    scope: string;
    queryScope: string[];
    itemId: string;
    installationId?: string;
    key: string;
    plan?: AppStorePlan;
    sent?: boolean;
  } | null>(null);
  const mounted = useRef(true);
  const liveTarget = useRef({
    scope: JSON.stringify(queryScope),
    itemId: detail.item.id,
    installationId: installation?.id
  });
  liveTarget.current = {
    scope: JSON.stringify(queryScope),
    itemId: detail.item.id,
    installationId: installation?.id
  };
  const mutationScope = useRef(queryScope);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const running = useRef(false);
  const confirmedPlan = useRef<string | null>(null);
  const [configurationOpen, setConfigurationOpen] = useState(false);
  const [configuration, setConfiguration] = useState<{
    detail: PluginResourceDetail;
    fence: string;
    values: AppStoreConfigurationDraft;
    host?: AppStorePlan['host'];
    command?: 'install' | 'update';
    graph?: boolean;
    dependencies?: Record<string, AppStoreConfigurationDraft>;
  } | null>(null);
  const hostProjection =
    detail.installAvailable === undefined
      ? availability.data?.installationHosts
      : detail.installationHosts;
  const hosts = [...new Set(hostProjection ?? [])].sort();
  const installationHost = hosts.length === 1 ? hosts[0] : configuration?.host;
  const hostError = effective
    ? null
    : hostProjection === undefined
      ? '安装平台信息不可用'
      : hosts.length === 0
        ? '当前宿主暂不支持安装'
        : null;
  const needsConfiguration =
    !effective &&
    (!!detail.version.manifest.configuration?.some((field) => field.configureAt !== 'usage') ||
      !!detail.version.manifest.dependencies?.length ||
      hosts.length > 1);
  const fence = `${JSON.stringify(queryScope)}:${detail.item.id}:${detail.version.id}:${current?.id ?? ''}:${current?.controlRevision ?? 0}:${current?.effectiveRevisionId ?? ''}:${effective?.plan.id ?? ''}:${effective ? '' : JSON.stringify(hostProjection === undefined ? null : hosts)}`;
  const planFence = `${fence}:${effective?.plan.host ?? installationHost ?? ''}`;
  const configurationChanged = !!configuration && configuration.fence !== fence;
  const readBlocked =
    unavailable || !!state.error || (!!installation && state.isPending) || !!availabilityError;
  const graphHost = effective?.plan.host ?? installationHost;
  const graphKey = [
    ...queryScope,
    'configuration-graph',
    detail.item.id,
    detail.version.id,
    graphHost,
    current?.id
  ];
  const graphState = useQuery({
    queryKey: graphKey,
    queryFn: async ({ signal }) => {
      const result = await api.configurationGraph(
        {
          itemId: detail.item.id,
          versionId: detail.version.id,
          host: graphHost!,
          ...(view.scopePlanToInstallation ? { installationId: current?.id ?? null } : {})
        },
        signal
      );
      if (
        result.itemId !== detail.item.id ||
        result.versionId !== detail.version.id ||
        result.host !== graphHost ||
        !result.graph.some(
          (node) => node.itemId === detail.item.id && node.versionId === detail.version.id
        )
      )
        throw new Error('依赖配置与当前应用不匹配，请重新读取。');
      return result;
    },
    enabled:
      !!configuration?.graph &&
      configurationOpen &&
      !!graphHost &&
      !configurationChanged &&
      !readBlocked,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false
  });
  const graphBlocked =
    !!configuration?.graph && (!graphState.data || !!graphState.error || graphState.isFetching);
  const nodeDraft = (itemId: string) =>
    itemId === detail.item.id
      ? (configuration?.values ?? {})
      : (configuration?.dependencies?.[itemId] ??
        configurationDraft(effective?.plan.graph.find((node) => node.itemId === itemId)?.settings));
  const livePlan = useRef({ fence: planFence, blocked: false });
  livePlan.current = {
    fence: planFence,
    blocked: readBlocked || needsSelection || !!busy || !supported
  };
  const [preview, setPreview] = useState<{
    plan: AppStorePlan;
    command: 'install' | 'update';
    fence: string;
  } | null>(null);
  const action = useMutation({
    mutationFn: async (command: 'install' | 'update') => {
      if (credentialPending.isBusy()) throw new Error('请等待凭据操作完成。');
      if (running.current) throw new Error('操作正在进行。');
      running.current = true;
      mutationScope.current = attempt.current?.queryScope ?? [...queryScope];
      try {
        if (attempt.current?.sent && attempt.current.scope !== JSON.stringify(queryScope))
          throw new Error('身份已变化，请返回原身份核对提交结果。');
        if (
          attempt.current?.sent &&
          (attempt.current.itemId !== detail.item.id ||
            (attempt.current.installationId !== installation?.id &&
              !(
                !attempt.current.installationId &&
                (state.data?.candidate?.id === attempt.current.plan?.id ||
                  effective?.plan.id === attempt.current.plan?.id)
              )))
        )
          throw new Error('请返回原安装记录核对提交结果。');
        if (attempt.current?.sent && attempt.current.plan)
          return (await api.commit(attempt.current.plan.id, attempt.current.key)).installation;
        if (readBlocked || needsSelection || busy) throw new Error('请刷新安装状态后重试。');
        const fields = detail.version.manifest.configuration ?? [];
        const requiresConfiguration =
          (command === 'install' && needsConfiguration) ||
          (command === 'update' && configuration?.command === 'update');
        if (command === 'install' && !effective) {
          if (hostError) throw new Error(hostError);
          if (!installationHost || !hosts.includes(installationHost))
            throw new Error('请选择安装平台。');
        }
        if (requiresConfiguration && (!configuration || configurationChanged))
          throw new Error('版本或安装状态已变化，请重新读取配置。');
        let declarations: AppStoreConfigurationGraph | undefined;
        let configured: AppStorePlan['configuration'] | undefined;
        if (configuration?.graph) {
          const liveGraph = client.getQueryState<AppStoreConfigurationGraph>(graphKey);
          if (
            graphBlocked ||
            liveGraph?.status !== 'success' ||
            liveGraph.fetchStatus !== 'idle' ||
            !liveGraph.data
          )
            throw new Error('请先读取完整依赖配置。');
          declarations = liveGraph.data;
          configured = declarations.graph
            .map((node) => ({
              itemId: node.itemId,
              values: readAppStoreConfiguration(node.configuration, nodeDraft(node.itemId))
            }))
            .filter((node) => Object.keys(node.values).length > 0);
        } else if (requiresConfiguration) {
          const values = readAppStoreConfiguration(fields, configuration!.values);
          configured = fields.length ? [{ itemId: detail.item.id, values }] : [];
        } else if (effective) {
          try {
            configured = resourceUpdateConfiguration(
              detail.item.id,
              detail.version,
              effective.plan
            );
          } catch {
            setConfiguration({
              detail,
              fence,
              command: 'update',
              graph: true,
              values: configurationDraft(
                effective.plan.graph.find((node) => node.itemId === detail.item.id)?.settings
              )
            });
            setConfigurationOpen(true);
            return undefined;
          }
        }
        const values = { configured, declarations };
        const target = `${planFence}:${command}:${JSON.stringify(values ?? null)}`;
        if (preview && attempt.current && attempt.current.target !== target)
          throw new Error('版本或安装状态已变化，请重新读取配置。');
        if (attempt.current?.target !== target)
          attempt.current = {
            target,
            scope: JSON.stringify(queryScope),
            queryScope: [...queryScope],
            itemId: detail.item.id,
            installationId: installation?.id,
            key: createClientCorrelationToken()
          };
        const saved = attempt.current;
        if (!supported) throw new Error('暂不支持安装');
        if (command === 'update' && (!effective || !updateAvailable))
          throw new Error('请刷新版本信息后重试。');
        if (command === 'update' && current?.desiredState !== 'enabled')
          throw new Error('已停用，无法更新');
        if (!saved.plan) {
          saved.plan = await api.plan(
            detail.item.id,
            detail.version.id,
            effective
              ? {
                  ...(view.scopePlanToInstallation ? { installationId: current!.id } : {}),
                  host: effective.plan.host,
                  versionPolicy: current!.versionPolicy,
                  configuration: configured ?? []
                }
              : {
                  ...(view.scopePlanToInstallation ? { installationId: current?.id ?? null } : {}),
                  host: installationHost!,
                  versionPolicy: current?.versionPolicy ?? 'fixed',
                  configuration: configured ?? []
                }
          );
        }
        if (declarations) {
          const latest = client.getQueryState<AppStoreConfigurationGraph>(graphKey);
          if (
            latest?.status !== 'success' ||
            latest.fetchStatus !== 'idle' ||
            latest.data !== declarations ||
            saved.plan.graph.length !== declarations.graph.length ||
            declarations.graph.some(
              (node) =>
                !saved.plan!.graph.some(
                  (planned) =>
                    planned.itemId === node.itemId &&
                    planned.versionId === node.versionId &&
                    planned.artifactDigest === node.artifactDigest
                )
            )
          ) {
            attempt.current = null;
            confirmedPlan.current = null;
            throw new Error('依赖版本已变化，请重新读取配置。');
          }
        }
        const live = liveTarget.current;
        if (
          !mounted.current ||
          attempt.current !== saved ||
          live.scope !== saved.scope ||
          live.itemId !== saved.itemId ||
          live.installationId !== saved.installationId ||
          livePlan.current.fence !== planFence ||
          livePlan.current.blocked
        ) {
          if (attempt.current === saved) attempt.current = null;
          throw new Error('版本或安装状态已变化，请重新读取配置。');
        }
        if (
          (saved.plan.installationId ?? null) !== (current?.id ?? null) ||
          saved.plan.expectedRevision !== (current?.controlRevision ?? 0)
        ) {
          attempt.current = null;
          throw new Error('安装状态已变化，请刷新后重试。');
        }
        if (
          confirmedPlan.current !== saved.plan.id &&
          (requiresConfiguration ||
            saved.plan.graph?.some(
              (node) =>
                node.itemId !== detail.item.id ||
                node.manifest.permissions.length > 0 ||
                Object.keys(node.settings).length > 0
            ))
        ) {
          setConfigurationOpen(false);
          setPreview({ plan: saved.plan, command, fence: planFence });
          return undefined;
        }
        saved.sent = true;
        return (await api.commit(saved.plan.id, saved.key)).installation;
      } catch (error) {
        // Definitive rejection may need a fresh plan; ambiguous delivery keeps its replay key.
        if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
          attempt.current = null;
          confirmedPlan.current = null;
          setPreview(null);
          if (configuration) setConfigurationOpen(true);
        }
        const message =
          error instanceof ApiError ? view.errorMessages?.[apiProblemCode(error) ?? ''] : undefined;
        if (message) throw new Error(message, { cause: error });
        if (
          error instanceof ApiError &&
          apiProblemCode(error) === 'app_store_configuration_invalid' &&
          detail.version.manifest.dependencies?.length
        )
          throw new Error('当前版本或依赖的配置未通过校验，请重新读取配置后重试。', {
            cause: error
          });
        throw error;
      } finally {
        running.current = false;
      }
    },
    onSuccess: (result) => {
      if (result === undefined) return;
      const request = attempt.current;
      const live = liveTarget.current;
      const canLocate =
        result &&
        mounted.current &&
        request &&
        request.scope === live.scope &&
        request.itemId === live.itemId &&
        (request.installationId === live.installationId ||
          (!request.installationId && live.installationId === result.id));
      attempt.current = null;
      confirmedPlan.current = null;
      setPreview(null);
      setConfigurationOpen(false);
      setConfiguration(null);
      if (canLocate) onInstalled?.(result);
    },
    onSettled: () => client.invalidateQueries({ queryKey: mutationScope.current })
  });
  const blocked = readBlocked || needsSelection || !!busy || action.isPending;
  const previewChanged = !!preview && preview.fence !== planFence;
  const outsideActionError = configurationOpen || preview ? null : action.error;
  const needsInstall = !installed || (!effective && current?.realizationState === 'failed');
  const reason = unavailable
    ? '正在读取安装状态'
    : needsSelection
      ? '请选择安装记录'
      : availabilityError
        ? '安装条件读取失败'
        : detail.installAvailable === undefined && availability.isPending
          ? '读取安装条件'
          : !supported
            ? '暂不支持安装'
            : hostError;
  return (
    <section
      className={`plugin-resource-install-actions${compact ? ' plugin-resource-install-actions-compact' : ''}`}
      aria-label={`${detail.item.name}操作`}
    >
      <Modal
        open={configurationOpen || !!preview}
        title={
          configurationOpen
            ? configuration?.command === 'update'
              ? '更新配置'
              : (view.configurationTitle ?? '安装配置')
            : preview?.command === 'update'
              ? '确认更新'
              : (view.confirmTitle ?? '确认安装')
        }
        overlaySize="standard"
        cancelText="取消"
        confirmLoading={action.isPending}
        okText={
          configurationOpen
            ? configuration?.command === 'update'
              ? '检查更新'
              : (view.checkLabel ?? '检查安装')
            : action.error
              ? '重试提交'
              : preview?.command === 'update'
                ? '确认更新'
                : (view.confirmTitle ?? '确认安装')
        }
        okButtonProps={{
          disabled:
            !attempt.current?.sent &&
            (credentialPending.busy ||
              graphBlocked ||
              readBlocked ||
              needsSelection ||
              !!busy ||
              configurationChanged ||
              previewChanged ||
              (!effective &&
                (!!hostError || !installationHost || !hosts.includes(installationHost))))
        }}
        cancelButtonProps={{
          disabled: action.isPending || (!!action.error && !!attempt.current?.sent)
        }}
        onCancel={() => {
          if (action.isPending || (action.error && attempt.current?.sent)) return;
          setPreview(null);
          setConfigurationOpen(false);
          attempt.current = null;
          confirmedPlan.current = null;
          action.reset();
        }}
        onOk={() => {
          if (configurationOpen) {
            action.mutate(configuration?.command ?? 'install');
            return;
          }
          if (!preview) return;
          confirmedPlan.current = preview.plan.id;
          action.mutate(preview.command);
        }}
      >
        {configurationOpen && configuration && !effective && hosts.length > 1 && (
          <Form layout="vertical">
            <Form.Item label="安装平台" required>
              <Select
                aria-label="安装平台"
                value={configuration.host}
                disabled={action.isPending || configurationChanged}
                options={hosts.map((host) => ({
                  value: host,
                  label: { desktop: '桌面', web: 'Web', mobile: '手机与平板' }[host]
                }))}
                onChange={(host) => {
                  setConfiguration({ ...configuration, host, dependencies: undefined });
                  attempt.current = null;
                  confirmedPlan.current = null;
                  action.reset();
                }}
              />
            </Form.Item>
          </Form>
        )}
        {configurationOpen && configuration && !configuration.graph && (
          <ResourceConfigurationFields
            key={configuration.fence}
            itemId={configuration.detail.item.id}
            presentation={resourceInstallationView({ resource: configuration.detail })}
            queryScope={queryScope}
            onCredentialBusy={credentialPending.report}
            fields={(configuration.detail.version.manifest.configuration ?? []).filter(
              (field) => configuration.command === 'update' || field.configureAt !== 'usage'
            )}
            value={configuration.values}
            disabled={action.isPending || configurationChanged || readBlocked}
            onChange={(values) => {
              setConfiguration({ ...configuration, values });
              action.reset();
            }}
          />
        )}
        {configurationOpen && configuration?.graph && (
          <ContentLoadingIsolation>
            {graphState.isPending && <ContentState busy title={'正在读取依赖配置…'} />}
            {graphState.error && (
              <StatusNotice as="p" tone="error" role="alert">
                {graphState.error.message}
              </StatusNotice>
            )}
            {graphState.data?.graph
              .filter((node) =>
                node.configuration.some(
                  (field) => configuration.command === 'update' || field.configureAt !== 'usage'
                )
              )
              .map((node) => (
                <section className="plugin-resource-section" key={node.itemId}>
                  <h2>{node.name}</h2>
                  {node.configuration.length > 0 && (
                    <ResourceConfigurationFields
                      key={configuration.fence + node.itemId + node.versionId}
                      itemId={node.itemId}
                      presentation={node.itemId === configuration.detail.item.id ? view : undefined}
                      queryScope={queryScope}
                      onCredentialBusy={(field, active) =>
                        credentialPending.report(node.itemId + ':' + field, active)
                      }
                      fields={node.configuration.filter(
                        (field) =>
                          configuration.command === 'update' || field.configureAt !== 'usage'
                      )}
                      value={nodeDraft(node.itemId)}
                      disabled={
                        action.isPending || configurationChanged || readBlocked || graphBlocked
                      }
                      onChange={(values) => {
                        setConfiguration(
                          node.itemId === detail.item.id
                            ? { ...configuration, values }
                            : {
                                ...configuration,
                                dependencies: {
                                  ...configuration.dependencies,
                                  [node.itemId]: values
                                }
                              }
                        );
                        action.reset();
                      }}
                    />
                  )}
                </section>
              ))}
            <Button
              type="text"
              disabled={
                action.isPending ||
                graphState.isFetching ||
                configurationChanged ||
                readBlocked ||
                credentialPending.busy
              }
              onClick={() => {
                attempt.current = null;
                confirmedPlan.current = null;
                action.reset();
                void graphState.refetch();
              }}
            >
              重新读取配置
            </Button>
          </ContentLoadingIsolation>
        )}
        {(configurationChanged || previewChanged) && (
          <StatusNotice as="p" tone="info" role="status">
            版本或安装状态已变化，请重新读取配置。
          </StatusNotice>
        )}
        {(configurationChanged || previewChanged) && !attempt.current?.sent && (
          <Button
            type="text"
            onClick={() => {
              const command = configuration?.command ?? preview?.command ?? 'install';
              const configure = command === 'update' || needsConfiguration;
              setConfiguration(
                configure
                  ? {
                      detail,
                      fence,
                      values: configurationDraft(
                        effective?.plan.graph.find((node) => node.itemId === detail.item.id)
                          ?.settings
                      ),
                      command,
                      graph: command === 'update' || !!detail.version.manifest.dependencies?.length
                    }
                  : null
              );
              setConfigurationOpen(configure);
              setPreview(null);
              attempt.current = null;
              confirmedPlan.current = null;
              action.reset();
            }}
          >
            放弃草稿并重新读取
          </Button>
        )}
        {preview && configuration?.graph && !attempt.current?.sent && (
          <Button
            type="text"
            disabled={action.isPending || configurationChanged || previewChanged}
            onClick={() => {
              setPreview(null);
              setConfigurationOpen(true);
              attempt.current = null;
              confirmedPlan.current = null;
              action.reset();
            }}
          >
            继续编辑
          </Button>
        )}
        {preview?.command === 'update' && effective ? (
          <ResourcePlanChanges
            before={effective.plan}
            after={preview.plan}
            previousPolicy={current?.versionPolicy ?? effective.plan.versionPolicy}
          />
        ) : (
          preview?.plan.graph.map((node) => (
            <section className="plugin-resource-section" key={node.itemId}>
              <h2>
                {node.itemId === detail.item.id
                  ? detail.item.name
                  : (node.manifest.capabilities[0]?.name ?? '依赖应用')}
              </h2>
              {node.itemId !== detail.item.id && <p>依赖项</p>}
              {node.manifest.permissions.length > 0 && (
                <ul>
                  {node.manifest.permissions.map((permission) => (
                    <li key={permission}>{resourcePermissionLabel(permission)}</li>
                  ))}
                </ul>
              )}
              {Object.keys(node.settings).length > 0 && (
                <p>
                  配置项：
                  {Object.keys(node.settings)
                    .map((key) => resourceSettingLabel(node.manifest, key))
                    .join('、')}
                </p>
              )}
            </section>
          ))
        )}
        {preview?.command === 'install' && <p>安装不授予上述权限，实际使用仍须授权。</p>}
        {action.error && (
          <StatusNotice as="p" tone="error" role="alert">
            {action.error.message}
          </StatusNotice>
        )}
      </Modal>
      <div className="plugin-resource-install-buttons">
        {needsInstall && (
          <span title={reason ?? undefined}>
            <Button
              type={compact ? 'default' : 'primary'}
              variant={compact ? 'outlined' : undefined}
              disabled={
                action.isPending ||
                (!attempt.current?.sent && (blocked || !supported || !!hostError))
              }
              loading={action.isPending && action.variables === 'install'}
              onClick={() => {
                if (!attempt.current?.sent && needsConfiguration) {
                  if (!configuration)
                    setConfiguration({
                      detail,
                      fence,
                      values: {},
                      graph: !!detail.version.manifest.dependencies?.length
                    });
                  setConfigurationOpen(true);
                  action.reset();
                } else action.mutate('install');
              }}
            >
              {view.installLabel ?? '安装'}
            </Button>
          </span>
        )}
        {updateAvailable && (
          <span
            title={current?.desiredState !== 'enabled' ? '已停用，无法更新' : (reason ?? undefined)}
          >
            <Button
              type={
                compact
                  ? 'text'
                  : state.data?.actions?.useInSessionAvailable === true
                    ? 'default'
                    : 'primary'
              }
              disabled={
                blocked || !supported || !!state.error || current?.desiredState !== 'enabled'
              }
              loading={action.isPending && action.variables === 'update'}
              onClick={() => action.mutate('update')}
            >
              更新
            </Button>
          </span>
        )}
        <ResourceUninstallConfirmation
          dataDeletionDescription={view.dataDeletionDescription}
          installation={current}
          itemId={detail.item.id}
          itemName={detail.item.name}
          versionId={detail.version.id}
          queryScope={queryScope}
          unavailable={blocked}
          visible={installed}
        />
      </div>
      {!compact && reason && (
        <StatusNotice as="p" tone="info" role="status">
          {reason}
        </StatusNotice>
      )}
      {(outsideActionError || state.error || availabilityError) && (
        <StatusNotice as="p" tone="error" role="alert">
          {(outsideActionError ?? state.error ?? availabilityError)?.message}
          <Button
            type="text"
            onClick={() => void client.invalidateQueries({ queryKey: queryScope })}
          >
            刷新状态
          </Button>
        </StatusNotice>
      )}
    </section>
  );
}

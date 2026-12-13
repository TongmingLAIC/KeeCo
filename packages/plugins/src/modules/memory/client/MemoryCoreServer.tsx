import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { useEffect, useState } from 'react';
import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { ArrowRight, Cable, ChevronRight, Database, Server, Share2 } from 'lucide-react';
import { Button, ListItemButton, Modal, StatusSteps } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  PluginAccountRow,
  PluginConnectionIdentity,
  PluginConnectionSection
} from '@keeco/components/advanced/market/PluginAccountRow';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { installedSkillCatalogKey } from '@keeco/shared/api/installedSkillCatalog';
import { authSubjectId, isLocalOwner } from '@keeco/shared/auth/subject';
import { useAuth } from '@keeco/shared/auth';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { linkeeMemPluginHref, type MemoryServerStatus, type MemoryStartActivity } from '../public';
import { useMemoryLibraries } from './useMemoryLibraries';
import { scopedMemoryApi } from './api/scopedMemory';
import { pluginMemoryLibraryHref, pluginMemoryScopeHref, scopedMemorySections } from './sections';
import { memoryStartFailure, memoryStartStages, memoryStartSteps } from './catalogFailure';
import { MemoryManagementDialog, type MemoryManagementTarget } from './MemoryManagementDialog';
import './MemoryPluginOverview.css';

const base = '/api/v1/standard-plugins/builtins/memory';
const serverTitles = {
  starting: '正在启动记忆服务…',
  running: '记忆服务已启动',
  embedded: '内置记忆引擎已就绪',
  stopped: '记忆服务尚未启动',
  unavailable: '记忆服务端不可用',
  failed: '记忆引擎启动失败',
  loading: '正在检查记忆服务',
  unknown: '状态待确认'
} as const;

type ServerAction = 'start' | 'stop';

function useMemoryServer() {
  const { user } = useAuth();
  const owner = authSubjectId(user);
  const mutationKey = ['linkeemem-server-control', user?.tenantId, owner];
  const control = useMutationState({ filters: { mutationKey, exact: true } }).at(-1);
  const client = useQueryClient();
  const request = useMutation({
    mutationKey,
    mutationFn: async (action: ServerAction) => {
      if (action === 'stop') {
        await apiCommand(base + '/server/stop', {});
        return;
      }
      const { server: started } = await apiCommand<{ server: MemoryServerStatus }>(
        base + '/install',
        { mode: 'server', idempotencyKey: createClientIdempotencyKey('plugin-install') }
      );
      if (!['running', 'embedded'].includes(started.state))
        throw new Error('memory_engine_unavailable');
    },
    onSettled: async () => {
      await Promise.all(
        [
          ['linkeemem-server'],
          ['plugin-installations'],
          ['custom-mcp-connectors'],
          ['ui-plugin-state'],
          ['mcp-registry'],
          installedSkillCatalogKey,
          queryKeys.sessionPluginCatalog.current
        ].map((queryKey) => client.invalidateQueries({ queryKey }))
      );
    }
  });
  const pending = request.isPending || control?.status === 'pending';
  const server = useQuery({
    queryKey: ['linkeemem-server', user?.tenantId, owner],
    queryFn: ({ signal }) => apiGet<MemoryServerStatus>(base + '/server', { signal }),
    enabled: !!owner,
    refetchInterval: (q) =>
      pending || (q.state.data?.localServer ?? q.state.data)?.state === 'starting' ? 1000 : false,
    retry: false
  });
  const legacy =
    server.data?.state === 'connected' || server.data?.state === 'client' ? server.data : undefined;
  const host = server.data?.localServer ?? (legacy ? undefined : server.data);
  const state: keyof typeof serverTitles = server.isError
    ? 'unknown'
    : server.isPending
      ? 'loading'
      : host?.state === 'client' || host?.state === 'connected'
        ? 'unknown'
        : (host?.state ?? 'stopped');
  return { server, host, state, control, pending, change: request.mutate };
}

const progressLabel = (action: unknown) =>
  copy(action === 'stop' ? '正在停止记忆服务…' : '正在启动记忆服务…');

function startProblem(error: unknown) {
  return { code: error instanceof ApiError ? (apiProblemCode(error) ?? '') : '' };
}

function MemoryServerProgress({
  action,
  activity
}: {
  action: ServerAction;
  activity: MemoryStartActivity | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const show = window.setTimeout(() => setOpen(true), 1200);
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      window.clearTimeout(show);
      window.clearInterval(tick);
    };
  }, []);
  if (!open) return null;
  const stage = action === 'start' && !activity?.failure ? activity?.stage : undefined;
  const step = stage ? memoryStartSteps.findIndex((item) => item.stages.includes(stage)) : -1;
  const startedAt = activity ? Date.parse(activity.startedAt) : NaN;
  const seconds =
    stage && Number.isFinite(startedAt)
      ? Math.max(0, Math.floor((now - startedAt) / 1000))
      : undefined;
  return (
    <Modal
      open
      overlaySize="compact"
      title={progressLabel(action)}
      footer={null}
      onCancel={() => setOpen(false)}
    >
      {stage ? (
        <div className="memory-start-progress">
          <div aria-live="polite">
            <StatusSteps
              direction="vertical"
              size="small"
              current={step}
              items={memoryStartSteps.map((item, index) => ({
                title: copy(item.title),
                ...(index === step && item.stages.length > 1
                  ? { description: copy(memoryStartStages[stage]) }
                  : {})
              }))}
            />
          </div>
          {seconds !== undefined && (
            <p className="memory-start-elapsed">{copy('已用时 {{seconds}} 秒', { seconds })}</p>
          )}
        </div>
      ) : (
        <StatusNotice as="p" tone="loading" role="status">
          {copy('完成后会自动更新服务状态。')}
        </StatusNotice>
      )}
    </Modal>
  );
}

type ServerPanelProps = { active: boolean | undefined; busy: boolean };

export function MemoryCoreServer(props: ServerPanelProps) {
  const { user } = useAuth();
  return (
    <MemoryServicePanel key={JSON.stringify([authSubjectId(user), user?.tenantId])} {...props} />
  );
}

function MemoryServicePanel({ active, busy }: ServerPanelProps) {
  const { user } = useAuth();
  const owner = authSubjectId(user);
  const local = isLocalOwner(user);
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const language = useInterfaceLanguage();
  const { server, host, state, control, pending, change } = useMemoryServer();
  const running = state === 'running';
  const localReady = active ?? (running || state === 'embedded');
  const { libraries } = useMemoryLibraries();
  const connections = libraries.isError
    ? []
    : (libraries.data?.connections?.filter((row) => !row.hostedMemory) ?? []);
  const connected = connections.filter((row) => row.canBrowse);
  const openExternal = connected.length > 0 && (!localReady || (!running && state !== 'embedded'));
  const openLocal = localReady && !openExternal;
  const requestedConnection = params.get('connection');
  const connection = connections.find((row) => row.installationId === requestedConnection);
  const closeConnection = () => {
    const next = new URLSearchParams(params);
    next.delete('connection');
    setParams(next, { replace: true, state: location.state });
  };
  const [dialog, setDialog] = useState<MemoryManagementTarget | null>(() =>
    ['#connect-memory', '#detect-memory'].includes(location.hash)
      ? { kind: 'connections', discover: location.hash === '#detect-memory' }
      : null
  );
  const scopes = useQuery({
    queryKey: ['memory-scopes', user?.tenantId, owner],
    queryFn: ({ signal }) => scopedMemoryApi.scopes({ signal }),
    enabled: openLocal && !!owner,
    retry: false
  });
  const scopeSummary = scopedMemorySections
    .filter(({ value }) => scopes.data?.some((row) => row.kind === value))
    .map(({ label }) => label)
    .join(' · ');
  const libraryHref = openLocal
    ? pluginMemoryScopeHref()
    : openExternal
      ? pluginMemoryLibraryHref(connected.length === 1 ? connected[0]?.installationId : undefined)
      : undefined;
  const title =
    host?.reason === 'listener' && state === 'failed' ? '对外服务启动失败' : serverTitles[state];
  const activity = host?.activity;
  const action = control?.variables;
  const serverAction = action === 'stop' && pending ? 'stop' : running ? 'stop' : 'start';
  // A stopped start keeps its cause with the status, whether the owner asked for it or the host resumed it.
  const recorded = pending ? undefined : activity?.failure;
  const cause =
    control?.status !== 'error'
      ? state === 'failed' || state === 'unavailable' || state === 'stopped'
        ? recorded
        : undefined
      : control.variables === 'start'
        ? (recorded ?? startProblem(control.error))
        : undefined;
  const reason = cause && memoryStartFailure(cause, language);
  return (
    <section className="memory-core" data-ready={running || state === 'embedded'}>
      {state === 'unknown' && (
        <LoadFailure title={copy('无法读取记忆服务状态')} onRetry={server.refetch} />
      )}
      <PluginConnectionSection title={copy('MCP 服务')}>
        <PluginAccountRow
          heading
          name={copy(local ? '本机服务端' : '记忆服务')}
          icon={<Server size={18} />}
          status={
            <span className="memory-service-meta">
              <span role="status">
                {pending
                  ? control?.variables === 'start' && activity && !activity.failure
                    ? copy(memoryStartStages[activity.stage])
                    : progressLabel(control?.variables)
                  : copy(title)}
              </span>
              {running && host?.origin && (
                <code aria-label={copy('服务监听地址')}>{host.origin}</code>
              )}
            </span>
          }
        >
          {local && state !== 'embedded' && (
            <Button
              variant="outlined"
              loading={pending || state === 'starting'}
              disabled={
                busy || pending || ['loading', 'starting', 'unknown', 'unavailable'].includes(state)
              }
              onClick={() => change(serverAction)}
            >
              {copy(serverAction === 'stop' ? '停止服务端' : '启动服务端')}
            </Button>
          )}
        </PluginAccountRow>
        {control?.status === 'error' && control.variables === 'stop' ? (
          <StatusNotice as="p" tone="error" role="alert">
            {copy('停止服务失败，请重试。')}
          </StatusNotice>
        ) : (
          reason && (
            <StatusNotice as="p" tone="error" role="alert" className="memory-start-failure">
              {reason.title}
              {reason.detail && <code>{reason.detail}</code>}
            </StatusNotice>
          )
        )}
        {libraryHref && !pending && (
          <Link
            className="memory-setting-row memory-library-entry"
            to={libraryHref}
            state={location.state}
            aria-label={copy('打开记忆')}
          >
            <PluginConnectionIdentity
              icon={<Database size={18} />}
              name={copy(openLocal ? '记忆库' : '外部记忆库')}
              status={
                openLocal
                  ? scopeSummary
                  : [copy('已连接'), ...connected.map((row) => row.name)].join(' · ')
              }
            />
            <span className="memory-open-action">
              {copy('打开记忆')} <ArrowRight size={15} aria-hidden />
            </span>
          </Link>
        )}
        {openLocal && scopes.isError && (
          <LoadFailure title={copy('无法读取记忆范围。')} onRetry={scopes.refetch} />
        )}
      </PluginConnectionSection>
      <PluginConnectionSection title={copy('共享与连接')}>
        {local && running && localReady && (
          <ListItemButton
            variant="navigation"
            className="memory-setting-row"
            aria-haspopup="dialog"
            onClick={() => setDialog({ kind: 'sharing' })}
          >
            <PluginConnectionIdentity
              icon={<Share2 size={18} />}
              name={copy('管理共享')}
              status={copy('按客户端设置记忆范围和读写权限。')}
            />
            <ChevronRight size={16} aria-hidden />
          </ListItemButton>
        )}
        {connections.map((row) => (
          <Link
            key={row.installationId}
            className="memory-setting-row"
            to={linkeeMemPluginHref(row.installationId)}
            state={location.state}
            aria-haspopup="dialog"
            aria-label={copy('管理 {{name}} 的连接', { name: row.name })}
          >
            <PluginConnectionIdentity
              icon={<Cable size={18} />}
              name={row.name}
              status={[
                copy(row.availableToolCount !== undefined ? '已连接' : '未连接'),
                row.serverOrigin && URL.parse(row.serverOrigin)?.host
              ]
                .filter(Boolean)
                .join(' · ')}
            />
            <ChevronRight size={16} aria-hidden />
          </Link>
        ))}
        <ListItemButton
          variant="navigation"
          className="memory-setting-row"
          aria-haspopup="dialog"
          onClick={() => setDialog({ kind: 'connections' })}
        >
          <PluginConnectionIdentity
            icon={<Cable size={18} />}
            name={copy('连接其他服务端')}
            status={copy('配置外部 LinkeeMem 服务的地址和凭据。')}
          />
          <ChevronRight size={16} aria-hidden />
        </ListItemButton>
        {libraries.isError && (
          <LoadFailure title={copy('无法读取独立记忆库')} onRetry={libraries.refetch} />
        )}
        {requestedConnection && libraries.isSuccess && !connection && (
          <StatusNotice as="p" tone="warning" role="status">
            {copy('找不到这个记忆库')}
          </StatusNotice>
        )}
      </PluginConnectionSection>
      {connection ? (
        <MemoryManagementDialog
          key={connection.installationId}
          target={{ kind: 'connection', connection }}
          onClose={closeConnection}
        />
      ) : dialog ? (
        <MemoryManagementDialog target={dialog} onClose={() => setDialog(null)} />
      ) : null}
      {pending && (action === 'start' || action === 'stop') && (
        <MemoryServerProgress action={action} activity={activity} />
      )}
    </section>
  );
}

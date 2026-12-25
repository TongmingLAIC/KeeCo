import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation } from 'react-router-dom';
import type { ConnectionInteractionView } from '@keeco/contracts';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import { Button, PrimaryActionButton } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { AuthContext } from '@keeco/shared/auth';
import { authSubjectId, authSubjectKind } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { ConnectionPluginStep } from '@keeco/shared/pluginUI/connections';
import { connectionRemainingMs } from '@keeco/shared/pluginUI/connectionDeadline';
import { standardPluginActionFailure } from '../plugins/catalog/standardFailure';
import {
  applyPluginLifecycle,
  selectPluginLifecycle,
  type PluginLifecycle,
  type PluginLifecycleTarget
} from '../pages/pluginLifecycle';
import { standardPluginPackageOptions } from '../pages/standardPluginPackages';

function description(plugin: PluginLifecycle) {
  const { title: name, version, installedVersion } = plugin;
  const release = version ? name + ' ' + version : name;
  switch (plugin.kind) {
    case 'install':
      return copy('需要安装并启用内置插件 {{release}}。', { release });
    case 'enable':
      return copy('内置插件 {{release}} 已安装，需要启用后才能使用。', { release });
    case 'upgrade':
      return installedVersion && installedVersion === version
        ? copy('{{release}} 的安装包已变化，需要更换并启用。', { release })
        : copy('需要更新至 {{release}} 并启用。', { release });
    case 'unavailable':
      return plugin.reason || copy('当前宿主无法运行此插件。请检查宿主连接及支持的运行方式。');
  }
}

function PluginDetails({ packageKey }: { packageKey: string }) {
  const location = useLocation();
  return (
    <Link
      to={'/market/plugins?plugin=' + encodeURIComponent(packageKey)}
      state={marketDetailOrigin(location)}
    >
      {copy('查看插件')}
    </Link>
  );
}

type Step = ConnectionPluginStep | 'ready' | null;
type StepProps = {
  target: PluginLifecycleTarget;
  children(step: Step): ReactNode;
  request?: ConnectionInteractionView;
};

function PluginStep({ target, children, request }: StepProps) {
  useInterfaceLanguage();
  const user = useContext(AuthContext)?.user;
  const client = useQueryClient();
  const packages = standardPluginPackageOptions(authSubjectId(user), user?.tenantId);
  const query = useQuery({
    ...packages,
    queryKey: [...packages.queryKey, 'session', authSubjectKind(user)],
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
    select: (catalog) => selectPluginLifecycle(catalog, target)
  });
  const mutation = useRef<AbortController | null>(null);
  const [review, setReview] = useState<PluginLifecycle>();
  const [failure, setFailure] = useState('');
  const [expired, setExpired] = useState(false);
  useEffect(() => () => mutation.current?.abort(), []);
  useEffect(() => {
    const remaining = request ? connectionRemainingMs(request) : Infinity;
    const timer =
      remaining < 2 ** 31
        ? setTimeout(() => {
            mutation.current?.abort();
            setExpired(true);
          }, Math.ceil(remaining))
        : undefined;
    return () => clearTimeout(timer);
  }, [request]);
  function refresh() {
    setFailure('');
    void query.refetch();
  }
  const retry = (
    <Button variant="outlined" onClick={refresh} loading={query.isFetching}>
      {copy('刷新状态')}
    </Button>
  );
  if (expired) return children(null);
  if (!review && (query.isError || query.isPending || !query.isFetchedAfterMount))
    return children(
      query.isError
        ? { note: copy('无法读取插件管理。'), busy: false, alternative: retry }
        : { note: copy('正在检查插件状态…'), busy: false }
    );
  const plugin = review ?? query.data;
  if (!plugin) return children(null);
  if (plugin.kind === 'ready') return children('ready');
  const note = (
    <>
      {description(plugin)}
      {failure && (
        <StatusNotice as="span" role="alert" tone="error">
          {failure}
        </StatusNotice>
      )}
    </>
  );
  if (plugin.kind === 'unavailable')
    return children({
      note,
      busy: false,
      alternative: (
        <>
          <PluginDetails packageKey={plugin.packageKey} />
          {retry}
        </>
      )
    });
  const connection = 'providerId' in target;
  const label =
    plugin.kind === 'upgrade'
      ? copy(
          plugin.version && plugin.version === plugin.installedVersion ? '更换并启用' : '更新并启用'
        )
      : plugin.kind === 'enable'
        ? copy(connection ? '启用并继续' : '启用插件')
        : copy(connection ? '安装并继续' : '安装并启用');
  async function apply() {
    if (!plugin || mutation.current || (request && !connectionRemainingMs(request))) return false;
    const controller = new AbortController();
    mutation.current = controller;
    setReview(plugin);
    setFailure('');
    try {
      const result = await applyPluginLifecycle(client, plugin, controller.signal);
      return (
        !controller.signal.aborted &&
        result.kind === 'ready' &&
        (!request || connectionRemainingMs(request) > 0)
      );
    } catch (cause) {
      if (!controller.signal.aborted) {
        setFailure(standardPluginActionFailure(cause));
        await query.refetch();
      }
      return false;
    } finally {
      if (!controller.signal.aborted) setReview(undefined);
      mutation.current = null;
    }
  }
  return children({ note, busy: !!review, action: { label, apply } });
}

export function SessionPluginSetup({
  catalogId,
  fallback
}: {
  catalogId: string;
  fallback: ReactNode;
}) {
  const user = useContext(AuthContext)?.user;
  if (!authSubjectId(user)) return fallback;
  return (
    <PluginStep
      key={JSON.stringify([authSubjectKind(user), authSubjectId(user), user?.tenantId, catalogId])}
      target={{ catalogId }}
    >
      {(step) =>
        !step ? (
          fallback
        ) : step === 'ready' ? (
          <StatusNotice role="status" tone="success">
            {copy('插件已启用，可以继续使用。')}
          </StatusNotice>
        ) : (
          <>
            <span className="sess-grant-meta">{step.note}</span>
            <div className="sess-grant-actions">
              {step.action && (
                <PrimaryActionButton
                  loading={step.busy}
                  disabled={step.busy}
                  onClick={() => void step.action?.apply()}
                >
                  {step.action.label}
                </PrimaryActionButton>
              )}
              {step.alternative}
            </div>
          </>
        )
      }
    </PluginStep>
  );
}

export function ConnectionPluginSetup({
  request,
  children
}: {
  request: ConnectionInteractionView;
  children(step?: ConnectionPluginStep): ReactNode;
}) {
  const user = useContext(AuthContext)?.user;
  if (
    !authSubjectId(user) ||
    (request.status !== 'pending' && !(request.status === 'selected' && !request.ready)) ||
    !connectionRemainingMs(request)
  )
    return children();
  const { providerId } = request.requirement;
  return (
    <PluginStep
      key={JSON.stringify([
        authSubjectKind(user),
        authSubjectId(user),
        user?.tenantId,
        providerId,
        request.runId,
        request.id,
        request.requestDigest,
        request.revision,
        request.expiresAt
      ])}
      target={{ providerId }}
      request={request}
    >
      {(step) => children(step && step !== 'ready' ? step : undefined)}
    </PluginStep>
  );
}

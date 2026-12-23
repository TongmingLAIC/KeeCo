import { useContext, useEffect, useState, type ComponentType } from 'react';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import { Link, matchRoutes, useLocation, useRoutes, type RouteObject } from 'react-router-dom';
import type { PluginClientModule } from '@keeco/contracts';
import { Button, ContentState } from '@keeco/components/basic';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import { ConsolePageHandle } from '@keeco/shared/menu/consoleRoutes';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { capabilityHref } from '@keeco/shared/pluginUI/catalogLinks';
import { consoleMounts } from '../app/plugins/consoleMounts';
import { loadConsoleClient, type ConsoleClient } from '../app/plugins/consoleClient';

const ForbiddenPage =
  optionalContribution<ComponentType>(
    'management.denied',
    import.meta.glob(
      '../../../packages/plugins/src/modules/**/client/contributions/management.denied.ts',
      { eager: true, import: 'default' }
    )
  ) ?? (() => <ContentState layout="fill" tone="warning" title={interfaceCopy('无权访问')} />);

type InstalledRoutes = ReturnType<ConsoleClient['createRoutes']>;

function ConsoleFailure({
  packageKey,
  unavailable = false,
  home
}: {
  packageKey: string;
  unavailable?: boolean;
  home?: string;
}) {
  useInterfaceLanguage();
  const reload = useContext(ManagementScopeContext)?.reload;
  return (
    <ContentState
      layout="fill"
      tone={unavailable ? 'warning' : 'error'}
      title={interfaceCopy(unavailable ? '当前入口不可用。' : '控制台插件加载失败')}
      description={interfaceCopy(
        home
          ? '当前版本不包含此页面。请返回控制台首页。'
          : unavailable
            ? '已安装的控制台版本暂不可用。请在插件市场检查版本或联系管理员。'
            : '请检查网络后重试，或在插件市场查看安装状态。'
      )}
      actions={
        <>
          {home ? (
            <Link to={home} replace>
              {interfaceCopy('返回控制台首页')}
            </Link>
          ) : (
            reload && <Button onClick={reload}>{interfaceCopy('重试')}</Button>
          )}
          <Link
            to={capabilityHref(new URLSearchParams(), { plugin: packageKey }, '/market/plugins')}
          >
            {interfaceCopy('前往插件市场')}
          </Link>
        </>
      }
    />
  );
}

function ConsolePages({
  routes,
  prefix,
  packageKey
}: {
  routes: InstalledRoutes;
  prefix: string;
  packageKey: string;
}) {
  const { pathname } = useLocation();
  const tenantId = useContext(ManagementScopeContext)?.tenantId;
  const content = useRoutes([{ element: routes.element, children: routes.pages }]);
  const match = matchRoutes(routes.pages, pathname.slice(prefix.length) || '/')?.at(-1);
  return (
    <ConsolePageHandle.Provider value={match?.route.handle}>
      {content ?? (
        <ConsoleFailure
          unavailable
          packageKey={packageKey}
          home={tenantId ? prefix + '?' + new URLSearchParams({ tid: tenantId }) : prefix}
        />
      )}
    </ConsolePageHandle.Provider>
  );
}

function InstalledConsole({
  descriptor,
  prefix
}: {
  descriptor: PluginClientModule;
  prefix: string;
}) {
  // The installation and generation key owns the module, including its page drafts.
  const [client] = useState(descriptor);
  const [routes, setRoutes] = useState<InstalledRoutes | null>();
  useEffect(() => {
    const controller = new AbortController();
    void loadConsoleClient(client, controller.signal)
      .then((loaded) => {
        if (controller.signal.aborted) return;
        const next = loaded.createRoutes();
        if (!next.paths.includes(prefix) || !next.pages.length)
          throw new Error('Invalid console routes');
        setRoutes(next);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        controller.abort();
        setRoutes(null);
      });
    return () => controller.abort();
  }, [client, prefix]);
  if (routes === undefined)
    return <ContentState busy title={interfaceCopy('正在加载控制台插件')} />;
  return routes ? (
    <ConsolePages routes={routes} prefix={prefix} packageKey={client.moduleId} />
  ) : (
    <ConsoleFailure packageKey={client.moduleId} />
  );
}

function ConsoleRoute({
  prefix,
  mount
}: {
  prefix: string;
  mount: (typeof consoleMounts)[number];
}) {
  const scope = useContext(ManagementScopeContext);
  const descriptor = scope?.clientModule;
  if (
    !descriptor ||
    descriptor.moduleId !== mount.packageKey ||
    (scope.tenantId === '') !== (mount.installationScope === 'deployment')
  )
    return <ConsoleFailure unavailable packageKey={mount.packageKey} />;
  return (
    <InstalledConsole
      key={JSON.stringify([
        scope.tenantId,
        descriptor.installationId,
        descriptor.generation,
        prefix
      ])}
      descriptor={descriptor}
      prefix={prefix}
    />
  );
}

export const adminRouteChildren: RouteObject[] = [
  { path: '/forbidden', element: <ForbiddenPage /> },
  ...consoleMounts.flatMap((mount) =>
    mount.paths.map((prefix) => ({
      path: prefix + '/*',
      element: <ConsoleRoute prefix={prefix} mount={mount} />
    }))
  )
];

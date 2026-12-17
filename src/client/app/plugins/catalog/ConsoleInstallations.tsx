import { useContext, useState } from 'react';
import { Building2, Globe2, UserRound, UsersRound, ExternalLink } from 'lucide-react';
import {
  Button,
  ContentState,
  StatusNotice,
  Tag,
  copyTextToClipboard
} from '@keeco/components/basic';
import { useConsoleControls } from '@keeco/components/advanced/auth/useConsoleControls';
import { isResourceConnectionAvailable } from '@keeco/shared/api/accountResourceCatalog';
import { useAccountConnection } from '@keeco/shared/hooks/useAccountConnection';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { CatalogDetailProvider } from '@keeco/shared/pluginUI/catalogDetail';
import { ScopedCatalogContext } from '@keeco/shared/pluginUI/scopedCatalog';
import { catalogAccountConnectionHref } from './managementContributions';
import { scopedPlugins } from './scopedPlugins';
import './ConsoleInstallations.css';

function webMarket(baseUrl: string, packageKey: string) {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return;
  }
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    !(url.protocol === 'https:' || (local && url.protocol === 'http:'))
  )
    return;
  url.pathname = url.pathname.replace(/\/+$/, '') + '/market/plugins';
  url.search = new URLSearchParams({ plugin: packageKey }).toString();
  url.hash = '';
  return url;
}

function ConnectedWeb({ packageKey }: { packageKey: string }) {
  const connections = useAccountConnection();
  const sites = (connections.data?.connections ?? [])
    .filter(isResourceConnectionAvailable)
    .flatMap(({ id, baseUrl, name }) => {
      const url = webMarket(baseUrl, packageKey);
      return url ? [{ id, name, url }] : [];
    });
  const manage = catalogAccountConnectionHref('enterprise');
  return (
    <section className="console-installations">
      <h3>{copy('在 Web 上使用')}</h3>
      {connections.isLoading ? (
        <ContentState busy title={copy('正在读取已连接的站点')} />
      ) : connections.isError ? (
        <StatusNotice
          tone="error"
          actions={<Button onClick={() => void connections.refetch()}>{copy('重试')}</Button>}
        >
          {copy('暂时无法读取 Web 连接。')}
        </StatusNotice>
      ) : !sites.length ? (
        <>
          <p>{copy('本机不安装控制台。已有 Web 站点时，连接后即可前往该站点的插件市场。')}</p>
          <Button type="primary" href={manage}>
            {copy('连接 Web 站点')}
          </Button>
        </>
      ) : (
        <>
          <p>{copy('选择站点后，在浏览器中登录并打开插件市场。安装和权限由该站点管理。')}</p>
          {sites.map(({ id, url, name }) => (
            <div className="console-installation" key={id}>
              <Globe2 size={20} aria-hidden />
              <div className="console-scope">
                <strong>{name || url.host}</strong>
                {name && <span>{url.host}</span>}
              </div>
              <Button
                type={sites.length === 1 ? 'primary' : 'default'}
                href={url.href}
                target="_blank"
                rel="noopener noreferrer"
                icon={<ExternalLink size={16} aria-hidden />}
              >
                {copy('在 {{v0}} 打开', { v0: name || url.host })}
              </Button>
            </div>
          ))}
          <Button href={manage}>{copy('管理连接')}</Button>
        </>
      )}
    </section>
  );
}

function AccessRequest({
  name,
  packageKey,
  published,
  deployment
}: {
  name: string;
  packageKey: string;
  published: boolean;
  deployment: boolean;
}) {
  const [copied, setCopied] = useState<boolean>();
  const link = new URL('/market/plugins', window.location.origin);
  link.searchParams.set('plugin', packageKey);
  const request =
    copy(
      published
        ? '我需要使用「{{v0}}」，请帮我核实安装状态和访问权限。'
        : '我需要使用「{{v0}}」，请在此 Web 站点发布可安装的版本。',
      { v0: name }
    ) +
    '\n' +
    link.href;
  return (
    <>
      <h3>{copy(!published ? '等待发布' : '申请使用')}</h3>
      <p>
        {!published
          ? copy('此站点还没有可用版本。请将发布请求发给部署管理员。')
          : copy(
              deployment
                ? '部署管理员负责安装。打开平台管理还需要平台角色，请联系管理员确认授权。'
                : '个人或团队空间由所有者安装。企业成员请联系所在企业的管理员安装并授权。'
            )}
      </p>
      <Button
        variant="outlined"
        onClick={async () => setCopied(await copyTextToClipboard(request))}
      >
        {copy('复制请求')}
      </Button>
      {copied !== undefined && (
        <StatusNotice tone={copied ? 'success' : 'warning'} role="status">
          {copied ? copy('请求已复制，请发送给管理员。') : request}
        </StatusNotice>
      )}
    </>
  );
}

export function ConsoleInstallations({ packageKey }: { packageKey: string }) {
  const catalog = useContext(ScopedCatalogContext);
  const language = useInterfaceLanguage();
  const { offer, control, feedback } = useConsoleControls(packageKey);
  if (!catalog) return null;
  if (!catalog.web) return <ConnectedWeb packageKey={packageKey} />;
  const { scopes, consoleInstallations, loading, error } = catalog.grants;
  if (loading) return <ContentState busy title={copy('正在读取安装范围')} />;
  if (error || !offer) return null;
  const deployment = offer.installationScope === 'deployment';
  const entries = catalog.destinations.get(packageKey) ?? [];
  const installations = new Map(
    consoleInstallations
      .filter((item) => (item.tenantId === '') === deployment && (offer.digest || item.installed))
      .map((item) => [item.tenantId, item])
  );
  const targets = new Map(
    scopes
      .filter((scope) => (scope.tenantId === '') === deployment)
      .map((scope) => [scope.tenantId, { name: scope.name, kind: scope.kind }])
  );
  for (const { tenantId, name, kind } of installations.values())
    targets.set(tenantId, { name, kind: kind ?? targets.get(tenantId)?.kind });
  const name = offer.name[language] ?? offer.name[language.split('-')[0]] ?? offer.name['zh-CN'];
  return (
    <section className="console-installations">
      {feedback}
      {!targets.size ? (
        <AccessRequest
          packageKey={packageKey}
          name={name}
          deployment={deployment}
          published={!!offer.digest}
        />
      ) : (
        <>
          <h3>{copy(deployment ? '当前 Web 站点' : '选择空间')}</h3>
          {!deployment && (
            <p>{copy('每个空间独立安装和升级。只有获得该空间授权的账号才能打开。')}</p>
          )}
          {[...targets].map(([tenantId, target]) => {
            const entry = entries.find((entry) => (entry.scopeId ?? '') === tenantId);
            const item = installations.get(tenantId);
            const installed = item?.installed ?? !!entry;
            const Icon = deployment
              ? Globe2
              : target.kind === 'personal'
                ? UserRound
                : target.kind === 'team'
                  ? UsersRound
                  : Building2;
            const label = deployment ? window.location.host : target.name;
            const kind = deployment
              ? '影响整个站点'
              : target.kind === 'personal'
                ? '个人空间'
                : target.kind === 'team'
                  ? '团队空间'
                  : '企业空间';
            return (
              <div className="console-installation" key={tenantId} role="group" aria-label={label}>
                <Icon size={20} aria-hidden />
                <div className="console-scope">
                  <strong>{label}</strong>
                  <span>
                    {copy(kind)}
                    {!item && entry && ' · ' + copy('仅可打开')}
                  </span>
                </div>
                <Tag color={item?.unavailable ? 'warning' : installed ? 'success' : 'default'}>
                  {copy(item?.unavailable ? '版本不可用' : installed ? '已安装' : '未安装')}
                  {installed && item?.version && ' ' + item.version}
                </Tag>
                <div className="console-actions">
                  {entry && (
                    <Button type="primary" href={entry.href}>
                      {deployment ? copy('进入{{v0}}', { v0: entry.label }) : copy('打开')}
                    </Button>
                  )}
                  {control(item)}
                </div>
                {item?.unavailable && (
                  <StatusNotice tone="warning">
                    {copy(
                      item.upgradeAvailable
                        ? '原版本不可用。升级到可用版本后可重新打开。'
                        : '原版本不可用。请联系部署管理员恢复原安装包，或卸载后重新安装。'
                    )}
                  </StatusNotice>
                )}
              </div>
            );
          })}
        </>
      )}
    </section>
  );
}

export const consoleCatalogDetail: CatalogDetailProvider = ({ pkg }) =>
  pkg.platformState && pkg.builtin && scopedPlugins.get(pkg.packageKey)?.key === pkg.builtin
    ? {
        ownsLifecycle: true,
        body: <ConsoleInstallations key={pkg.packageKey} packageKey={pkg.packageKey} />
      }
    : undefined;

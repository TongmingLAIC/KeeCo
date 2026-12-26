import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useRef, useState } from 'react';
import { Button, Disclosure, Input, Select, UnifiedSearchInput } from '@keeco/components/basic';
import { apiCommand } from '@keeco/shared/api/client';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { PluginAddPage } from './capabilities/plugin-add/PluginAddPage';
import chevron from './capabilities/plugin-add/chevron.svg';
import {
  localText,
  type Localized,
  type PluginPackage as Package
} from './pluginLibraryPresentation';

type MarketPlugin = {
  name: string;
  title?: Localized;
  description?: Localized;
  versions: { version: string }[];
};
type Market = { title: Localized; plugins: MarketPlugin[] };

const DSH_FINDING_MESSAGES: Record<string, string> = {
  'host-version-incompatible': '插件要求的宿主版本与当前宿主不兼容。',
  'host-api-unsupported': '插件使用了当前宿主不支持的接口。',
  'host-service-needs-port': '插件依赖尚未适配的宿主服务。',
  'host-platform-needs-port': '插件声明的运行平台需要显式适配。',
  'host-dependency-needs-port': '插件依赖的宿主模块尚未适配。',
  'client-platform-unsupported': '插件的客户端界面不支持当前平台。',
  'client-contract-needs-port': '插件的客户端界面需要显式适配。',
  'client-target-required': '插件需要同时适配宿主端与客户端。',
  'client-dependency-needs-port': '插件的客户端依赖尚未适配。',
  'client-build-required': '插件的客户端代码需要先构建。',
  'client-module-unsupported': '插件的客户端模块不受当前宿主支持。',
  'missing-client-entry': '插件缺少声明的客户端入口文件。',
  'profile-target-required': '插件需要先导出目标后再导入。',
  'dynamic-host-resolution': '插件使用了不受支持的动态模块解析。',
  'tool-contract-needs-port': '插件工具声明需要显式适配。',
  'tool-service-method-unsupported': '插件调用了尚未适配的工具服务方法。',
  'tool-registration-options': '插件使用了不受支持的工具注册方式。',
  'build-required': '插件源码需要先构建再发布。',
  'missing-patch': '插件缺少声明的补丁文件。',
  'patch-needs-port': '插件的补丁文件需要显式适配。'
};
const DSH_FINDING_FALLBACK = '此插件依赖尚未适配的宿主功能，当前无法安装。';

export function PluginMarketSource({
  busy,
  operate,
  install,
  onBack,
  communityAction
}: {
  busy: boolean;
  operate: (run: () => Promise<void>) => Promise<void>;
  install: (pkg: Package) => Promise<void>;
  onBack?: () => void;
  communityAction?: { label: string; run(): void };
}) {
  const language = useInterfaceLanguage();
  const localize = (value?: Localized) => localText(value, language);
  const [indexUrl, setIndexUrl] = useState('');
  const [market, setMarket] = useState<{ url: string; value: Market } | null>(null);
  const [versions, setVersions] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const singleResult = useRef<HTMLElement>(null);
  const term = search.trim().toLocaleLowerCase();
  const matches = market?.value.plugins.filter(
    (plugin) =>
      !term ||
      [plugin.name, localize(plugin.title), localize(plugin.description)].some((value) =>
        value.toLocaleLowerCase().includes(term)
      )
  );

  const versionOf = (plugin: MarketPlugin) => versions[plugin.name] ?? plugin.versions[0]?.version;
  async function importPlugin(plugin: MarketPlugin) {
    if (!market) return;
    setError('');
    const result = await apiCommand<{
      status: string;
      revision?: Package;
      findings?: { path: string; code: string; message: string }[];
    }>('/api/v1/plugins/markets/dsh/imports', {
      indexUrl: market.url,
      name: plugin.name,
      version: versionOf(plugin),
      idempotencyKey: createClientIdempotencyKey('dsh-import')
    });
    if (result.status !== 'imported' || !result.revision) {
      const reason = result.findings?.[0];
      const detail = reason
        ? [reason.path, reason.code && DSH_FINDING_MESSAGES[reason.code]]
            .filter(Boolean)
            .map((part) => copy(part))
            .join(' — ')
        : '';
      setError([copy(DSH_FINDING_FALLBACK), detail].filter(Boolean).join(' '));
      return;
    }
    await install(result.revision);
  }

  function controls(plugin: MarketPlugin) {
    return (
      <>
        <label>
          {copy('安装版本')}
          <Select
            aria-label={copy('安装版本')}
            value={versionOf(plugin)}
            disabled={busy}
            options={plugin.versions.map(({ version }) => ({ label: version, value: version }))}
            onChange={(value) => setVersions((previous) => ({ ...previous, [plugin.name]: value }))}
          />
        </label>
        <Button
          type={onBack ? 'primary' : 'default'}
          disabled={busy || !versionOf(plugin)}
          onClick={() => void operate(() => importPlugin(plugin))}
        >
          {copy('安装插件')}
        </Button>
      </>
    );
  }

  const title = copy('DSH 插件市场');
  const notice = error && (
    <StatusNotice as="p" tone="error" role="alert">
      {error}
    </StatusNotice>
  );
  const indexForm = (
    <>
      <p>{copy('输入市场索引地址，选择插件版本。安装前会检查兼容性。')}</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setError('');
          void operate(async () => {
            const value = await apiCommand<Market>('/api/v1/plugins/markets/dsh/index', {
              indexUrl
            });
            setMarket({ url: indexUrl, value });
            setVersions({});
            setSearch('');
          });
        }}
      >
        <label>
          {copy('市场索引地址')}
          <Input
            type="url"
            size="large"
            required
            value={indexUrl}
            disabled={busy}
            onChange={(event) => setIndexUrl(event.target.value)}
            placeholder="https://example.com/index.json"
          />
        </label>
        <Button
          type={onBack ? 'primary' : 'default'}
          htmlType="submit"
          disabled={busy || !indexUrl}
        >
          {copy('读取市场')}
        </Button>
      </form>
    </>
  );
  if (onBack)
    return (
      <PluginAddPage title={title} busy={busy} onBack={onBack}>
        {notice}
        {market ? (
          <>
            <label className="plugin-add-search">
              {copy('搜索')}
              <UnifiedSearchInput
                presentation="large"
                placeholder={copy('搜索插件')}
                value={search}
                onChange={setSearch}
                showLeadingIcon={false}
              />
            </label>
            {!matches?.length && <p role="status">{copy('没有匹配的插件')}</p>}
            {matches?.map((plugin) => (
              <Disclosure key={plugin.name} className="plugin-add-result">
                <Disclosure.Summary ref={matches.length === 1 ? singleResult : null}>
                  <strong>{localize(plugin.title) || plugin.name}</strong>
                  <span>{localize(plugin.description)}</span>
                  <img src={chevron} alt="" />
                </Disclosure.Summary>
                <div>
                  <code>{plugin.name}</code>
                  {controls(plugin)}
                </div>
              </Disclosure>
            ))}
            <div className="plugin-add-row">
              <strong>{copy('来源')}</strong>
              <span title={market.url}>{localize(market.value.title) || market.url}</span>
              <Button
                disabled={busy}
                type="link"
                presentation="inline-inherit"
                onClick={() => {
                  setError('');
                  setMarket(null);
                }}
              >
                {copy('更换')}
              </Button>
            </div>
          </>
        ) : (
          indexForm
        )}
        {communityAction && (
          <div className="plugin-add-row">
            <strong>{copy('社区账号')}</strong>
            <Button
              presentation="inline-inherit"
              type="text"
              disabled={busy}
              onClick={communityAction.run}
            >
              {communityAction.label === '关联社区账号'
                ? copy('关联账号')
                : copy(communityAction.label)}
              <img src={chevron} alt="" />
            </Button>
          </div>
        )}
        {matches?.length === 1 && (
          <footer className="plugin-add-view">
            <Button
              type="primary"
              presentation="catalog-primary"
              disabled={busy}
              onClick={() => {
                singleResult.current?.focus();
                singleResult.current?.click();
              }}
            >
              {copy('查看插件')}
            </Button>
          </footer>
        )}
      </PluginAddPage>
    );
  return (
    <section className="plugin-market-source" aria-label={title}>
      {notice}
      <h2>{title}</h2>
      {indexForm}
      {market && (
        <>
          <h3>{localize(market.value.title)}</h3>
          <ul className="plugin-library-list">
            {market.value.plugins.map((plugin) => (
              <li key={plugin.name}>
                <div>
                  <strong>{localize(plugin.title) || plugin.name}</strong>
                  <p>{localize(plugin.description)}</p>
                </div>
                {controls(plugin)}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

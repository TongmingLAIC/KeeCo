import { useMemo, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { modelServiceDirectory } from '@keeco/contracts/omniroute/model-service-setup';
import {
  Button,
  ContentState,
  IconButton,
  LoadFailure,
  UnifiedSearchInput
} from '@keeco/components/basic';
import { ProviderMark } from '@keeco/components/advanced/ProviderConnectionFields';
import { MobileActionBar } from '@keeco/components/mobile/MobileActionBar';
import { useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import { MobileTopBar } from '@keeco/components/mobile/MobileTopBar';
import type { SelfMaasCatalogView, SelfMaasProviderView } from '@keeco/shared/api';
import { useSelfMaasModels, useSelfMaasProviders } from '@keeco/shared/hooks';
import { useModelServices } from '@keeco/shared/hooks/modelServices';
import { useUserDefaultModel } from '@keeco/shared/hooks/useUserDefaultModel';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { modelServiceText } from '@keeco/shared/modelServicePresentation';
import next from '@keeco/shared/assets/mobile/chevronRight.svg';
import more from '@keeco/shared/assets/mobile/search/more.svg';
import settings from '@keeco/shared/assets/mobile/sidebar/settings.svg';
import plus from '@keeco/shared/assets/mobile/projects/plus.svg';
import glm from '@keeco/shared/assets/mobile/models/glm.svg';
import glmDetail from '@keeco/shared/assets/mobile/models/glmDetail.svg';
import coding from '@keeco/shared/assets/mobile/models/coding.svg';
import deep from '@keeco/shared/assets/mobile/models/deep.svg';
import ali from '@keeco/shared/assets/mobile/models/ali.svg';
import dou from '@keeco/shared/assets/mobile/models/dou.svg';
import openai from '@keeco/shared/assets/mobile/models/openai.svg';
import custom from '@keeco/shared/assets/mobile/models/custom.svg';
import customLarge from '@keeco/shared/assets/mobile/models/customLarge.svg';
import { ModelSetupWizard } from '../onboarding/ModelConnectionForm';
import key from '@keeco/shared/assets/mobile/models/key.svg';
import modelIcon from '@keeco/shared/assets/mobile/models/model.svg';
import history from '@keeco/shared/assets/mobile/models/history.svg';
import layers from '@keeco/shared/assets/mobile/models/layers.svg';
import { ModelServiceConnectionDialog } from '../model-services/ModelServiceConnectionDialog';
import {
  operationNames,
  connectionReady as ready,
  savedService,
  servicesForHost,
  serviceStatus,
  type Service
} from '../model-services/serviceDirectory';
import { EditService, PersonalModelSettings } from '../pages/PersonalModelSettings';
import { SelfModelDialog } from '../pages/SelfModelDialog';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import '@keeco/components/mobile/MobileModelHero.css';
import './MobileModelServices.css';

const brands = new Map([
  ['Model/keeco/zhipu', { label: '智谱 GLM', subtitle: '智谱标准 API', icon: glm }],
  ['Model/keeco/deepseek', { label: 'DeepSeek', subtitle: 'DeepSeek API', icon: deep }],
  ['Model/keeco/volcengine-ark', { label: '豆包', subtitle: '火山方舟', icon: dou }],
  ['Model/keeco/alibaba-cn', { label: '通义千问', subtitle: '阿里云百炼', icon: ali }],
  ['Model/keeco/openai', { label: 'OpenAI', subtitle: 'OpenAI API', icon: openai }]
]);

function titleOf(service: Service) {
  const { definition } = service;
  const brand = brands.get(definition.id);
  return brand ? copy(brand.label) : modelServiceText(definition.title, definition.titles);
}

const path = (values: Record<string, string> = {}) =>
  '?' + new URLSearchParams({ tab: 'services', ...values });
const manage = path({ view: 'connections' });
const directory = path({ view: 'directory' });
const modelName = (item: SelfMaasCatalogView) =>
  item.displayName || item.upstreamModelName || item.upstreamModelId;
const mark = (src: string) => (
  <img alt="" src={src} className={src === openai ? 'mobile-service-openai' : undefined} />
);
const icon = (src: string) => <span className="mobile-model-icon">{mark(src)}</span>;

function nextPage({ state }: ReturnType<typeof useLocation>) {
  return {
    ...state,
    modelPage: true,
    ...(state?.fromModelSetup && { modelSetupDepth: (state.modelSetupDepth ?? 1) + 1 })
  };
}

function Row({
  to,
  logo,
  name,
  detail,
  status
}: {
  to: string;
  logo: ReactNode;
  name: string;
  detail?: string | undefined;
  status?: string | undefined;
}) {
  const location = useLocation();
  return (
    <Link to={to} state={nextPage(location)}>
      {logo}
      <span className="mobile-model-copy">
        <strong>{name}</strong>
        {detail && <small>{detail}</small>}
      </span>
      {status && <small className="mobile-model-badge">{status}</small>}
      {mark(next)}
    </Link>
  );
}

function ServiceConnections({
  providers,
  models,
  edit
}: {
  providers: SelfMaasProviderView[];
  models: SelfMaasCatalogView[] | undefined;
  edit: (provider: SelfMaasProviderView) => string;
}) {
  return (
    <section>
      <h2>{copy('已保存的连接')}</h2>
      {providers.length ? (
        providers.map((provider) => {
          const brand = brands.get(savedService(provider)?.id ?? '');
          const count = models?.filter(
            (model) => model.providerId === provider.id && model.status === 'enabled'
          ).length;
          return (
            <div className="mobile-model-rows" key={provider.id}>
              <Row
                to={path({ provider: provider.id })}
                name={provider.alias || provider.name}
                logo={
                  brand ? (
                    mark(brand.icon)
                  ) : (
                    <ProviderMark name={provider.name} address={provider.baseUrl} />
                  )
                }
                detail={
                  ready(provider) && count !== undefined
                    ? copy('已启用 {{count}} 个模型', { count })
                    : serviceStatus(provider)
                }
                status={ready(provider) ? copy('已配置') : undefined}
              />
              <Row
                to={edit(provider)}
                name={copy('编辑连接')}
                logo={icon(key)}
                detail={copy('管理 API 地址与密钥')}
              />
            </div>
          );
        })
      ) : (
        <ContentState title={copy('尚未连接服务')} />
      )}
    </section>
  );
}

function ManageModels({
  provider,
  models,
  edit,
  add
}: {
  provider: SelfMaasProviderView;
  models: SelfMaasCatalogView[];
  edit: string;
  add: string;
}) {
  const defaults = useUserDefaultModel();
  const brand = brands.get(savedService(provider)?.id ?? '');
  const current =
    defaults.isSuccess && models.find((entry) => entry.id === defaults.data?.effectiveModelId);
  const label = provider.alias || provider.name;
  return (
    <section className="mobile-service-manage">
      <h2>
        {brand ? (
          mark(brand.icon === glm ? glmDetail : brand.icon)
        ) : (
          <ProviderMark name={provider.name} address={provider.baseUrl} />
        )}
        {label}
      </h2>
      <p>
        {serviceStatus(provider)} · {copy('{{count}} 个模型', { count: models.length })}
      </p>
      <div className="mobile-model-rows">
        <Row to={edit} name={copy('服务')} logo={icon(layers)} status={copy('编辑连接')} />
        {defaults.isError && (
          <LoadFailure title={copy('默认模型读取失败')} onRetry={defaults.refetch} />
        )}
        {models.map((entry) => (
          <Row
            key={entry.id}
            to={path({ model: entry.id })}
            name={current && current.id === entry.id ? copy('默认模型') : modelName(entry)}
            logo={icon(layers)}
            status={
              current && current.id === entry.id
                ? modelName(entry)
                : copy(entry.status === 'enabled' ? '已启用' : '已停用')
            }
          />
        ))}
        {ready(provider) ? (
          <Row to={add} name={copy('模型')} logo={icon(layers)} status={copy('添加模型')} />
        ) : (
          <p>{copy('连接未启用或密钥不可用，请先编辑连接。')}</p>
        )}
      </div>
    </section>
  );
}

export function MobileModelServices({ onDefaultSaved }: { onDefaultSaved(): void }) {
  const [busy, setBusy] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();
  const shell = useSharedSessionLayout();
  const [params, setParams] = useSearchParams();
  const serviceId = params.get('service');
  const providerId = params.get('provider');
  const modelId = params.get('model');
  const choice = params.get('connect');
  const edit = params.get('edit');
  const adding = params.has('add');
  const search = params.get('q') ?? '';
  const view = params.get('view');
  const management =
    view === 'connections' ||
    (!view &&
      !serviceId &&
      !providerId &&
      !modelId &&
      !choice &&
      !search &&
      location.state?.fromModelOverview === true);
  const expanded = view === 'directory' || !!search || choice === 'directory';
  const selection = !!(providerId || modelId);
  const customPage = choice === 'custom' && !selection && !serviceId && !management;
  const fromSetup = location.state?.fromModelSetup === true;
  const listing = !management && !serviceId && !selection;
  const readSaved = !listing || !!edit || !!search;
  const providers = useSelfMaasProviders({ enabled: readSaved, retry: false });
  const models = useSelfMaasModels({ enabled: readSaved, retry: false });
  const directoryQuery = useModelServices();
  const registry = modelServiceDirectory.catalog();
  const services = useMemo(() => servicesForHost(registry), [registry]);
  const selected = services.find(({ definition }) => definition.id === serviceId);
  const offered = (selected?.offerings ?? services.flatMap((entry) => entry.offerings)).find(
    (entry) => entry.key === choice
  );
  const featured = [...brands.keys()].flatMap((id) =>
    services.filter((s) => s.definition.id === id)
  );
  const query = search.trim().toLowerCase();
  const matches = (values: (string | undefined)[]) =>
    values.some((value) => value?.toLowerCase().includes(query));
  const catalog = expanded
    ? services.filter((service) =>
        matches([
          titleOf(service),
          service.definition.name,
          brands.get(service.definition.id)?.subtitle,
          ...service.offerings.flatMap((o) => [
            o.key,
            modelServiceText(o.label, o.labels),
            o.baseUrl
          ])
        ])
      )
    : featured;
  const all = providers.isSuccess ? providers.data : [];
  const data = models.isSuccess ? models.data : undefined;
  const model = data?.find((entry) => entry.id === modelId);
  const provider = all.find((entry) => entry.id === (providerId ?? model?.providerId));
  const saved = all.filter((entry) => {
    if (serviceId) return savedService(entry)?.id === serviceId;
    return (
      !query ||
      matches([
        entry.name,
        entry.alias,
        entry.baseUrl,
        ...(data ?? [])
          .filter((m) => m.providerId === entry.id)
          .flatMap((m) => [modelName(m), m.upstreamModelId])
      ])
    );
  });
  const editing = selection
    ? provider?.id === edit
      ? provider
      : undefined
    : saved.find((entry) => entry.id === edit);
  const title = copy(
    customPage ? '连接模型服务' : modelId ? '模型设置' : providerId ? '管理模型' : '模型服务'
  );
  const go = (to: string) => navigate(to, { state: nextPage(location) });
  const back = () => {
    if (busy || !(shell?.beforeNavigate?.() ?? true)) return;
    if (location.state?.modelPage || location.state?.fromModelOverview || fromSetup) {
      navigate(-1);
      return;
    }
    const parent =
      modelId && provider
        ? path({ provider: provider.id })
        : selection
          ? manage
          : customPage || management || serviceId || expanded
            ? path()
            : '/settings/models';
    navigate(
      location.state?.settingsReturnTo === '/market' && (!selection || search) && !customPage
        ? '/market'
        : parent,
      { replace: true, state: location.state }
    );
  };
  const parts = {
    title: (
      <span className="mobile-model-title" data-android={androidPresentation() || undefined}>
        {selected && !selection ? titleOf(selected) : title}
      </span>
    ),
    back: { label: copy('返回'), onBack: back },
    actions:
      !customPage && (listing || management) ? (
        <IconButton
          htmlType="button"
          label={copy(management ? '添加连接' : '管理连接')}
          icon={mark(management ? plus : settings)}
          onClick={() => go(management ? path({ view: 'providers' }) : manage)}
        />
      ) : (
        <></>
      )
  };
  const { chrome, hoisted } = useMobilePageChrome(parts);
  const queryPath = (values: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(values)) next.set(key, value);
    return '?' + next;
  };
  const closeDialog = () => {
    if (location.state?.modelPage) navigate(-1);
    else {
      const next = new URLSearchParams(params);
      for (const k of ['connect', 'edit', 'add']) next.delete(k);
      setParams(next, { replace: true, state: location.state });
    }
  };
  const connected = (saved: boolean, connection?: SelfMaasProviderView) => {
    if (saved) onDefaultSaved();
    if (saved && fromSetup) return;
    if (!connection) return closeDialog();
    navigate(path({ provider: connection.id }), {
      replace: true,
      state: { ...location.state, fromModelSetup: false }
    });
  };
  const add = selected?.offerings.find((item) => item.key === 'bigmodel') ?? selected?.offerings[0];
  const addLink = add ? queryPath({ connect: add.key }) : path({ view: 'providers' });
  const savedError = readSaved && (providers.isError || models.isError);
  const pending = readSaved && (providers.isPending || models.isPending);
  const directoryError = directoryQuery.isError && !selection && !management;
  const count = data?.filter(
    (m) => m.status === 'enabled' && saved.some((p) => p.id === m.providerId && ready(p))
  ).length;
  const connections = (
    <ServiceConnections
      providers={saved}
      models={data}
      edit={(item) => queryPath({ edit: item.id })}
    />
  );
  const servicesLink = path({ view: 'providers' });
  const action = (label: string, to?: string) => (
    <MobileActionBar
      className="mobile-model-actions"
      primary={
        <Button mobileAction="primary" block onClick={to ? () => go(to) : back}>
          {copy(label)}
        </Button>
      }
    />
  );
  return (
    <main className="model-settings-page mobile-model-overview mobile-services" aria-label={title}>
      {hoisted ? chrome : <MobileTopBar {...parts} />}
      {!customPage && savedError && (
        <LoadFailure
          title={copy(providers.isError ? '模型服务读取失败' : '模型列表读取失败')}
          onRetry={() => Promise.all([providers.refetch(), models.refetch()])}
        />
      )}
      {!customPage && pending && <ContentState busy title={copy('读取中')} />}
      {directoryError ? (
        <LoadFailure title={copy('模型服务读取失败')} onRetry={directoryQuery.refetch} />
      ) : customPage ? (
        <section className="mobile-model-custom">
          <button
            type="button"
            className="mobile-model-custom-provider"
            onClick={back}
            disabled={busy}
          >
            {mark(customLarge)}
            <span className="mobile-model-copy">
              <strong>{copy('自定义服务')}</strong>
              <small>{copy('填写兼容的 API 地址')}</small>
            </span>
            {mark(next)}
          </button>
          <ModelSetupWizard
            embedded
            manage
            mobilePage
            fixedChoice="custom"
            storageKey="model-service-settings"
            chatSetup={fromSetup}
            onBusyChange={setBusy}
            onClose={back}
            onConnected={connected}
          />
        </section>
      ) : selection ? (
        !savedError &&
        !pending &&
        (!provider || (modelId && (!model || model.providerId !== provider.id)) ? (
          <ContentState
            title={copy(modelId ? '此模型已不可用' : '连接已不可用')}
            actions={<Link to={manage}>{copy('全部服务')}</Link>}
          />
        ) : (
          <>
            {model ? (
              <>
                {!ready(provider) && <p>{serviceStatus(provider)}</p>}
                <PersonalModelSettings key={model.id} view="services" focusedModel={model} />
              </>
            ) : (
              <ManageModels
                provider={provider}
                models={(data ?? []).filter((m) => m.providerId === provider.id)}
                edit={queryPath({ edit: provider.id })}
                add={queryPath({ add: 'model' })}
              />
            )}
            {action('完成')}
          </>
        ))
      ) : management ? (
        <>
          <Link className="mobile-model-hero" to={servicesLink} state={nextPage(location)}>
            <strong>{copy('我的连接')}</strong>
            {count !== undefined && <small>{copy('已启用 {{count}} 个模型', { count })}</small>}
          </Link>
          {providers.isSuccess && connections}
          <section>
            <h2>{copy('服务商')}</h2>
            <div className="mobile-model-rows">
              <Row
                to={servicesLink}
                name={copy('服务商目录')}
                detail={copy('选择其他模型来源')}
                logo={icon(modelIcon)}
              />
              {hostCapability('modelOperations') && (
                <Row
                  to="?tab=history"
                  name={copy('使用记录')}
                  detail={copy('查看最近调用')}
                  logo={icon(history)}
                />
              )}
            </div>
          </section>
          {action('添加连接', servicesLink)}
        </>
      ) : serviceId ? (
        selected ? (
          <>
            <Link
              className="mobile-model-hero"
              to={saved.length === 1 ? path({ provider: saved[0]!.id }) : addLink}
              state={nextPage(location)}
            >
              <strong>{titleOf(selected)}</strong>
              {providers.isSuccess && (
                <small>{copy('已保存 {{count}} 个连接', { count: saved.length })}</small>
              )}
            </Link>
            {providers.isSuccess && connections}
            <section>
              <h2>{copy('连接方式')}</h2>
              <div className="mobile-model-rows">
                {selected.offerings.map((item) => (
                  <Row
                    key={item.key}
                    to={queryPath({ connect: item.key })}
                    name={modelServiceText(item.label, item.labels)}
                    detail={operationNames([item]).join('、')}
                    logo={
                      item.key === 'glm-cn' ? (
                        mark(coding)
                      ) : item.key === 'bigmodel' ? (
                        icon(custom)
                      ) : (
                        <ProviderMark name={item.label} address={item.baseUrl} />
                      )
                    }
                  />
                ))}
              </div>
            </section>
            {action('添加连接', addLink)}
          </>
        ) : (
          <ContentState
            busy={directoryQuery.isLoading}
            title={copy(directoryQuery.isLoading ? '读取中' : '服务商暂不可用')}
          />
        )
      ) : (
        <>
          <Link
            className="mobile-model-hero"
            to={featured[0] ? path({ service: featured[0].definition.id }) : directory}
            state={nextPage(location)}
          >
            <strong>{copy('模型服务')}</strong>
            <small>{copy('选择提供 API Key 的服务商')}</small>
          </Link>
          <section className="mobile-service-directory">
            <header>
              <h2>{copy(choice === 'directory' ? '供应商目录' : '服务商')}</h2>
              <Link to={manage} state={nextPage(location)}>
                {copy('管理连接')}
                {mark(more)}
              </Link>
            </header>
            {expanded && (
              <UnifiedSearchInput
                presentation="mobile"
                type="search"
                allowClear
                aria-label={copy('搜索模型或供应商')}
                placeholder={copy('搜索模型或供应商')}
                value={search}
                onChange={(q) =>
                  setParams(
                    { tab: 'services', view: 'directory', q },
                    { replace: true, state: location.state }
                  )
                }
              />
            )}
            {query && saved.length > 0 && (
              <div className="mobile-model-rows">
                {saved.map((entry) => (
                  <Row
                    key={entry.id}
                    to={path({ provider: entry.id })}
                    name={entry.alias || entry.name}
                    detail={serviceStatus(entry)}
                    logo={<ProviderMark name={entry.name} address={entry.baseUrl} />}
                  />
                ))}
              </div>
            )}
            <div className="mobile-model-rows">
              {catalog.map((entry) => {
                const brand = brands.get(entry.definition.id);
                return (
                  <Row
                    key={entry.definition.id}
                    to={path({ service: entry.definition.id })}
                    name={titleOf(entry)}
                    detail={
                      brand ? copy(brand.subtitle) : operationNames(entry.offerings).join(' · ')
                    }
                    logo={
                      brand ? (
                        mark(brand.icon)
                      ) : (
                        <ProviderMark
                          name={entry.definition.title}
                          address={entry.offerings[0]!.baseUrl}
                        />
                      )
                    }
                  />
                );
              })}
              {matches(['custom', copy('自定义服务')]) && (
                <Row
                  to={queryPath({ connect: 'custom' })}
                  logo={<span className="mobile-model-brand">{mark(custom)}</span>}
                  name={copy('自定义服务')}
                  detail={copy('填写兼容的 API 地址')}
                />
              )}
            </div>
            {query &&
              !catalog.length &&
              !saved.length &&
              !matches(['custom', copy('自定义服务')]) &&
              !pending &&
              !savedError && <ContentState title={copy('没有匹配的模型服务')} />}
            {!expanded && services.length > featured.length && (
              <Link className="mobile-services-more" to={directory} state={nextPage(location)}>
                {copy('更多供应商')}
                {mark(more)}
              </Link>
            )}
          </section>
        </>
      )}
      {!customPage && editing && (
        <EditService service={editing} onClose={closeDialog} onSaved={closeDialog} />
      )}
      {adding && provider && ready(provider) && data && (
        <SelfModelDialog
          provider={provider}
          models={data.filter((m) => m.providerId === provider.id)}
          onClose={closeDialog}
        />
      )}
      {choice &&
        !customPage &&
        choice !== 'directory' &&
        !selection &&
        !directoryError &&
        (choice === 'custom' || offered ? (
          <ModelServiceConnectionDialog
            key={choice}
            choice={choice}
            route={offered?.route}
            onClose={closeDialog}
            chatSetup={fromSetup}
            onConnected={connected}
          />
        ) : (
          !directoryQuery.isLoading && <ContentState title={copy('服务商暂不可用')} />
        ))}
    </main>
  );
}

import { ModelUsageHistory } from './ModelUsageHistory';
import { ModelUsageSummary } from './ModelUsageSummary';
import { ConfigProvider, IconButton, UnifiedSearchInput } from '@keeco/components/basic';
import { useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { useRouteReturn } from '@keeco/shared/hooks/useRouteReturn';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import plus from '@keeco/shared/assets/mobile/projects/plus.svg';
import { useRef, useState } from 'react';
import { ProviderDirectory } from '@keeco/components/advanced/ProviderConnectionFields';
import { DefaultModelSetup } from '../onboarding/DefaultModelSetup';
import { ModelServiceConnectionDialog } from '../model-services/ModelServiceConnectionDialog';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import type { SelfMaasProviderView } from '@keeco/shared/api';
import { useSelfMaasModels } from '@keeco/shared/hooks';
import { useModelServiceCatalog } from '@keeco/shared/hooks/modelServices';
import { operationProviderChoices } from '@keeco/shared/modelConfiguration';
import { SelfModelDialog } from '../pages/SelfModelDialog';
import { startupModelKey } from '../onboarding/modelReadiness';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { useSettingsLayout } from '@keeco/components/advanced/SettingsLayout';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId, authSubjectKind } from '@keeco/shared/auth/subject';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { PersonalModelSettings } from '../pages/PersonalModelSettings';
import { discoverContributions, uniqueEntries } from '@keeco/shared/pluginUI/discovery';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { MobileVoiceSettings } from './MobileVoiceSettings';
import { MobileModelOverview } from './MobileModelOverview';
import { MobileModelServices } from './MobileModelServices';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import './ModelSettingsPage.css';

const redirects = uniqueEntries(
  'settings.modelRedirects',
  discoverContributions<{ tab: string; href: string }>(
    'settings.modelRedirects',
    import.meta.glob(
      '../../../../packages/plugins/src/modules/**/client/contributions/settings.modelRedirects.ts',
      { eager: true, import: 'default' }
    )
  ).map(({ tab, href }) => [tab, href] as const)
);

export default function ModelSettingsPage() {
  useInterfaceLanguage();
  const layout = useSettingsLayout();
  const compact = useMobileForm();
  const historyAvailable = hostCapability('modelOperations');
  const shell = useSharedSessionLayout();
  const { user } = useAuth();
  const subjectId = authSubjectId(user);
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { back, backTo } = useRouteReturn();
  const connect = params.get('connect');
  const fromSetup = location.state?.fromModelSetup === true;
  const openConnection = (choice?: string) => {
    if (!choice && (shell?.beforeNavigate?.() === false || back())) return;
    const next = new URLSearchParams(params);
    next.set('tab', 'services');
    if (choice) next.set('connect', choice);
    else next.delete('connect');
    setParams(next, {
      replace: !choice || Boolean(connect && connect !== 'directory'),
      state: choice ? location.state : { ...location.state, fromModelSetup: false }
    });
  };
  const configure = () =>
    setParams(
      { tab: 'services', connect: 'directory' },
      { state: { ...location.state, fromModelSetup: true } }
    );
  const requested = params.get('tab');
  const tabs = ['defaults', 'services', 'history', 'voice'] as const;
  type ModelSettingsTab = (typeof tabs)[number];
  const active: ModelSettingsTab =
    requested === 'connected'
      ? 'services'
      : tabs.includes(requested as ModelSettingsTab)
        ? (requested as ModelSettingsTab)
        : 'defaults';
  const selectTab = (tab: (typeof tabs)[number]) =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete('connect');
        if (tab === 'defaults') next.delete('tab');
        else next.set('tab', tab);
        return next;
      },
      { state: { ...location.state, fromModelSetup: false } }
    );
  const overview = compact && !requested;
  const services = compact && active === 'services';
  const defaultSaved = () => {
    if (subjectId) {
      void queryClient.invalidateQueries({
        queryKey: [authSubjectKind(user), subjectId, 'default-model']
      });
      void queryClient.invalidateQueries({ queryKey: startupModelKey(subjectId) });
    }
    if (!fromSetup || shell?.beforeNavigate?.() === false) return;
    const returned = backTo(({ pathname, search }) => {
      const tab = new URLSearchParams(search).get('tab');
      return pathname !== '/settings/models' || (tab !== 'services' && tab !== 'connected');
    });
    if (!returned)
      navigate('/settings/models', {
        replace: true,
        state: { ...location.state, fromModelSetup: false }
      });
  };
  const items = [
    { key: 'defaults', label: interfaceCopy('默认模型') },
    { key: 'services', label: interfaceCopy('模型服务') },
    { key: 'history', label: interfaceCopy('使用记录') },
    { key: 'voice', label: interfaceCopy('语音输入') }
  ] as const;
  const title = overview ? interfaceCopy('模型') : items.find((item) => item.key === active)?.label;
  const { chrome } = useMobilePageChrome(
    {
      title: (
        <span className="mobile-model-title" data-android={androidPresentation() || undefined}>
          {title}
        </span>
      ),
      back: overview
        ? undefined
        : {
            label: interfaceCopy('返回'),
            onBack: () => {
              if (shell?.beforeNavigate?.() === false || back()) return;
              navigate('/settings/models', { replace: true, state: location.state });
            }
          },
      actions:
        overview || active === 'voice' ? (
          <IconButton
            htmlType="button"
            label={interfaceCopy('添加模型服务')}
            onClick={configure}
            icon={<img src={plus} alt="" />}
          />
        ) : (
          <></>
        )
    },
    compact && !services
  );
  const redirect = requested && redirects.get(requested);
  if ((active === 'history' || redirect) && !historyAvailable)
    return <Navigate replace to="/settings/models" state={location.state} />;
  if (redirect) return <Navigate replace state={location.state} to={redirect} />;
  if (services)
    return (
      <ConfigProvider
        modal={{
          classNames: {
            root: 'mobile-model-dialog',
            container: 'mobile-model-container',
            title: 'mobile-model-heading',
            footer: 'mobile-model-footer',
            close: 'mobile-model-close'
          }
        }}
        form={{ labelWrap: true, classNames: { label: 'mobile-model-label' } }}
        input={{ classNames: { root: 'mobile-model-control' } }}
        select={{ classNames: { root: 'mobile-model-control' } }}
        inputNumber={{ classNames: { root: 'mobile-model-control' } }}
      >
        <MobileModelServices
          key={JSON.stringify([subjectId, user?.tenantId])}
          onDefaultSaved={defaultSaved}
        />
      </ConfigProvider>
    );
  const voiceSettings = (
    <div className="keeco-appearance">
      <SlotOutlet
        name="plugin.settings"
        entryKey="speech"
        owner={{ scopeKey: subjectId ?? 'voice-settings' }}
        fallback={
          <p role="status">
            {interfaceCopy('请在插件中启用语音与录制能力。')}{' '}
            <Link to="/settings/capabilities/plugins" state={location.state}>
              {interfaceCopy('管理插件')}
            </Link>
          </p>
        }
      />
    </div>
  );
  if (overview)
    return (
      <main
        className="model-settings-page mobile-model-overview"
        aria-label={interfaceCopy('模型')}
      >
        {chrome}
        <MobileModelOverview
          key={subjectId}
          onConfigure={configure}
          historyAvailable={historyAvailable}
        />
      </main>
    );
  return (
    <main
      className="model-settings-page"
      data-mobile-model={compact ? active : undefined}
      aria-label={interfaceCopy('模型')}
    >
      {chrome}
      {!layout && <h1>{compact ? title : interfaceCopy('模型')}</h1>}
      {!compact && (
        <ViewTabs
          id="model-settings"
          panelId="model-settings-panel"
          appearance="segmented"
          label={interfaceCopy('模型')}
          value={active}
          onChange={selectTab}
          items={items.filter((item) => historyAvailable || item.key !== 'history')}
        />
      )}
      <div
        key={subjectId}
        role={compact ? 'region' : 'tabpanel'}
        id="model-settings-panel"
        aria-label={compact ? title : undefined}
        aria-labelledby={compact ? undefined : `model-settings-${active}-tab`}
      >
        {active === 'defaults' && <DefaultModelSetup inline onConfigure={configure} />}
        {active === 'services' && (
          <ProviderSettingsConnection
            choice={connect ?? 'directory'}
            fromSetup={fromSetup}
            openConnection={openConnection}
            onSaved={(saved) => {
              if (saved) defaultSaved();
              if (!fromSetup || !saved) openConnection();
            }}
          />
        )}
        {active === 'history' && (
          <>
            {!compact && <ModelUsageSummary />}
            <ModelUsageHistory active mobile={compact} />
          </>
        )}
        {active === 'voice' &&
          (compact ? (
            <MobileVoiceSettings historyAvailable={historyAvailable}>
              {voiceSettings}
            </MobileVoiceSettings>
          ) : (
            voiceSettings
          ))}
      </div>
    </main>
  );
}

function ProviderSettingsConnection({
  choice,
  fromSetup,
  openConnection,
  onSaved
}: {
  choice: string;
  fromSetup: boolean;
  openConnection(choice?: string): void;
  onSaved(defaultSaved: boolean): void;
}) {
  const [search, setSearch] = useState('');
  const [addingTo, setAddingTo] = useState<SelfMaasProviderView>();
  // The dialog needs the service's registered models to mark the ones already added.
  const models = useSelfMaasModels();
  const registry = useModelServiceCatalog();
  const route = fromSetup
    ? undefined
    : operationProviderChoices(registry).find(({ id }) => id === choice);
  const services = useRef<HTMLDivElement>(null);
  return (
    <div className="model-settings-services" ref={services}>
      <div className="provider-directory-tools">
        <UnifiedSearchInput
          type="search"
          aria-label={interfaceCopy('搜索模型或供应商')}
          placeholder={interfaceCopy('搜索模型或供应商')}
          value={search}
          onChange={setSearch}
          allowClear
        />
      </div>
      <PersonalModelSettings view="services" sharedSearch={search} />
      <section className="model-settings-directory" aria-label={interfaceCopy('供应商目录')}>
        <h2>{interfaceCopy('供应商目录')}</h2>
        <ProviderDirectory
          sharedSearch={search}
          includeOperations={!fromSetup}
          onChange={openConnection}
        />
      </section>
      <ModelServiceConnectionDialog
        choice={choice}
        route={route}
        chatSetup={fromSetup}
        onConnected={onSaved}
        onClose={() => {
          openConnection();
          requestAnimationFrame(() => {
            const section = services.current;
            const trigger =
              section?.querySelector<HTMLElement>(`[data-choice="${choice}"]`) ??
              section?.querySelector<HTMLElement>('input');
            trigger?.focus();
          });
        }}
        hidden={Boolean(addingTo)}
        onAddModel={setAddingTo}
      />
      {addingTo && (
        <SelfModelDialog
          provider={addingTo}
          models={(models.data ?? []).filter((model) => model.providerId === addingTo.id)}
          onClose={() => setAddingTo(undefined)}
        />
      )}
    </div>
  );
}

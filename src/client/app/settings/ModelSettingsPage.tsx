import { ModelUsageHistory } from './ModelUsageHistory';
import { UnifiedSearchInput } from '@keeco/components/basic';
import { useRef, useState } from 'react';
import { ProviderDirectory } from '@keeco/components/advanced/ProviderConnectionFields';
import { DefaultModelSetup } from '../onboarding/DefaultModelSetup';
import { ModelServiceConnectionDialog } from '../model-services/ModelServiceConnectionDialog';
import { Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import type { SelfMaasProviderView } from '@keeco/shared/api';
import { useSelfMaasModels } from '@keeco/shared/hooks';
import { SelfModelDialog } from '../pages/SelfModelDialog';
import { startupModelKey } from '../onboarding/modelReadiness';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { useSettingsLayout } from '@keeco/components/advanced/SettingsLayout';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId, authSubjectKind } from '@keeco/shared/auth/subject';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { PersonalModelSettings } from '../pages/PersonalModelSettings';
import { modelRoutingManagement } from '@keeco/plugins/model-routing/client';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import './ModelSettingsPage.css';

export default function ModelSettingsPage() {
  useInterfaceLanguage();
  const layout = useSettingsLayout();
  const { user } = useAuth();
  const subjectId = authSubjectId(user);
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const connect = params.get('connect');
  const fromSetup = location.state?.fromModelSetup === true;
  const openConnection = (choice?: string) => {
    const next = new URLSearchParams(params);
    next.set('tab', 'services');
    if (choice) next.set('connect', choice);
    else next.delete('connect');
    setParams(next, { replace: Boolean(connect), state: choice ? location.state : null });
  };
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
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.delete('connect');
      if (tab === 'defaults') next.delete('tab');
      else next.set('tab', tab);
      return next;
    });
  if (requested === 'routing') return <Navigate replace to={modelRoutingManagement.href} />;
  return (
    <main className="model-settings-page" aria-label={interfaceCopy('模型')}>
      {!layout && <h1>{interfaceCopy('模型')}</h1>}
      <ViewTabs
        id="model-settings"
        panelId="model-settings-panel"
        appearance="pills"
        label={interfaceCopy('模型')}
        value={active}
        onChange={selectTab}
        items={[
          { key: 'defaults', label: interfaceCopy('默认模型') },
          { key: 'services', label: interfaceCopy('模型服务') },
          { key: 'history', label: interfaceCopy('使用记录') },
          { key: 'voice', label: interfaceCopy('语音输入') }
        ]}
      />
      <div
        key={subjectId}
        role="tabpanel"
        id="model-settings-panel"
        aria-labelledby={`model-settings-${active}-tab`}
      >
        {active === 'defaults' && (
          <DefaultModelSetup
            inline
            onConfigure={() => {
              const next = new URLSearchParams({ tab: 'services', connect: 'directory' });
              setParams(next, { state: { fromModelSetup: true } });
            }}
          />
        )}
        {active === 'services' && (
          <ProviderSettingsConnection
            choice={connect ?? 'directory'}
            fromSetup={fromSetup}
            openConnection={openConnection}
            onSaved={(defaultSaved) => {
              if (defaultSaved && subjectId) {
                void queryClient.invalidateQueries({
                  queryKey: [authSubjectKind(user), subjectId, 'default-model']
                });
                void queryClient.invalidateQueries({ queryKey: startupModelKey(subjectId) });
              }
              if (fromSetup && defaultSaved) navigate(-1);
              else openConnection();
            }}
          />
        )}
        {active === 'history' && <ModelUsageHistory active />}
        {active === 'voice' && (
          <div className="keeco-appearance">
            <SlotOutlet
              name="plugin.settings"
              entryKey="speech"
              owner={{ scopeKey: subjectId ?? 'voice-settings' }}
              fallback={<p role="status">{interfaceCopy('请在插件中启用语音与录制能力。')}</p>}
            />
          </div>
        )}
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
        <ProviderDirectory sharedSearch={search} onChange={openConnection} />
      </section>
      <ModelServiceConnectionDialog
        choice={choice}
        chatSetup={fromSetup}
        onConnected={onSaved}
        onClose={() => {
          openConnection('directory');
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

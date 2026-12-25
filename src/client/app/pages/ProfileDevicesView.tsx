import { Suspense, useId, type ComponentType, type ReactNode } from 'react';
import { contributionEntries, uniqueEntries } from '@keeco/shared/pluginUI/discovery';
import { useLocation, useSearchParams } from 'react-router-dom';
import { ContentState } from '@keeco/components/basic';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ApplicationSurface } from '../plugins/runtime';
import ProfileDeviceConnections from './ProfileDeviceConnections';
import ProfileDevicesSection from './ProfileDevicesSection';

const views = contributionEntries<{
  key: string;
  label: string;
  Page: ComponentType<{ local: boolean; launch: ReactNode }>;
}>(
  'profile.deviceViews',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/profile.deviceViews.ts',
    { eager: true, import: 'default' }
  )
);
const byKey = uniqueEntries(
  'profile.deviceViews',
  views.map((entry) => [entry.value.key, entry] as const)
);
if (byKey.has('manage')) throw new Error('Reserved profile device view: manage');

export function ProfileDevicesView({ local }: { local: boolean }) {
  useInterfaceLanguage();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const id = useId();
  const selected = !params.has('connect') ? byKey.get(params.get('view') ?? '') : undefined;
  const view = selected?.value.key ?? 'manage';
  const Page = selected?.value.Page;
  return (
    <>
      {views.length > 0 && (
        <ViewTabs
          id={id}
          appearance="segmented"
          value={view}
          label={copy('设备视图')}
          panelId={`${id}-panel`}
          items={[
            { key: 'manage', label: copy('设备管理') },
            ...views.map(({ value: { key, label } }) => ({ key, label: copy(label) }))
          ]}
          onChange={(value) => {
            const next = new URLSearchParams(params);
            if (value !== 'manage') {
              next.set('view', value);
              next.delete('connect');
            } else next.delete('view');
            setParams(next, { state: location.state });
          }}
        />
      )}
      <div
        className="profile-devices-view"
        id={`${id}-panel`}
        role={views.length ? 'tabpanel' : undefined}
        aria-labelledby={views.length ? `${id}-${view}-tab` : undefined}
      >
        {Page && selected ? (
          <Suspense fallback={<ContentState busy title={copy('正在读取连接…')} />}>
            <Page
              local={local}
              launch={
                <ApplicationSurface
                  slot="plugin.launch"
                  pluginPackage={'@keeco/plugins/' + selected.owner}
                />
              }
            />
          </Suspense>
        ) : (
          <>
            <ProfileDeviceConnections />
            {!local && <ProfileDevicesSection />}
          </>
        )}
      </div>
    </>
  );
}

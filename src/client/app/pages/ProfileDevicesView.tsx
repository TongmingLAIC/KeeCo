import { lazy, Suspense, useId } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { ContentState } from '@keeco/components/basic';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ApplicationSurface } from '../plugins/runtime';
import ProfileDeviceConnections from './ProfileDeviceConnections';
import ProfileDevicesSection from './ProfileDevicesSection';

const ConnectionTopologyPage = lazy(
  () => import('@keeco/plugins/starmap/client/ConnectionTopologyPage')
);

export function ProfileDevicesView({ local }: { local: boolean }) {
  useInterfaceLanguage();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const id = useId();
  const view = params.get('view') === 'topology' && !params.has('connect') ? 'topology' : 'manage';
  return (
    <>
      <ViewTabs
        id={id}
        appearance="segmented"
        value={view}
        label={copy('设备视图')}
        panelId={`${id}-panel`}
        items={[
          { key: 'manage', label: copy('设备管理') },
          { key: 'topology', label: copy('KeeCo 链图') }
        ]}
        onChange={(value) => {
          const next = new URLSearchParams(params);
          if (value === 'topology') {
            next.set('view', 'topology');
            next.delete('connect');
          } else next.delete('view');
          setParams(next, { state: location.state });
        }}
      />
      <div
        className="profile-devices-view"
        id={`${id}-panel`}
        role="tabpanel"
        aria-labelledby={`${id}-${view}-tab`}
      >
        {view === 'topology' ? (
          <Suspense fallback={<ContentState busy title={copy('正在读取连接…')} />}>
            <ConnectionTopologyPage
              local={local}
              launch={
                <ApplicationSurface slot="plugin.launch" pluginPackage="@keeco/plugins/starmap" />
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

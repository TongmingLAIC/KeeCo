import { pluginDrawerSlots } from '@keeco/components/advanced/market/PluginWorkspaceDialog';
import { useContext, useId } from 'react';
import { AccountConnectionControls } from '@keeco/shared/pluginUI/catalogDetail';
import { useLocation, useSearchParams } from 'react-router-dom';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import { Drawer } from '@keeco/components/basic';
import {
  ConnectionActionButton,
  ConnectionActionPlacement
} from '@keeco/components/advanced/market/PluginAccountRow';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { LocalPeerConnections } from './LocalPeerConnections';

export type ConnectionSection = 'devices' | 'enterprise';

export function useConnectionManagement() {
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const section = params.get('connections');
  const manage = (value: ConnectionSection | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set('connections', value);
    else next.delete('connections');
    setParams(next, { replace: true, state: location.state });
  };
  return { section, manage };
}

export function ConnectionManagement({
  local,
  section,
  manage
}: ReturnType<typeof useConnectionManagement> & { local: boolean }) {
  const compact = useMobileForm();
  const account = useContext(AccountConnectionControls);
  const id = useId();
  if (!account) return null;
  const selected = local && section === 'enterprise' ? 'enterprise' : 'devices';
  const open = section === 'devices' || section === 'enterprise';
  const onClose = () => manage(null);
  const title = copy('管理连接');
  const content = local ? (
    <div className="local-peer">
      <ViewTabs
        appearance={compact ? 'segmented' : 'line'}
        layout={compact ? 'stretch' : 'default'}
        id={id}
        panelId={id + '-panel'}
        label={copy('管理连接')}
        value={selected}
        onChange={manage}
        items={[
          { key: 'devices', label: copy('设备连接') },
          { key: 'enterprise', label: copy('企业连接') }
        ]}
      />
      <div role="tabpanel" id={id + '-panel'} aria-labelledby={id + '-' + selected + '-tab'}>
        {selected === 'devices' ? <LocalPeerConnections showCurrentDevice /> : account}
      </div>
    </div>
  ) : (
    account
  );
  return (
    <>
      <ConnectionActionButton
        presentation="secondary-surface"
        variant="outlined"
        onClick={() => manage('devices')}
      >
        {title}
      </ConnectionActionButton>
      {compact ? (
        <BottomSheet
          className="keeco-sheet-actions mobile-connection-management"
          open={open}
          onClose={onClose}
          title={title}
        >
          <ConnectionActionPlacement.Provider value={local ? 'sheet' : undefined}>
            {content}
          </ConnectionActionPlacement.Provider>
        </BottomSheet>
      ) : (
        <Drawer
          classNames={pluginDrawerSlots}
          open={open}
          title={title}
          overlaySize="standard"
          destroyOnHidden
          onClose={onClose}
        >
          {content}
        </Drawer>
      )}
    </>
  );
}

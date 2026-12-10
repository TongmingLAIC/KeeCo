import { LocalPeerConnections } from '@keeco/plugins/connections/client/LocalPeerConnections';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { useEffect, useState, type ReactNode } from 'react';
import { Building2, ChevronRight, MonitorSmartphone } from 'lucide-react';
import { useAuth } from '@keeco/shared/auth';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import './ProfileConnectionsSection.css';
import { isLocalOwner } from '@keeco/shared/auth/subject';

export function nativeLinkSettings(key: 'enterprise-link' | 'device-link') {
  return '/settings/capabilities/plugins?plugin=' + encodeURIComponent('@keeco/plugins/' + key);
}

function ConnectionShortcut({
  plugin,
  label,
  icon
}: {
  plugin: 'enterprise-link' | 'device-link';
  label: string;
  icon: ReactNode;
}) {
  return (
    <Link className="native-link-shortcut" to={nativeLinkSettings(plugin)}>
      <span className="native-link-icon" aria-hidden>
        {icon}
      </span>
      <strong>{label}</strong>
      <ChevronRight size={17} aria-hidden />
    </Link>
  );
}

/** Account settings open the owning plugin, without a second pairing flow. */
export default function ProfileDeviceConnections() {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const [connectOnOpen] = useState(() => params.get('connect') === '1');
  useEffect(() => {
    if (!params.has('connect')) return;
    const next = new URLSearchParams(params);
    next.delete('connect');
    if (next.get('view') === 'topology') next.delete('view');
    setParams(next, { replace: true, state: location.state });
  }, [params, setParams, location.state]);
  return (
    <section
      className="connection-sources profile-device-connections"
      aria-label={copy('设备连接')}
    >
      {isLocalOwner(user) ? (
        <LocalPeerConnections
          connectOnOpen={connectOnOpen}
          showCurrentDevice
          unavailableAction={
            <ConnectionShortcut
              plugin="device-link"
              label={copy('启用设备连接')}
              icon={<MonitorSmartphone size={20} />}
            />
          }
        />
      ) : (
        <ConnectionShortcut
          plugin="device-link"
          label={copy('KeeCo 设备连接')}
          icon={<MonitorSmartphone size={20} />}
        />
      )}
      {isLocalOwner(user) && (
        <ConnectionShortcut
          plugin="enterprise-link"
          label={copy('KeeCo 企业连接')}
          icon={<Building2 size={20} />}
        />
      )}
    </section>
  );
}

import { LocalPeerConnections } from './LocalPeerConnections';
import type { CatalogManagementProvider } from '@keeco/shared/pluginUI/catalogManagement';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { useEffect, useState, type ReactNode } from 'react';
import { Building2, ChevronRight, MonitorSmartphone } from 'lucide-react';
import { useAuth } from '@keeco/shared/auth';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
type ConnectionLink = NonNullable<CatalogManagementProvider['accountConnectionHref']>;
import { isLocalOwner } from '@keeco/shared/auth/subject';

function ConnectionShortcut({
  href,
  section,
  label,
  icon
}: {
  href: ConnectionLink;
  section: 'devices' | 'enterprise';
  label: string;
  icon: ReactNode;
}) {
  return (
    <Link className="native-link-shortcut" to={href(section)!}>
      <span className="native-link-icon" aria-hidden>
        {icon}
      </span>
      <strong>{label}</strong>
      <ChevronRight size={17} aria-hidden />
    </Link>
  );
}

/** Account settings open the owning plugin, without a second pairing flow. */
export default function ProfileDeviceConnections({ href }: { href: ConnectionLink }) {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const [connectOnOpen] = useState(() => params.get('connect') === '1');
  const [detailOnOpen] = useState(() => params.get('peer'));
  useEffect(() => {
    if (!params.has('connect') && !params.has('peer')) return;
    const next = new URLSearchParams(params);
    next.delete('connect');
    next.delete('peer');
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
          detailOnOpen={detailOnOpen}
          showCurrentDevice
          unavailableAction={
            <ConnectionShortcut
              href={href}
              section="devices"
              label={copy('启用织星')}
              icon={<MonitorSmartphone size={20} />}
            />
          }
        />
      ) : (
        <ConnectionShortcut
          href={href}
          section="devices"
          label={copy('管理设备连接')}
          icon={<MonitorSmartphone size={20} />}
        />
      )}
      {isLocalOwner(user) && (
        <ConnectionShortcut
          href={href}
          section="enterprise"
          label={copy('管理企业连接')}
          icon={<Building2 size={20} />}
        />
      )}
    </section>
  );
}

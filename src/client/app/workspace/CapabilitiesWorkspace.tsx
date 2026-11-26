import { createContext, useContext, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation } from 'react-router-dom';
import { SidebarLink } from '@keeco/components/advanced/SidebarNavigation';
import { Badge } from '@keeco/components/basic';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { capabilitySection, capabilitySections } from './capabilitySections';
import { PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { CatalogMobileNavigation } from './CatalogMobileNavigation';
import { usePluginUpdates } from '../pages/usePluginUpdates';
import { useCompactViewport } from '../../shared/hooks/useCompactViewport';
import './CapabilitiesWorkspace.css';

const HeadingSlot = createContext<HTMLDivElement | null>(null);

export function CapabilityCatalogHeader({
  title,
  actions
}: {
  title: string;
  actions?: ReactNode;
}) {
  const target = useContext(HeadingSlot);
  const header = <PageHeader className="catalog-page-header" title={title} actions={actions} />;
  return target ? createPortal(header, target) : header;
}

const SidebarSlot = createContext<HTMLDivElement | null>(null);
export function CapabilitySidebarContent({ children }: { children: ReactNode }) {
  const slot = useContext(SidebarSlot);
  return slot ? createPortal(children, slot) : null;
}
export function CapabilitiesWorkspace({ children }: { children: ReactNode }) {
  const [heading, setHeading] = useState<HTMLDivElement | null>(null);
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  useInterfaceLanguage();
  const location = useLocation();
  const compact = useCompactViewport();
  const selected = capabilitySection(location.pathname);
  const updates = usePluginUpdates(true);
  const updateCount = updates.data?.packageKeys?.length ?? 0;
  const updateLabel = updateCount
    ? interfaceCopy('{{count}} 个插件可更新', { count: updateCount })
    : undefined;
  const updateBadge = updateLabel && (
    <Badge
      className="capabilities-update-count"
      count={updateCount}
      size="small"
      title={updateLabel}
      aria-hidden
    />
  );
  return (
    <div className="capabilities-workspace">
      {compact ? (
        <CatalogMobileNavigation
          title={<strong>{interfaceCopy('能力')}</strong>}
          label={interfaceCopy('能力分类')}
          current={selected?.key}
        >
          {capabilitySections.map(({ key, label }) => (
            <Link
              key={key}
              to={key === selected?.key ? location : `/market/${key}`}
              aria-current={key === selected?.key ? 'page' : undefined}
              aria-description={key === 'plugins' ? updateLabel : undefined}
            >
              {interfaceCopy(label)}
              {key === 'plugins' && updateBadge}
            </Link>
          ))}
        </CatalogMobileNavigation>
      ) : (
        <aside className="capabilities-sidebar">
          <h2>{interfaceCopy('能力')}</h2>
          <nav aria-label={interfaceCopy('能力分类')}>
            {capabilitySections.map(({ key, label }) => (
              <SidebarLink
                key={key}
                to={key === selected?.key ? location : `/market/${key}`}
                aria-current={key === selected?.key ? 'page' : undefined}
                aria-description={key === 'plugins' ? updateLabel : undefined}
              >
                <NavigationIcon name={key} active={key === selected?.key} />
                <span>{interfaceCopy(label)}</span>
                {key === 'plugins' && updateBadge}
              </SidebarLink>
            ))}
          </nav>
          <div ref={setSlot} />
        </aside>
      )}
      <div className="capabilities-main">
        <div ref={setHeading} />
        <div className="capabilities-content">
          <HeadingSlot.Provider value={heading}>
            <SidebarSlot.Provider value={slot}>{children}</SidebarSlot.Provider>
          </HeadingSlot.Provider>
        </div>
      </div>
    </div>
  );
}

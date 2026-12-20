import { createContext, useContext, useId, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { SidebarLink } from '@keeco/components/advanced/SidebarNavigation';
import { Badge } from '@keeco/components/basic';
import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { capabilitySection, capabilitySections } from './capabilitySections';
import { PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { CatalogMobileNavigation } from './CatalogMobileNavigation';
import { usePluginUpdates } from '../pages/usePluginUpdates';
import { useCompactViewport } from '../../shared/hooks/useCompactViewport';
import { useWorkspaceSidebar } from './WorkspaceSidebarContext';
import './CapabilitiesWorkspace.css';

const HeadingSlot = createContext<HTMLDivElement | null>(null);

export function CapabilityCatalogHeader({
  title,
  leading,
  actions
}: {
  title: string;
  leading?: ReactNode;
  actions?: ReactNode;
}) {
  const target = useContext(HeadingSlot);
  const header = (
    <PageHeader className="catalog-page-header" title={title} leading={leading} actions={actions} />
  );
  return target ? createPortal(header, target) : header;
}

const SidebarSlot = createContext<HTMLDivElement | null>(null);
export function CapabilitySidebarContent({ children }: { children: ReactNode }) {
  const slot = useContext(SidebarSlot);
  return slot ? createPortal(children, slot) : null;
}
export function CapabilitiesWorkspace({
  children,
  embedded = false
}: {
  children: ReactNode;
  /** Dock-panel mode: category navigation becomes a horizontal tab row. */
  embedded?: boolean;
}) {
  const [heading, setHeading] = useState<HTMLDivElement | null>(null);
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const tabsId = useId();
  useInterfaceLanguage();
  const location = useLocation();
  const navigate = useNavigate();
  const compact = useCompactViewport();
  const sidebar = useWorkspaceSidebar('capabilities');
  const sidebarCollapsed = !compact && sidebar?.open === false;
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
  if (embedded)
    return (
      <div className="capabilities-workspace" data-embedded>
        <div className="capabilities-main">
          <nav className="capabilities-panel-nav" aria-label={interfaceCopy('能力分类')}>
            <ViewTabs
              id={tabsId}
              label={interfaceCopy('能力分类')}
              value={selected?.key ?? 'plugins'}
              onChange={(key) => navigate(`/market/${key}`)}
              items={capabilitySections.map(({ key, label }) => ({
                key,
                label:
                  key === 'plugins' ? (
                    <>
                      {interfaceCopy(label)}
                      {updateBadge}
                    </>
                  ) : (
                    interfaceCopy(label)
                  )
              }))}
            />
          </nav>
          <div ref={setSlot} className="capabilities-sidebar-slot" />
          <div ref={setHeading} className="capabilities-heading-slot" />
          <div className="capabilities-content">
            <ContentLoadingIsolation>
              <HeadingSlot.Provider value={heading}>
                <SidebarSlot.Provider value={slot}>{children}</SidebarSlot.Provider>
              </HeadingSlot.Provider>
            </ContentLoadingIsolation>
          </div>
        </div>
      </div>
    );
  return (
    <div className="capabilities-workspace" data-sidebar-collapsed={sidebarCollapsed || undefined}>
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
        <aside className="capabilities-sidebar" id={sidebar?.id} hidden={sidebarCollapsed}>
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
          <ContentLoadingIsolation>
            <HeadingSlot.Provider value={heading}>
              <SidebarSlot.Provider value={slot}>{children}</SidebarSlot.Provider>
            </HeadingSlot.Provider>
          </ContentLoadingIsolation>
        </div>
      </div>
    </div>
  );
}

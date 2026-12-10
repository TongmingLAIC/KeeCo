import { createContext, useContext, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation } from 'react-router-dom';
import { SidebarLink } from '@keeco/components/advanced/SidebarNavigation';
import { Badge } from '@keeco/components/basic';
import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { capabilitySection, capabilitySections } from './capabilitySections';
import { PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { MobileChromeScope, useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import type { MobileBack } from '@keeco/components/mobile/MobileTopBar';
import { CatalogMobileNavigation } from './CatalogMobileNavigation';
import { usePluginUpdates } from '../pages/usePluginUpdates';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import { useWorkspaceSidebar } from './WorkspaceSidebarContext';
import './CapabilitiesWorkspace.css';

const HeadingSlot = createContext<HTMLDivElement | null>(null);

export function CapabilityCatalogHeader({
  title,
  leading,
  back,
  actions,
  primaryAction
}: {
  title: string;
  leading?: ReactNode;
  /** With `leading`, the top bar's way back on mobile; the leading control stays on desktop. */
  back?: MobileBack | undefined;
  actions?: ReactNode;
  primaryAction?: ReactNode;
}) {
  const target = useContext(HeadingSlot);
  const mobile = useMobileForm();
  const header = (
    <PageHeader
      className="catalog-page-header"
      title={!mobile || back || leading ? title : undefined}
      leading={leading}
      back={back}
      actions={actions}
      primaryAction={primaryAction}
    />
  );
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
  const compact = useMobileForm();
  const sidebar = useWorkspaceSidebar('capabilities');
  const sidebarCollapsed = !compact && sidebar?.open === false;
  const selected = capabilitySection(location.pathname);
  const updates = usePluginUpdates(true);
  const updateCount = updates.data?.packageKeys?.length ?? 0;
  const updateLabel = updateCount
    ? interfaceCopy('{{count}} 个插件可更新', { count: updateCount })
    : undefined;
  const { hoisted, chrome } = useMobilePageChrome({ title: interfaceCopy('能力') }, compact);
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
    <div className="capabilities-workspace" data-sidebar-collapsed={sidebarCollapsed || undefined}>
      {chrome}
      {compact ? (
        <CatalogMobileNavigation
          title={hoisted ? undefined : <strong>{interfaceCopy('能力')}</strong>}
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
              <SidebarSlot.Provider value={slot}>
                <MobileChromeScope>{children}</MobileChromeScope>
              </SidebarSlot.Provider>
            </HeadingSlot.Provider>
          </ContentLoadingIsolation>
        </div>
      </div>
    </div>
  );
}

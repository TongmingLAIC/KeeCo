import { createContext, useContext, useId, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { SidebarLink } from '@keeco/components/advanced/SidebarNavigation';
import { Badge } from '@keeco/components/basic';
import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { Bot, Layers, Plug, Puzzle, Sparkles, SquarePen, Workflow } from 'lucide-react';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { capabilitySection, capabilitySections } from './capabilitySections';
import { useMobileCapabilitySections } from './useMobileCapabilitySections';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { marketRootPath } from '@keeco/shared/menu/marketRoutes';
import { CatalogRuntimeSidebar } from '@keeco/shared/pluginUI/catalogDetail';
import { PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { MobileChromeScope, useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import type { MobileBack } from '@keeco/components/mobile/MobileTopBar';
import { CatalogMobileNavigation } from './CatalogMobileNavigation';
import { usePluginUpdates } from '../pages/usePluginUpdates';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import { useWorkspaceSidebar } from './WorkspaceSidebarContext';
import './CapabilitiesWorkspace.css';

const categoryIcons = {
  agents: Bot,
  workflows: Workflow,
  plugins: Puzzle,
  skills: Sparkles,
  mcp: Plug,
  models: Layers,
  creator: SquarePen
};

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
export function CapabilitiesWorkspace({
  children,
  editor,
  embedded = false
}: {
  children: ReactNode;
  editor?: 'agents' | 'workflows';
  /** Dock-panel mode: category navigation becomes a horizontal tab row. */
  embedded?: boolean;
}) {
  const [heading, setHeading] = useState<HTMLDivElement | null>(null);
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const [runtimeSlot, setRuntimeSlot] = useState<HTMLDivElement | null>(null);
  const tabsId = useId();
  useInterfaceLanguage();
  const location = useLocation();
  const navigate = useNavigate();
  const compact = useMobileForm();
  const mobileSections = useMobileCapabilitySections();
  const sidebarSections = hostCapability('mobileRuntime') ? mobileSections : capabilitySections;
  const sidebar = useWorkspaceSidebar('capabilities');
  const sidebarCollapsed = !compact && sidebar?.open === false;
  const selected = capabilitySection(editor ? '/market/' + editor : location.pathname);
  const updates = usePluginUpdates(true);
  const updateCount = updates.data?.packageKeys?.length ?? 0;
  const updateLabel = updateCount
    ? interfaceCopy('{{count}} 个插件可更新', { count: updateCount })
    : undefined;
  const { hoisted, chrome } = useMobilePageChrome(
    {
      title: interfaceCopy(selected?.label ?? '能力中心'),
      back: editor ? undefined : { onBack: () => navigate(marketRootPath) }
    },
    compact
  );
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
          <div ref={setSlot} />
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
  return (
    <div
      className="capabilities-workspace"
      data-category={selected?.key}
      data-editor={editor}
      data-sidebar-collapsed={sidebarCollapsed || undefined}
    >
      {chrome}
      {compact ? (
        <CatalogMobileNavigation
          title={hoisted ? undefined : <Link to={marketRootPath}>{interfaceCopy('能力中心')}</Link>}
          label={interfaceCopy('能力分类')}
          current={selected?.key}
        >
          {mobileSections.map(({ key, label }) => (
            <Link
              key={key}
              to={!editor && key === selected?.key ? location : `/market/${key}`}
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
          <div className="catalog-runtime-sidebar" ref={setRuntimeSlot} />
          <h2>{interfaceCopy('能力')}</h2>
          <nav aria-label={interfaceCopy('能力分类')}>
            {sidebarSections.map(({ key, label }) => {
              const Icon = categoryIcons[key];
              return (
                <SidebarLink
                  key={key}
                  to={!editor && key === selected?.key ? location : `/market/${key}`}
                  aria-current={key === selected?.key ? 'page' : undefined}
                  aria-description={key === 'plugins' ? updateLabel : undefined}
                >
                  <Icon size={17} aria-hidden />
                  <span>{interfaceCopy(label)}</span>
                  {key === 'plugins' && updateBadge}
                </SidebarLink>
              );
            })}
          </nav>
          <div ref={setSlot} />
        </aside>
      )}
      <div className="capabilities-main">
        <div ref={setHeading} />
        <div
          className={
            compact ? 'capabilities-content' : 'capabilities-content keeco-toolbar-options'
          }
        >
          <ContentLoadingIsolation>
            <HeadingSlot.Provider value={heading}>
              <SidebarSlot.Provider value={slot}>
                <CatalogRuntimeSidebar.Provider
                  value={sidebarCollapsed || compact ? null : runtimeSlot}
                >
                  <MobileChromeScope>{children}</MobileChromeScope>
                </CatalogRuntimeSidebar.Provider>
              </SidebarSlot.Provider>
            </HeadingSlot.Provider>
          </ContentLoadingIsolation>
        </div>
      </div>
    </div>
  );
}

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ComponentType,
  type LazyExoticComponent
} from 'react';
import { MemoryRouter, UNSAFE_LocationContext, useLocation, useNavigate } from 'react-router-dom';
import { ContentState } from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { MaterialsSubtabSlot } from '@keeco/shared/pluginUI/materialSources';
import { pluginPageLoader } from '@keeco/shared/pluginUI/pluginPages';
import { MaterialCategories, MaterialHistory } from './MaterialsNavigation';
import { materialSection } from './materialSections';
import { FilesSectionContent } from '../pages/FilesPage';
import './MainTabMaterials.css';

function lazyPage(path: string): LazyExoticComponent<ComponentType> | undefined {
  const load = pluginPageLoader(path);
  return load ? lazy(load) : undefined;
}

const KnowledgeWorkspacePage = lazyPage('/knowledge');
const HighlightsPage = lazy(() => import('../pages/highlights/HighlightsPage'));
const MemoryWorkspaceSurface = lazyPage('/memory/personal');
const ConnectedDataPage = lazyPage('/files/sources');
const MeetingRecordsPage = lazyPage('/files/meetings');

/** The router guard only tests context presence (`!= null`), not its value. */
const OUTSIDE_ROUTER = null as unknown as ComponentProps<typeof UNSAFE_LocationContext>['value'];

/** The materials tab's private router seeds from the tab's section. */
function sectionHref(section: string): string {
  const bySection: Record<string, string> = {
    self: '/files?section=self',
    local: '/files?section=local',
    templates: '/files?section=templates',
    tenant: '/files?section=tenant',
    all: '/files',
    sources: '/files/sources',
    meetings: '/files/meetings',
    knowledge: '/knowledge',
    memory: '/memory/personal',
    highlights: '/highlights'
  };
  return bySection[section] ?? '/files?section=self';
}

function MaterialsSectionBody({ section }: { section: string }) {
  if (section === 'knowledge' && KnowledgeWorkspacePage) return <KnowledgeWorkspacePage />;
  if (section === 'memory' && MemoryWorkspaceSurface) return <MemoryWorkspaceSurface />;
  if (section === 'highlights') return <HighlightsPage />;
  if (section === 'meetings' && MeetingRecordsPage) return <MeetingRecordsPage />;
  if (section === 'sources' && ConnectedDataPage) return <ConnectedDataPage />;
  return <FilesSectionContent />;
}

/**
 * The session window's materials main tab body: the retired /files surface's
 * content with its category navigation folded into an in-tab strip, so the
 * second sidebar is gone and the conversation window always stays. The private
 * router mirrors MainTabMarket — the pages keep reading their own /files,
 * /knowledge… addresses without steering the conversation route.
 */
export function MainTabMaterials({
  section,
  onSectionChange
}: {
  section: string;
  onSectionChange: (section: string) => void;
}) {
  useInterfaceLanguage();
  return (
    <UNSAFE_LocationContext.Provider value={OUTSIDE_ROUTER}>
      <MemoryRouter initialEntries={[sectionHref(section)]}>
        <MaterialHistory>
          <MaterialsTabSurface section={section} onSectionChange={onSectionChange} />
        </MaterialHistory>
      </MemoryRouter>
    </UNSAFE_LocationContext.Provider>
  );
}

/** Keeps the tab's section state and the tab's private router in step. */
function MaterialsTabSurface({
  section,
  onSectionChange
}: {
  section: string;
  onSectionChange: (section: string) => void;
}) {
  useInterfaceLanguage();
  const location = useLocation();
  const navigate = useNavigate();
  const current = materialSection(location.pathname, location.search);
  const reported = useRef<string | undefined>(current);
  useEffect(() => {
    if (current !== reported.current) {
      reported.current = current;
      onSectionChange(current);
    }
  }, [current, onSectionChange]);
  // Only a CHANGE of the section prop is an external openMaterials request;
  // a prop that merely lags the tab's own chip navigation (same value as
  // before) must never steer the private router back, or the two writers
  // would chase each other with replace navigations.
  const lastProp = useRef(section);
  useEffect(() => {
    if (lastProp.current === section) return;
    lastProp.current = section;
    if (section !== current) navigate(sectionHref(section), { replace: true });
  }, [section, current, navigate]);
  // The persistent row: section chips always, plus a slot the active section's
  // own secondary tabs portal into (the market anchor-bar hierarchy). The row
  // scrolls horizontally when narrow (edge fades mark the hidden chips) instead
  // of wrapping or truncating, so it never gains a second line and the heading
  // inside the scroller below can scroll away.
  const strip = useRef<HTMLElement>(null);
  const [subtabs, setSubtabs] = useState<HTMLDivElement | null>(null);
  const [fades, setFades] = useState({ start: false, end: false });
  const syncFades = useCallback(() => {
    const nav = strip.current;
    if (!nav) return;
    const max = nav.scrollWidth - nav.clientWidth;
    setFades({ start: nav.scrollLeft > 1, end: nav.scrollLeft < max - 1 });
  }, []);
  useEffect(() => {
    const nav = strip.current;
    const chip = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (nav && chip) {
      const left = chip.getBoundingClientRect().left - nav.getBoundingClientRect().left;
      if (left < 0) nav.scrollTo({ left: nav.scrollLeft + left, behavior: 'smooth' });
      else if (left + chip.offsetWidth > nav.clientWidth)
        nav.scrollTo({
          left: nav.scrollLeft + left + chip.offsetWidth - nav.clientWidth,
          behavior: 'smooth'
        });
    }
    syncFades();
    if (!nav) return;
    nav.addEventListener('scroll', syncFades, { passive: true });
    const observer = new ResizeObserver(syncFades);
    observer.observe(nav);
    return () => {
      nav.removeEventListener('scroll', syncFades);
      observer.disconnect();
    };
  }, [syncFades, current]);
  return (
    <div className="materials-main-tab" data-section={current}>
      <div
        className="materials-main-tab-strip"
        data-fade-start={fades.start || undefined}
        data-fade-end={fades.end || undefined}
      >
        <nav
          className="materials-main-tab-sections"
          aria-label={interfaceCopy('资料分类')}
          ref={strip}
        >
          <MaterialCategories current={current} />
          {current === 'memory' && <div className="materials-main-tab-subtabs" ref={setSubtabs} />}
        </nav>
      </div>
      <div className="materials-main-tab-content">
        <MaterialsSubtabSlot.Provider value={current === 'memory' ? subtabs : null}>
          <Suspense
            fallback={<ContentState layout="fill" busy title={interfaceCopy('正在读取资料…')} />}
          >
            <MaterialsSectionBody section={current} />
          </Suspense>
        </MaterialsSubtabSlot.Provider>
      </div>
    </div>
  );
}

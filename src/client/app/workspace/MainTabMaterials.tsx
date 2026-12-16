import { lazy, Suspense, useEffect, useRef, type ComponentProps } from 'react';
import {
  MemoryRouter,
  UNSAFE_LocationContext,
  useLocation,
  useNavigate
} from 'react-router-dom';
import { ContentState } from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { MaterialCategories, MaterialHistory } from './MaterialsNavigation';
import { materialSection } from './materialSections';
import { FilesSectionContent } from '../pages/FilesPage';
import './MainTabMaterials.css';

const KnowledgeHubPage = lazy(() => import('../pages/knowledge/KnowledgeHubPage'));
const HighlightsPage = lazy(() => import('../pages/highlights/HighlightsPage'));
const MemoryWorkspaceSurface = lazy(() =>
  import('@keeco/plugins/memory/client/marketRoute').then((module) => ({
    default: module.MemoryWorkspaceSurface
  }))
);
const ConnectedDataPage = lazy(() => import('@keeco/plugins/data/client/ConnectedDataPage'));
const MeetingRecordsPage = lazy(() => import('@keeco/plugins/meeting/client/MeetingRecordsPage'));

/** The router guard only tests context presence (`!= null`), not its value. */
const OUTSIDE_ROUTER = null as unknown as ComponentProps<
  typeof UNSAFE_LocationContext
>['value'];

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
  if (section === 'knowledge') return <KnowledgeHubPage />;
  if (section === 'memory') return <MemoryWorkspaceSurface />;
  if (section === 'highlights') return <HighlightsPage />;
  if (section === 'meetings') return <MeetingRecordsPage />;
  if (section === 'sources') return <ConnectedDataPage />;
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
  return (
    <div className="materials-main-tab" data-section={current}>
      <nav className="materials-main-tab-sections" aria-label={interfaceCopy('资料分类')}>
        <MaterialCategories current={current} />
      </nav>
      <div className="materials-main-tab-content">
        <Suspense
          fallback={<ContentState layout="fill" busy title={interfaceCopy('正在读取资料…')} />}
        >
          <MaterialsSectionBody section={current} />
        </Suspense>
      </div>
    </div>
  );
}

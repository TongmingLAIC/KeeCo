import { Suspense, useState, type ReactNode } from 'react';
import { useDesktopWindow } from '@keeco/components/advanced/DesktopWindowContext';
import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { ContentState } from '@keeco/components/basic/ContentState';
import { Navigate, useLocation } from 'react-router-dom';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import './ResourcesCenter.css';
import { useCompactViewport } from '../../shared/hooks/useCompactViewport';

import {
  MaterialsMobileHead,
  MaterialsNavigation,
  materialSections,
  materialSection
} from './MaterialsNavigation';
import { PageHeader } from '@keeco/components/advanced/PageSkeletons';
import './CatalogWorkspace.css';
import { HeadingToolsContext } from './MaterialsCatalog';
import { useWorkspaceMainTabs } from './WorkspaceMainTabs';
import { materialsPanelHref } from './materialsPanel';

export function ResourcesCenter({ children }: { children: ReactNode }) {
  useInterfaceLanguage();
  const location = useLocation();
  // The knowledge/memory/highlights/meetings/sources surfaces retired into the
  // session window's materials main tab; hosts without the main-tab host keep
  // this standalone shell with its own navigation.
  if (useWorkspaceMainTabs())
    return (
      <Navigate
        replace
        to={materialsPanelHref(location.pathname, location.search)}
        state={location.state}
      />
    );
  const compact = useCompactViewport();
  const section = materialSection(location.pathname, location.search);
  const params = new URLSearchParams(location.search);
  const memoryDetail = section === 'memory' && params.has('scope');
  const hasOwnHeading =
    (section === 'templates' && Boolean(params.get('id'))) || section === 'memory';
  const shellNavigation = useDesktopWindow()?.navigationProvided === true;
  // The files surface hands its heading tools to the materials navigation and
  // lets the session tabs own the whole main area (issue #93).
  const filesSurface = location.pathname === '/files' || location.pathname.startsWith('/files/');
  const entry = materialSections.find((item) => item.key === section);
  const [toolsNode, setToolsNode] = useState<HTMLDivElement | null>(null);
  return (
    <div className="resources-center">
      <HeadingToolsContext.Provider value={toolsNode}>
        {!shellNavigation &&
          (compact ? (
            !memoryDetail && <MaterialsMobileHead current={section} />
          ) : (
            <MaterialsNavigation current={section} />
          ))}
        <div className="resources-center-main">
          {!compact && !hasOwnHeading && !filesSurface && (
            <PageHeader
              className="catalog-page-header"
              title={interfaceCopy(entry?.label ?? (section === 'meetings' ? '会议' : '全部'))}
              actions={<div className="resources-heading-tools" ref={setToolsNode} />}
            />
          )}
          <div className="resources-center-content">
            <ContentLoadingIsolation>
              <Suspense
                key={location.pathname}
                fallback={
                  <ContentState layout="fill" busy title={interfaceCopy('正在读取资料…')} />
                }
              >
                {children}
              </Suspense>
            </ContentLoadingIsolation>
          </div>
        </div>
      </HeadingToolsContext.Provider>
    </div>
  );
}

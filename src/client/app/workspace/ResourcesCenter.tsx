import { Suspense, useState, type ReactNode } from 'react';
import { useDesktopWindow } from '@keeco/components/advanced/DesktopWindowContext';
import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { ContentState } from '@keeco/components/basic/ContentState';
import { Navigate, useLocation } from 'react-router-dom';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import './ResourcesCenter.css';
import { useMobileForm } from '../../shared/hooks/useMobileForm';

import { MaterialsMobileHead, MaterialsNavigation } from './MaterialsNavigation';
import { fileSections, knowledgeSections, materialArea, materialSection } from './materialSections';
import { PageHeader } from '@keeco/components/advanced/PageSkeletons';
import './CatalogWorkspace.css';
import { MaterialsPageContext } from './MaterialsCatalog';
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
  const compact = useMobileForm();
  const section = materialSection(location.pathname, location.search);
  const area = materialArea(location.pathname, location.search) ?? 'knowledge';
  const params = new URLSearchParams(location.search);
  const memoryDetail = section === 'memory' && params.has('scope');
  const hasOwnHeading =
    (section === 'templates' && Boolean(params.get('id'))) || section === 'memory';
  const shellNavigation = useDesktopWindow()?.navigationProvided === true;
  const filesSurface = area === 'files' || section === 'meetings';
  const entry = (area === 'files' ? fileSections : knowledgeSections).find(
    (item) => item.key === section
  );
  const [toolsNode, setToolsNode] = useState<HTMLDivElement | null>(null);
  return (
    <div className="resources-center">
      <MaterialsPageContext.Provider value={toolsNode}>
        {!shellNavigation &&
          (compact ? (
            !memoryDetail && <MaterialsMobileHead area={area} current={section} />
          ) : (
            <MaterialsNavigation area={area} current={section} />
          ))}
        <div className="resources-center-main">
          {!compact && !hasOwnHeading && !filesSurface && (
            <PageHeader
              className="catalog-page-header"
              title={interfaceCopy(entry?.label ?? '全部')}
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
      </MaterialsPageContext.Provider>
    </div>
  );
}

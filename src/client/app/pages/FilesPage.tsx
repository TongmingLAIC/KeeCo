import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { filePanel, materialSection } from '../workspace/materialSections';
import { useAuth } from '@keeco/shared/auth';
import { useWorkspaceMainTabs } from '../workspace/WorkspaceMainTabs';
import { materialsPanelHref } from '../workspace/materialsPanel';
import { LocalFilesBrowser } from '../workspace/LocalFilesBrowser';
import { Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import { ContentState } from '@keeco/components/basic';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { PersonalFilesBrowser } from '../workspace/PersonalFilesBrowser';
import { FilesWorkbench } from '../workspace/FilesWorkbench';
import { MaterialsLibrary } from '../workspace/MaterialsLibrary';
import { useLocalFolders } from '../workspace/LocalFolders';
import './FilesPage.css';

/**
 * The section body of the materials surface, shared by the legacy /files route
 * and the session window's materials main tab: the tab mounts it inside its
 * private router, so location/search reads resolve to the tab's own address.
 */
export function FilesSectionContent() {
  const { status } = useAuth();
  const location = useLocation();
  const folders = useLocalFolders();
  const [params] = useSearchParams();
  const section = materialSection('/files', params.toString());
  const TenantFilesView = section === 'tenant' ? filePanel(section)?.View : undefined;
  const signedIn = status === 'authenticated';
  return !signedIn ? (
    <GuestAccessEmpty description={interfaceCopy('\u767b\u5f55\u540e\u67e5\u770b\u4f60\u7684\u6587\u4ef6\u4e0e\u8d44\u6599')} />
  ) : section === 'local' ? (
    <section className="files-main files-directory-content">
      {folders?.host ? (
        <LocalFilesBrowser />
      ) : (
        <ContentState
          layout="fill"
          title={interfaceCopy('\u672c\u673a\u6587\u4ef6')}
          description={interfaceCopy('\u8bf7\u5728 Mac \u6216 Windows \u684c\u9762\u7248\u4e2d\u6253\u5f00\u672c\u673a\u6587\u4ef6\u3002')}
        />
      )}
    </section>
  ) : section === 'templates' ? (
    <section className="files-main files-directory-content files-templates">
      <PluginSurface
        slot="market.section"
        id="templates"
        unavailableTitle={interfaceCopy('\u6a21\u677f')}
        loadingScope="module"
      />
    </section>
  ) : section === 'tenant' ? (
    <section className="files-main files-directory-content">
      {TenantFilesView ? <TenantFilesView key={section} /> : null}
    </section>
  ) : (
    <FilesWorkbench>
      <section className="files-main files-directory-content">
        {section === 'all' ? (
          <MaterialsLibrary />
        ) : (
          <PersonalFilesBrowser catalog />
        )}
      </section>
    </FilesWorkbench>
  );
}

export default function FilesPage() {
  useInterfaceLanguage();
  const location = useLocation();
  // The materials surface retired into the session window's materials main
  // tab: a legacy /files link hands its section and query to the session
  // window, and hosts without the main-tab host keep rendering the page.
  if (useWorkspaceMainTabs())
    return (
      <Navigate
        replace
        to={materialsPanelHref(location.pathname, location.search)}
        state={location.state}
      />
    );
  return (
    <main className="files-page workspace-app-page" aria-label={interfaceCopy('\u8d44\u6599')}>
      <FilesSectionContent />
    </main>
  );
}

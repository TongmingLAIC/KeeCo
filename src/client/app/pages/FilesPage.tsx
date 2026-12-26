import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { filePanel, fileSections, materialSection } from '../workspace/materialSections';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId, authSubjectKind } from '@keeco/shared/auth/subject';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { useWorkspaceMainTabs } from '../workspace/WorkspaceMainTabs';
import { materialsPanelHref } from '../workspace/materialsPanel';
import { LocalFilesBrowser } from '../workspace/LocalFilesBrowser';
import { MobileLocalFilesBrowser } from '../workspace/MobileLocalFilesBrowser';
import { Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { PluginUnavailable, SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { filePanelOwner } from '@keeco/shared/pluginUI/filePanels';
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
  const { status, user } = useAuth();
  const location = useLocation();
  const folders = useLocalFolders();
  const [params] = useSearchParams();
  const section = materialSection('/files', params.toString());
  const directory = fileSections.find((item) => item.key === section);
  const mobileFiles = section === 'local' && hostCapability('deviceActions');
  const panel = filePanel(section);
  const grouped = Boolean(panel?.navigationGroups?.length);
  const panelKey = JSON.stringify([
    section,
    user?.tenantId,
    authSubjectKind(user),
    authSubjectId(user)
  ]);
  const view = panel?.View ? (
    <panel.View key={panelKey} />
  ) : panel?.pluginKey ? (
    <SlotOutlet
      key={panelKey}
      name="files.section"
      owner={filePanelOwner(panel.key)}
      entryKey={panel.key}
      bundledPluginKey={panel.pluginKey}
      fallback={<PluginUnavailable unavailableTitle={interfaceCopy(panel.label)} />}
    />
  ) : null;
  const signedIn = status === 'authenticated';
  if (!signedIn)
    return <GuestAccessEmpty description={interfaceCopy('登录后查看你的文件与资料')} />;
  if (view && !directory)
    return <section className="files-main files-directory-content">{view}</section>;
  return (
    <FilesWorkbench
      directoryTab={
        directory && {
          id: directory.key,
          navigationKey: grouped ? location.key : undefined,
          title: interfaceCopy(directory.label)
        }
      }
    >
      <section
        className="files-main files-directory-content"
        data-grouped={grouped || undefined}
      >
        {section === 'self' ? (
          <PersonalFilesBrowser catalog />
        ) : section === 'all' ? (
          <MaterialsLibrary />
        ) : mobileFiles ? (
          <MobileLocalFilesBrowser
            key={JSON.stringify([
              authSubjectId(user),
              location.state?.deviceFile && location.key
            ])}
          />
        ) : section === 'local' ? (
          folders?.host ? (
            <LocalFilesBrowser />
          ) : (
            <ContentState
              layout="fill"
              title={interfaceCopy('本机文件')}
              description={interfaceCopy('请在 Mac 或 Windows 桌面版中打开本机文件。')}
            />
          )
        ) : (
          view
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

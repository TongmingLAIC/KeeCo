import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { catalogNativeFallback } from '@keeco/shared/pluginUI/catalogRoutes';
import { useLocation } from 'react-router-dom';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { PluginUnavailable, SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { filePanelOwner } from '@keeco/shared/pluginUI/filePanels';
import { PersonalFilesBrowser } from '../workspace/PersonalFilesBrowser';
import { FilesWorkbench } from '../workspace/FilesWorkbench';
import { MaterialsLibrary } from '../workspace/MaterialsLibrary';
import { filePanel, fileSections, materialSection } from '../workspace/materialSections';
import { useAuth } from '@keeco/shared/auth';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { authSubjectId, authSubjectKind } from '@keeco/shared/auth/subject';
import { MobileLocalFilesBrowser } from '../workspace/MobileLocalFilesBrowser';
import { LocalFilesBrowser } from '../workspace/LocalFilesBrowser';
import '../desktop/DesktopHome.css';
import '../workspace/WorkspaceAppPanels.css';
import './FilesPage.css';

export default function FilesPage() {
  useInterfaceLanguage();
  const { status, user } = useAuth();
  const location = useLocation();
  const signedIn = status === 'authenticated';
  const section = materialSection(location.pathname, location.search);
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
  const NativeFallback =
    panel && hostCapability('mobileRuntime') ? catalogNativeFallback('', section) : undefined;
  return (
    <main
      className="files-page workspace-app-page"
      aria-label={interfaceCopy(panel && !panel.directoryTab ? panel.label : '文件')}
    >
      {!signedIn ? (
        <GuestAccessEmpty description={interfaceCopy('登录后查看你的文件与资料')} />
      ) : NativeFallback ? (
        <NativeFallback />
      ) : view && !directory ? (
        <section className="files-main files-directory-content">{view}</section>
      ) : (
        <FilesWorkbench
          directoryTab={
            directory && {
              id: directory.key,
              navigationKey: grouped ? location.key : undefined,
              title: interfaceCopy(mobileFiles ? '本机文件' : directory.label)
            }
          }
        >
          <section
            className="files-main files-directory-content"
            data-grouped={grouped || undefined}
          >
            {section === 'self' ? (
              <PersonalFilesBrowser catalog />
            ) : mobileFiles ? (
              <MobileLocalFilesBrowser
                key={JSON.stringify([
                  authSubjectId(user),
                  location.state?.deviceFile && location.key
                ])}
              />
            ) : section === 'local' ? (
              <LocalFilesBrowser />
            ) : (
              (view ?? <MaterialsLibrary />)
            )}
          </section>
        </FilesWorkbench>
      )}
    </main>
  );
}

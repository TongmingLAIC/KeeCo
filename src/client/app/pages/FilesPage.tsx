import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import { useLocation } from 'react-router-dom';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { FilesScopeResources } from '../workspace/WorkspaceAppPanels';
import { PersonalFilesBrowser } from '../workspace/PersonalFilesBrowser';
import { FilesWorkbench } from '../workspace/FilesWorkbench';
import { MaterialsLibrary } from '../workspace/MaterialsLibrary';
import { fileSections, materialSection } from '../workspace/materialSections';
import { useAuth } from '@keeco/shared/auth';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { TemplateUnavailable } from './TemplateUnavailable';
import { LocalFilesBrowser } from '../workspace/LocalFilesBrowser';
import './FilesPage.css';

export default function FilesPage() {
  useInterfaceLanguage();
  const { status } = useAuth();
  const location = useLocation();
  const signedIn = status === 'authenticated';
  const section = materialSection(location.pathname, location.search);
  const directory = fileSections.find((item) => item.key === section);
  return (
    <main
      className="files-page workspace-app-page"
      aria-label={interfaceCopy(section === 'tenant' ? '共享资料' : '文件')}
    >
      {!signedIn ? (
        <GuestAccessEmpty description={interfaceCopy('登录后查看你的文件与资料')} />
      ) : section === 'templates' && hostCapability('mobileRuntime') ? (
        <TemplateUnavailable />
      ) : section === 'tenant' ? (
        <section className="files-main files-directory-content">
          <FilesScopeResources key={section} section={section} expanded />
        </section>
      ) : (
        <FilesWorkbench
          directoryTab={directory && { id: directory.key, title: interfaceCopy(directory.label) }}
        >
          <section className="files-main files-directory-content">
            {section === 'self' ? (
              <PersonalFilesBrowser catalog />
            ) : section === 'local' ? (
              <LocalFilesBrowser />
            ) : section === 'templates' ? (
              <PluginSurface
                slot="market.section"
                id="templates"
                unavailableTitle={interfaceCopy('模板')}
                loadingScope="module"
              />
            ) : (
              <MaterialsLibrary />
            )}
          </section>
        </FilesWorkbench>
      )}
    </main>
  );
}

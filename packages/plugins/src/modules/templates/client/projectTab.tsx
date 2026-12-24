import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { useFilePanelAvailability } from '@keeco/shared/pluginUI/filePanels';
import type { ProjectTabProvider } from '@keeco/shared/pluginUI/projectTabs';
import templatePanels from './contributions/route.filePanel';

export const useTemplatesProjectTab: ProjectTabProvider = ({ projectId }) => {
  const available = useFilePanelAvailability();
  if (!projectId || hostCapability('mobileRuntime') || !templatePanels.value.some(available))
    return;
  return {
    key: 'templates',
    label: copy('模板'),
    content: (project) => (
      <section className="project-detail-module">
        <h2>{copy('项目模板库')}</h2>
        <PluginSurface key={project.id} slot="market.section" id="templates" project={project} />
      </section>
    )
  };
};

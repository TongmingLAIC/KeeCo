import { AutomationDeviceSessions } from './AutomationDeviceSessions';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';

export default function AutomationPage() {
  if (!hostCapability('automationTasks')) return <AutomationDeviceSessions />;
  return (
    <PluginSurface
      slot="resource.page"
      id="automation.directory"
      loadingScope="module"
      unavailableTitle={copy('自动化任务')}
      unavailableManagementHref="/settings/capabilities/plugins"
    />
  );
}

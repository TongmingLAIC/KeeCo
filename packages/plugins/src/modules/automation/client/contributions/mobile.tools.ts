import type { MobileTool } from '@keeco/shared/pluginUI/mobileTools';
import { applicationCatalog } from '@keeco/shared/applications/catalog';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import workflow from '@keeco/shared/assets/mobile/capabilities/catalog/workflow.svg';

export default {
  order: 40,
  value: [
    {
      id: 'automation',
      group: 'more',
      icon: workflow,
      title: () => applicationCatalog.automation.name,
      to: applicationCatalog.automation.href,
      available: () => hostCapability('automationTasks'),
      Description: () => applicationCatalog.automation.description
    }
  ] satisfies MobileTool[]
};

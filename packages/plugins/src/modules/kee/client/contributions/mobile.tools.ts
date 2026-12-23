import type { MobileTool } from '@keeco/shared/pluginUI/mobileTools';
import { applicationCatalog } from '@keeco/shared/applications/catalog';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import agent from '@keeco/shared/assets/mobile/capabilities/catalog/agent.svg';

export default {
  order: 30,
  value: [
    {
      id: 'kee',
      group: 'more',
      icon: agent,
      title: () => applicationCatalog.kee.name,
      to: applicationCatalog.kee.href,
      available: () => hostCapability('keeApplication'),
      Description: () => applicationCatalog.kee.description
    }
  ] satisfies MobileTool[]
};

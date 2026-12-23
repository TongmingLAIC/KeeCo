import type { MobileTool } from '@keeco/shared/pluginUI/mobileTools';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import contacts from '@keeco/shared/assets/mobile/capabilities/catalog/contacts.svg';

export default {
  order: 10,
  value: [
    {
      id: 'contacts',
      searchOrder: 50,
      group: 'more',
      icon: contacts,
      title: () => copy('我的联系人'),
      to: '/contacts',
      returnTo: 'market',
      Description: () => copy('管理常用联系人')
    }
  ] satisfies MobileTool[]
};

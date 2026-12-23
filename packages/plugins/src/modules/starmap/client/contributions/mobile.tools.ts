import type { MobileTool } from '@keeco/shared/pluginUI/mobileTools';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import starmap from '@keeco/shared/assets/mobile/capabilities/catalog/starmap.svg';
import { starmapPath } from '../../identity';

export default {
  order: 20,
  value: [
    {
      id: 'starmap',
      group: 'more',
      icon: starmap,
      title: () => copy('KeeCo 链图'),
      to: starmapPath,
      returnTo: 'market',
      Description: () => copy('查看设备与智能体群')
    }
  ] satisfies MobileTool[]
};

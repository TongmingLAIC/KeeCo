import type { MobileTool } from '@keeco/shared/pluginUI/mobileTools';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { feishuLogoUrl } from '@keeco/shared/assets/logos';
import { FeishuMobilePanel } from '../FeishuMobilePanel';

export default {
  order: 50,
  value: [
    {
      id: 'feishu',
      group: 'more',
      icon: feishuLogoUrl,
      title: () => copy('飞书'),
      Panel: FeishuMobilePanel,
      available: () => hostCapability('mobileRuntime'),
      Description: () => copy('连接本机账号，在会话中查询日程、任务和协作内容')
    }
  ] satisfies MobileTool[]
};

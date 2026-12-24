import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    provider_session_expired: '临时文件授权已失效，请重新提供附件',
    provider_unavailable: '临时文件已不可用，请重新查看列表',
    provider_limit: '临时文件已达上限，请先撤回不用的文件'
  }
} satisfies DeviceFailures;

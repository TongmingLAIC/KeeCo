import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { type DevicePlugin, confirmed, untrusted } from '../../../../libraries/devices/define.js';
export default {
  actions: {
    'document.scan': {
      media: (input) =>
        mobileDeviceActions['document.scan'].parse(input).format === 'text'
          ? 'text'
          : /^application\/pdf$/u,
      guide: `用户在系统扫描仪中核对页面。text 仅返回文字、页数与截断标记，pdf 仅导入当前任务的 PDF 附件。不得自行发送或保存到相册。${confirmed}${untrusted}`
    }
  }
} satisfies DevicePlugin;

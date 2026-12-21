import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: { camera_unavailable: '当前设备无法使用相机', camera_denied: '请允许相机访问后重试' }
} satisfies DeviceFailures;

import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    recording_failed: '录制失败，请检查可用空间后重试',
    recording_unavailable: '当前设备无法录制，请检查其他录制任务'
  }
} satisfies DeviceFailures;

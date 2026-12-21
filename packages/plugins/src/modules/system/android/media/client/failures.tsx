import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    media_command_unavailable: '播放器不支持这项操作',
    media_session_unavailable: '播放器已退出或无法访问，请重新查看播放列表'
  }
} satisfies DeviceFailures;

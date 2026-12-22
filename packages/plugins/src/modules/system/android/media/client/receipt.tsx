import { type DeviceReceipts, recordCount } from '@keeco/shared/pluginUI/deviceReceipt';
import { playback } from '../../../../system-shared/client/MediaReceipt';

export default {
  'media.control': playback,
  'mediaSessions.read': recordCount
} satisfies DeviceReceipts;

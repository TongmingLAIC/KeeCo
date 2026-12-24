import { type DeviceReceipts, recordCount } from '@keeco/shared/pluginUI/deviceReceipt';
import { playback } from '../../../../../libraries/devices/playback/client/MediaReceipt';

export default {
  'media.control': playback,
  'mediaSessions.read': recordCount
} satisfies DeviceReceipts;

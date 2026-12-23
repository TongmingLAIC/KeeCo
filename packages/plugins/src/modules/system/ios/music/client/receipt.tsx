import { type DeviceReceipts } from '@keeco/shared/pluginUI/deviceReceipt';
import { playback } from '../../../../../libraries/devices/playback/client/MediaReceipt';

export default { 'music.control': playback } satisfies DeviceReceipts;

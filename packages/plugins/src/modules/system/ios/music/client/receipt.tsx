import { type DeviceReceipts } from '@keeco/shared/pluginUI/deviceReceipt';
import { playback } from '../../../../system-shared/client/MediaReceipt';

export default { 'music.control': playback } satisfies DeviceReceipts;

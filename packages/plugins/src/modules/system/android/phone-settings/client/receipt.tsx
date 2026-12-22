import { type DeviceReceipts } from '@keeco/shared/pluginUI/deviceReceipt';
import { setting } from '../../../../system-shared/client/SettingReceipt';

export default { 'settings.set': setting, 'settings.open': setting } satisfies DeviceReceipts;

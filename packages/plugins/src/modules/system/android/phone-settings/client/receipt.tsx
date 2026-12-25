import { type DeviceReceipts } from '@keeco/shared/pluginUI/deviceReceipt';
import { setting } from '../../../../../libraries/devices/phone-settings/client/SettingReceipt';

export default { 'settings.set': setting, 'settings.open': setting } satisfies DeviceReceipts;

import { type DeviceReceipts, opened } from '@keeco/shared/pluginUI/deviceReceipt';

export default { 'messageApp.open': opened('已打开收件箱') } satisfies DeviceReceipts;

import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { DefaultCommunication } from '../../../../../libraries/devices/communication/client/DefaultCommunication';
import { deviceSettings } from '../../../../../libraries/devices/client/DeviceSettings';

export default deviceSettings({
  title: '默认电话',
  status: 'phoneApp.status',
  opened: (action) => (action === 'phoneApp.open' ? copy('已打开拨号盘。') : undefined),
  View: DefaultCommunication
});

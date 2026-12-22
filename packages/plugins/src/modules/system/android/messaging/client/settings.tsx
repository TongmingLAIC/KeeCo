import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { DefaultCommunication } from '../../../../system-shared/client/DefaultCommunication';
import { deviceSettings } from '../../../../system-shared/client/DeviceSettings';

export default deviceSettings({
  title: '默认短信',
  status: 'messageApp.status',
  opened: (action) => (action === 'messageApp.open' ? copy('已打开收件箱。') : undefined),
  View: DefaultCommunication
});

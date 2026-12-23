import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  Action,
  Buttons,
  Fact,
  Facts,
  Note
} from '../../../../../libraries/devices/client/DeviceControls';
import { deviceSettings } from '../../../../../libraries/devices/client/DeviceSettings';
import { notificationLabels } from '../../../../../libraries/devices/notifications/client/NotificationLabels';

export default deviceSettings({
  title: '运营商信息',
  status: 'carrier.status',
  opened: (action) => (action === 'carrier.open' ? copy('已打开收件箱。') : undefined),
  View({ state, locked, actions, execute }) {
    const notification = copy(notificationLabels[state.notification]);
    return (
      <>
        <Facts>
          <Fact label="系统配置">{copy(state.configured ? '已配置' : '未配置')}</Fact>
          <Fact label="通知">{notification}</Fact>
          <Buttons>
            {actions.includes('carrier.open') && (
              <Action disabled={locked} onClick={() => void execute('carrier.open')}>
                打开收件箱
              </Action>
            )}
            {actions.includes('carrier.settings') && (
              <Action secondary disabled={locked} onClick={() => void execute('carrier.settings')}>
                默认应用设置
              </Action>
            )}
          </Buttons>
        </Facts>
        <Facts title={copy('当前可用服务')}>
          {(['sms', 'mms', 'rcs'] as const).map((service) => (
            <Fact key={service} label={service.toUpperCase()}>
              {copy(state[service] ? '可用' : '不可用')}
            </Fact>
          ))}
          <Buttons>
            <Action disabled={locked} onClick={() => void execute('carrier.status')}>
              刷新状态
            </Action>
          </Buttons>
        </Facts>
        <Note>
          收发需要 iOS 26.1
          或更高版本、系统配置和运营商支持。更换默认应用后，仍可验证身份查看本机保留的信息。
        </Note>
        <Note>停用插件或退出账号后，系统仍使用当前默认应用。更换请到系统设置。</Note>
      </>
    );
  }
});

import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  Action,
  Buttons,
  Fact,
  Facts,
  Note
} from '../../../../../libraries/devices/client/DeviceControls';
import { mobileDeviceValues } from '@keeco/contracts/mobile-device';
import { saveResult } from './result';
import { deviceSettings } from '../../../../../libraries/devices/client/DeviceSettings';

export default deviceSettings({
  title: 'Wi-Fi 网络',
  status: 'wifiSetup.status',
  completed(action, data) {
    if (action !== 'wifiSetup.save') return;
    const saved = mobileDeviceValues[action].parse(data);
    return { notice: saveResult(saved.outcome, saved.target), refresh: true };
  },
  View({ state, actions, locked, execute }) {
    const panel = actions.includes('wifiSetup.settings');
    const save = actions.includes('wifiSetup.save');
    return (
      <>
        <Facts>
          <Fact label="默认网络">{copy(state.connected ? 'Wi-Fi' : '未使用 Wi-Fi')}</Fact>
          {state.connected && (
            <Fact label="互联网访问">{copy(state.validated ? '系统已验证' : '系统未验证')}</Fact>
          )}
          <Buttons>
            {panel && (
              <Action disabled={locked} onClick={() => void execute('wifiSetup.settings')}>
                选择网络
              </Action>
            )}
            {save && (
              <Action
                secondary={panel}
                disabled={locked}
                onClick={() => void execute('wifiSetup.save')}
              >
                添加网络
              </Action>
            )}
            {(!panel || !save) && (
              <Action secondary disabled={locked} onClick={() => void execute('wifiSetup.status')}>
                刷新状态
              </Action>
            )}
          </Buttons>
        </Facts>
        {panel && <Note>在系统面板选择附近的网络。</Note>}
        {save && (
          <>
            <Note>
              添加网络时，在手机上输入名称和密码。由系统保存或更新网络。保存成功不代表已连接。
            </Note>
            <Note>KeeCo 不保存输入的网络名称或密码。</Note>
          </>
        )}
      </>
    );
  }
});

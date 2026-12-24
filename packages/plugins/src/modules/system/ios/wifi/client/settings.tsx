import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  Action,
  Buttons,
  Fact,
  Facts,
  Note
} from '../../../../../libraries/devices/client/DeviceControls';
import { mobileDeviceValues } from '@keeco/contracts/mobile-device';
import { joinResult } from './result';
import { deviceSettings } from '../../../../../libraries/devices/client/DeviceSettings';

export default deviceSettings({
  title: '无线局域网',
  status: 'wifiNetwork.status',
  completed(action, data) {
    if (action !== 'wifiNetwork.join') return;
    const { result, ...state } = mobileDeviceValues[action].parse(data);
    return { notice: joinResult(result), state };
  },
  View({ state, actions, locked, execute }) {
    const join = state.canJoin && actions.includes('wifiNetwork.join');
    return (
      <>
        <Facts>
          <Fact label="Wi-Fi 路径">
            {copy(state.connected === null ? '待核实' : state.connected ? '可用' : '不可用')}
          </Fact>
          <Fact label="临时加入">{copy(join ? '支持' : '此版本不可用')}</Fact>
          <Buttons>
            {join && (
              <Action disabled={locked} onClick={() => void execute('wifiNetwork.join')}>
                临时加入网络
              </Action>
            )}
            <Action
              secondary={join}
              disabled={locked}
              onClick={() => void execute('wifiNetwork.status')}
            >
              刷新状态
            </Action>
          </Buttons>
        </Facts>
        {join ? (
          <>
            <Note>在 iPhone 上输入网络名称和密码，交给 iOS 确认。</Note>
            <Note>临时连接可能在锁屏或离开应用后断开。</Note>
          </>
        ) : (
          <Note>此版本只能检查网络状态。请在系统的“无线局域网”设置中加入网络。</Note>
        )}
        <Note>路径可用不代表已连接指定网络或可访问互联网。</Note>
      </>
    );
  }
});

import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  Action,
  Buttons,
  Fact,
  Facts,
  Note,
  type Value
} from '../../../../../libraries/devices/client/DeviceControls';
import { mobileDeviceValues } from '@keeco/contracts/mobile-device';
import { deviceSettings } from '../../../../../libraries/devices/client/DeviceSettings';

export default deviceSettings<'ble.status', Value<'ble.battery'>>({
  title: '蓝牙设备电量',
  status: 'ble.status',
  completed(action, data) {
    if (action === 'ble.battery')
      return {
        detail: mobileDeviceValues[action].parse(data),
        invalidatePermissions: true,
        refresh: true
      };
  },
  View({ state, actions, locked, execute, detail: battery }) {
    return (
      <>
        <Facts>
          <Fact label="蓝牙">
            {copy(state.enabled === null ? '待核实' : state.enabled ? '已开启' : '已关闭')}
          </Fact>
          <Fact label="连接权限">{copy(state.connectGranted ? '已允许' : '未允许')}</Fact>
          {battery && 'levels' in battery && (
            <>
              <Fact label="设备">
                <bdi>{battery.name}</bdi>
              </Fact>
              {battery.levels.map((value, index) => (
                <Fact key={index} label={copy('电池 {{index}}', { index: index + 1 })}>
                  {value}%
                </Fact>
              ))}
            </>
          )}
          {battery && 'level' in battery && (
            <div role="status">
              <bdi>{battery.name}</bdi>
              <strong>{battery.level}%</strong>
            </div>
          )}
          <Buttons>
            {actions.includes('ble.battery') && (
              <Action
                disabled={locked || state.enabled === false}
                onClick={() => void execute('ble.battery')}
              >
                选择已配对设备
              </Action>
            )}
            <Action secondary disabled={locked} onClick={() => void execute('ble.status')}>
              刷新状态
            </Action>
          </Buttons>
        </Facts>
        {state.enabled === false && <Note>请先打开蓝牙</Note>}
        <Note>
          {battery
            ? '本次读取已结束，连接已断开。'
            : '选择一台已配对的低功耗蓝牙设备，确认后连接，读取电量后断开。'}
        </Note>
        {battery && 'levels' in battery && <Note>按设备提供的顺序显示电池，不推测左右耳。</Note>}
        <Note>不会自动配对或写入设备。</Note>
        <Note>部分设备不提供标准电量信息。</Note>
      </>
    );
  }
});

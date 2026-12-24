import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  Action,
  Buttons,
  Fact,
  Facts,
  Note,
  type Controls,
  type Value
} from '../../../../../libraries/devices/client/DeviceControls';
import { StatusNotice } from '@keeco/components/basic';
import { mobileDeviceValues } from '@keeco/contracts/mobile-device';
import { deviceSettings } from '../../../../../libraries/devices/client/DeviceSettings';
function ScreenMagnification({
  state,
  actions,
  locked,
  execute
}: Controls & { state: Value<'magnifier.status'> }) {
  const external = state.active && !state.controlled;
  const settings = actions.includes('magnifier.settings');
  const disclosure = (
    <>
      <Note>KeeCo 使用 Android 辅助功能服务读取放大状态、调整屏幕倍率。放大会影响其他应用。</Note>
      <Note>Android 可能提示“完全控制”。此服务不读取屏幕内容，不代你点击，也不上传放大状态。</Note>
    </>
  );

  return (
    <>
      <Facts>
        <Fact label="辅助功能服务">{copy(state.connected ? '已连接' : '未连接')}</Fact>
        {state.connected && <Fact label="当前倍率">{state.active ? state.scale : 1}×</Fact>}
        {state.connected && !external && actions.includes('magnifier.set') && (
          <Buttons>
            {([2, 3, 4] as const).map((scale) => (
              <Action
                key={scale}
                secondary={state.scale !== scale || !state.active}
                disabled={locked || (state.active && state.scale === scale)}
                onClick={() => void execute('magnifier.set', { scale })}
              >
                {scale + '×'}
              </Action>
            ))}
          </Buttons>
        )}
        {external && (
          <StatusNotice tone="warning">
            {copy('系统或其他服务正在放大屏幕。请先在原来的入口关闭放大。')}
          </StatusNotice>
        )}
        {!state.connected && disclosure}
        <Buttons>
          {state.controlled && actions.includes('magnifier.reset') && (
            <Action disabled={locked} onClick={() => void execute('magnifier.reset')}>
              还原屏幕
            </Action>
          )}
          {settings && (
            <Action
              disabled={locked}
              secondary={state.connected}
              onClick={() => void execute('magnifier.settings')}
            >
              {state.connected ? '辅助功能设置' : '同意并前往设置'}
            </Action>
          )}
          <Action secondary disabled={locked} onClick={() => void execute('magnifier.status')}>
            刷新状态
          </Action>
        </Buttons>
      </Facts>
      {state.connected && disclosure}
      {state.connected && !external && (
        <Note>每次调整都需在手机上确认。只还原本次会话设置的放大。</Note>
      )}
      <Note>可在系统辅助功能中随时关闭“KeeCo 屏幕放大”。</Note>
    </>
  );
}

export default deviceSettings({
  title: '屏幕放大',
  status: 'magnifier.status',
  unavailable: '需要 Android 14 或更高版本和包含放大服务的安装包。',
  clearOnError: true,
  View: ScreenMagnification,
  completed(action, data) {
    if (action !== 'magnifier.set' && action !== 'magnifier.reset') return;
    const state = mobileDeviceValues[action].parse(data);
    return {
      state,
      notice:
        action === 'magnifier.set'
          ? copy('实际放大倍率为 {{scale}}×。', { scale: state.scale })
          : copy('已还原屏幕。')
    };
  }
});

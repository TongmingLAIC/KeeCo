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
function CapturePolicy({
  state,
  actions,
  locked,
  execute
}: Controls & { state: Value<'devicePolicy.status'> }) {
  const work = state.scope === 'work';
  return (
    <>
      <Facts>
        <Fact label="管理范围">{copy(work ? '当前工作资料' : '整台设备（所有用户）')}</Fact>
        <Fact label="本组件限制">{copy(state.captureBlocked ? '已启用' : '未启用')}</Fact>
        <Fact label="系统生效状态">{copy(state.captureEnforced ? '已限制' : '未限制')}</Fact>
        <Buttons>
          {actions.includes('devicePolicy.capture') && (
            <Action
              disabled={locked}
              onClick={() =>
                void execute('devicePolicy.capture', {
                  scope: state.scope,
                  blocked: !state.captureBlocked
                })
              }
            >
              {state.captureBlocked ? '撤回屏幕限制' : '限制屏幕捕获'}
            </Action>
          )}
          <Action secondary disabled={locked} onClick={() => void execute('devicePolicy.status')}>
            刷新状态
          </Action>
        </Buttons>
      </Facts>
      <Note>
        {work ? '只影响工作资料，个人资料保持原状。' : '整台设备的所有用户都受此策略影响。'}
      </Note>
      {state.captureEnforced && !state.captureBlocked && (
        <StatusNotice tone="warning">{copy('其他系统限制仍然生效。')}</StatusNotice>
      )}
      <Note>每次更改都需验证锁屏凭据。退出账号或停用插件后，系统仍保留此策略。</Note>
    </>
  );
}

export default deviceSettings({
  title: '屏幕捕获策略',
  status: 'devicePolicy.status',
  unavailable: '仅限已配置 KeeCo 管理组件的受管设备或工作资料。',
  clearOnError: true,
  View: CapturePolicy,
  completed(action, data, input) {
    if (action !== 'devicePolicy.capture') return;
    const state = mobileDeviceValues[action].parse(data);
    if (state.scope !== input.scope || state.captureBlocked !== input.blocked)
      throw new Error('policy_unverified', { cause: 'policy_unverified' });
    return {
      state,
      notice: copy(state.captureBlocked ? '已限制屏幕捕获。' : '本组件的限制已撤回。')
    };
  }
});

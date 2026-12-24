import './settings.css';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { useId, useState } from 'react';
import { Input, Button, StatusNotice } from '@keeco/components/basic';
import { mobileDeviceValues } from '@keeco/contracts/mobile-device';
import { Buttons } from '../../../../../libraries/devices/client/DeviceControls';
import { deviceSettings } from '../../../../../libraries/devices/client/DeviceSettings';
import { notificationLabels } from '../../../../../libraries/devices/notifications/client/NotificationLabels';
const authorizationLabels = { approved: '已允许', denied: '未允许', notDetermined: '尚未询问' };

export default deviceSettings({
  title: '每日使用提醒',
  status: 'screenTime.status',
  clearOnError: true,
  completed(action, data) {
    if (action === 'screenTime.configure' || action === 'screenTime.stop')
      return { state: mobileDeviceValues[action].parse(data), resetForm: true };
  },
  View({ state, actions, locked, execute }) {
    const [draft, setDraft] = useState<string>();
    const durationError = useId();
    const duration = draft ?? String(state.monitoring ? state.minutes : 30);
    const valid = /^[1-9]\d{0,3}$/.test(duration) && Number(duration) <= 1439;
    const canStop = state.monitoring || ('canStop' in state && state.canStop === true);
    const configure = actions.includes('screenTime.configure');
    const noNotification =
      state.notification === 'denied' || state.notification === 'notDetermined';
    return (
      <>
        <div className="mobile-directory-facts mobile-plugin-facts" aria-busy={locked}>
          <div>
            <span>{copy('屏幕使用时间')}</span>
            <strong>
              {copy(
                canStop && !state.monitoring
                  ? '系统权限待核实'
                  : authorizationLabels[state.authorization]
              )}
            </strong>
          </div>
          <div>
            <span>{copy('通知')}</span>
            <strong>{copy(notificationLabels[state.notification])}</strong>
          </div>
          <div aria-live="polite">
            <span>{copy('每日提醒')}</span>
            <strong>
              {state.monitoring
                ? copy('每天 {{minutes}} 分钟', { minutes: state.minutes })
                : copy(canStop ? '待核实' : '未启用')}
            </strong>
          </div>
          {state.monitoring && (
            <>
              <div>
                <span>{copy('已选内容')}</span>
                <strong>
                  {copy(
                    '{{apps}} 个应用、{{categories}} 个类别、{{domains}} 个网站',
                    state.selection
                  )}
                </strong>
              </div>
              {state.thresholdReached !== undefined && (
                <div>
                  <span>{copy('今日进度')}</span>
                  <strong>
                    {copy(state.thresholdReached ? '已达到提醒时间' : '尚未达到提醒时间')}
                  </strong>
                </div>
              )}
            </>
          )}
          {configure && (
            <div>
              <span>{copy('每天使用')}</span>
              <Input
                className="mobile-personal-duration"
                suffix={copy('分钟')}
                inputMode="numeric"
                autoComplete="off"
                value={duration}
                disabled={locked}
                aria-label={copy('每日提醒时间（分钟）')}
                aria-invalid={!valid}
                aria-describedby={valid ? undefined : durationError}
                onChange={(event) => setDraft(event.target.value)}
              />
              {!valid && (
                <StatusNotice id={durationError} role="alert" tone="warning">
                  {copy('请输入 1 到 1439 之间的整数。')}
                </StatusNotice>
              )}
            </div>
          )}
          <Buttons>
            {configure && (
              <Button
                htmlType="button"
                mobileAction="primary"
                disabled={locked || !valid}
                onClick={() => void execute('screenTime.configure', { minutes: Number(duration) })}
              >
                {copy(canStop ? '更换选择或时间' : '选择并启用')}
              </Button>
            )}
            {canStop && actions.includes('screenTime.stop') && (
              <Button
                htmlType="button"
                mobileAction="secondary"
                disabled={locked}
                onClick={() => void execute('screenTime.stop')}
              >
                {copy('停用提醒')}
              </Button>
            )}
          </Buttons>
        </div>
        {noNotification && (
          <StatusNotice tone="warning">{copy('未允许通知，达到时长后无法提醒。')}</StatusNotice>
        )}
        {state.notification === 'unknown' && (
          <StatusNotice tone="warning">
            {copy('无法核实通知权限，请在系统设置中检查。')}
          </StatusNotice>
        )}
        <p className="mobile-device-access-note">
          {copy('在系统选择器中选取要统计的内容。每天仅保留一项提醒。')}
        </p>
        <p className="mobile-device-access-note">
          {copy('停用插件、切换账户、退出登录或授权过期时，提醒将停止。')}
        </p>
      </>
    );
  }
});

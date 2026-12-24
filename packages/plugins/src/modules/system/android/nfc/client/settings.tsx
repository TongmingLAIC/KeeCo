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
import { tagResult } from './result';
import { deviceSettings } from '../../../../../libraries/devices/client/DeviceSettings';

export default deviceSettings<'nfcTag.status', Value<'nfcTag.write'>>({
  title: 'NFC 标签写入',
  status: 'nfcTag.status',
  completed(action, data) {
    if (action !== 'nfcTag.write') return;
    const tag = mobileDeviceValues[action].safeParse(data);
    if (!tag.success) throw new Error('nfc_unverified', { cause: 'nfc_unverified' });
    return { detail: tag.data, refresh: true };
  },
  View({ state, actions, locked, execute, detail: write }) {
    return (
      <>
        <Facts>
          <Fact label="NFC">{copy(state.enabled ? '已开启' : '已关闭')}</Fact>
          <Fact label="标签格式">NDEF</Fact>
          {write && <Fact label="本次写入">{copy('{{bytes}} 字节', { bytes: write.bytes })}</Fact>}
          <Buttons>
            {actions.includes('nfcTag.write') && (
              <Action
                disabled={locked || !state.enabled}
                onClick={() => void execute('nfcTag.write')}
              >
                写入标签
              </Action>
            )}
            <Action secondary disabled={locked} onClick={() => void execute('nfcTag.status')}>
              刷新状态
            </Action>
          </Buttons>
        </Facts>
        {write && (
          <p role="status" className="mobile-device-access-note">
            {tagResult(write)}
          </p>
        )}
        {!state.enabled && <Note>请先在系统设置中开启 NFC。</Note>}
        {!write && <Note>在手机上输入普通文字或 HTTPS 链接。检测标签后，再核对内容。</Note>}
        <Note>覆盖会替换原有内容。请勿写入密码、验证码等敏感信息。</Note>
        <Note>写入后会回读核对。操作记录不包含标签内容。</Note>
      </>
    );
  }
});

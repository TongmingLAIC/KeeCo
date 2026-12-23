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
import { Time } from '../../../../../libraries/devices/communication/client/Phone';
import { mobileDeviceValues } from '@keeco/contracts/mobile-device';
import { deviceSettings } from '../../../../../libraries/devices/client/DeviceSettings';
const installedStates = {
  queued: '等待系统处理',
  completed: '已安装',
  failed: '安装失败',
  cancelled: '已取消',
  unavailable: '无法核实'
};
function Installer({
  state,
  detail: records,
  locked,
  execute,
  actions,
  collapse
}: Controls & { state: Value<'installer.status'>; detail?: Value<'installer.jobs'> }) {
  return (
    <>
      <Facts>
        <Fact label="允许此来源">{copy(state.allowed ? '已允许' : '未允许')}</Fact>
        <Buttons>
          {state.allowed && actions.includes('installer.install') && (
            <Action disabled={locked} onClick={() => void execute('installer.install')}>
              选择 APK
            </Action>
          )}
          {actions.includes('installer.settings') && (
            <Action
              secondary={state.allowed}
              disabled={locked}
              onClick={() => void execute('installer.settings')}
            >
              {state.allowed ? '系统设置' : '管理安装来源权限'}
            </Action>
          )}
          {!state.allowed && (
            <Action secondary disabled={locked} onClick={() => void execute('installer.status')}>
              刷新状态
            </Action>
          )}
        </Buttons>
      </Facts>
      <Note>
        从系统文件选择器选取一个不超过 128 MiB 的完整 APK。核对包名、版本和签名后，仍需在 Android
        中确认。
      </Note>
      {actions.includes('installer.jobs') && (
        <Facts title={copy('安装记录')}>
          <Fact label="最近 20 项">{copy('本机 · 当前账号')}</Fact>
          <Buttons>
            <Action disabled={locked} onClick={() => void execute('installer.jobs')}>
              {records ? '刷新记录' : '查看安装记录'}
            </Action>
            {records && (
              <Action secondary disabled={locked} onClick={collapse}>
                收起
              </Action>
            )}
          </Buttons>
        </Facts>
      )}
      {records && !records.jobs.length && <Note>没有可用的安装记录。</Note>}
      {records?.jobs.map((job) => (
        <Facts key={job.ref} title={job.packageName}>
          <Fact label="版本号">{job.versionCode}</Fact>
          <Fact label="系统状态">{copy(installedStates[job.state])}</Fact>
          <Fact label="提交时间">
            <Time at={job.createdAt} />
          </Fact>
          <Fact label="任务编号末 12 位">{job.ref.slice(-12)}</Fact>
        </Facts>
      ))}
      {records?.truncated && <Note>仅显示最近 20 项。</Note>}
    </>
  );
}

export default deviceSettings<'installer.status', Value<'installer.jobs'>>({
  title: '应用安装与更新',
  status: 'installer.status',
  View: Installer,
  completed(action, data) {
    if (action === 'installer.jobs') return { detail: mobileDeviceValues[action].parse(data) };
    if (action === 'installer.install') {
      const { ref } = mobileDeviceValues[action].parse(data);
      return {
        notice: copy('系统已确认安装。任务编号末 12 位为 {{ref}}。', { ref: ref.slice(-12) })
      };
    }
  }
});

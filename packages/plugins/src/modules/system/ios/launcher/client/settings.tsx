import { mobileDeviceValues } from '@keeco/contracts/mobile-device';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  Action,
  Buttons,
  Fact,
  Facts,
  Note,
  type DeviceSettingsProps
} from '../../../../../libraries/devices/client/DeviceControls';
import { useLauncher } from '../../../../../libraries/devices/launcher/client/useLauncher';

export default function SearchSettings(props: DeviceSettingsProps) {
  if (!props.actions.includes('systemSearch.status')) return null;
  return <SystemSearch {...props} />;
}

function SystemSearch(props: DeviceSettingsProps) {
  const { actions } = props;
  const {
    status: search,
    unknown,
    message,
    refresh,
    locked,
    error,
    submit
  } = useLauncher('systemSearch.status', props);
  function setSearch(enabled: boolean) {
    return submit('systemSearch.set', { enabled }, (result) => {
      if (result.status !== 'completed') return;
      const checked = mobileDeviceValues['systemSearch.set'].safeParse(result.data);
      if (checked.success && checked.data.enabled === enabled)
        return {
          state: checked.data,
          message: copy(enabled ? '系统已接受添加请求。' : '系统已接受移除请求。')
        };
    });
  }
  return (
    <section className="mobile-plugin-members mobile-device-access mobile-personal-settings mobile-launcher-settings">
      <Facts title={copy('系统搜索')}>
        <Fact label="入口偏好">
          {copy(
            search
              ? search.legacy
                ? '原有 4 项'
                : search.enabled
                  ? '已启用 7 项'
                  : '未启用'
              : unknown
          )}
        </Fact>
        <Buttons>
          {search && actions.includes('systemSearch.set') && (
            <>
              {(!search.enabled || search.legacy) && (
                <Action disabled={locked} onClick={() => void setSearch(true)}>
                  {search.legacy ? '更新为 7 个入口' : '添加搜索入口'}
                </Action>
              )}
              {search.enabled && (
                <Action
                  secondary={!!search.legacy}
                  disabled={locked}
                  onClick={() => void setSearch(false)}
                >
                  移除搜索入口
                </Action>
              )}
            </>
          )}
          {refresh}
        </Buttons>
      </Facts>
      <Note>仅发布功能名称，不索引会话或文件。显示时间由系统决定。</Note>
      {message}
      <Facts title={copy('可搜索的功能')}>
        <Fact label="新草稿">{copy('拍照、选照片、选文件')}</Fact>
        <Fact label="功能页">{copy('相机、系统分享、日历、设备权限')}</Fact>
      </Facts>
      <Note>停用插件不会移除搜索入口。也可从 Siri 管理 KeeCo 系统搜索入口。</Note>
      {error}
    </section>
  );
}

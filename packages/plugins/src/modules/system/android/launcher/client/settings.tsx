import { useState } from 'react';
import { Select } from '@keeco/components/basic';
import {
  mobileDraftDestinations,
  type MobileDraftDestination
} from '@keeco/contracts/mobile-device';
import { handoffOutcome } from '../../../../system-shared/client/deviceHandoff';
import { launcherLabels } from '../../../../system-shared/client/launcher';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  Action,
  Buttons,
  Fact,
  Facts,
  Note,
  type DeviceSettingsProps
} from '../../../../system-shared/client/DeviceControls';
import { useLauncher } from '../../../../system-shared/client/useLauncher';

const locations = {
  'shortcut.pin': '桌面快捷方式',
  'widget.pin': '桌面小组件',
  'tile.add': '快捷设置磁贴'
} as const;
type Location = keyof typeof locations;
type Destination = MobileDraftDestination | 'home';

export default function LauncherSettings(props: DeviceSettingsProps) {
  if (!props.actions.includes('launcher.status')) return null;
  return <Launcher {...props} />;
}

function Launcher(props: DeviceSettingsProps) {
  const { actions } = props;
  const {
    status: home,
    unknown,
    message,
    refresh,
    locked,
    pending,
    error,
    submit,
    clear
  } = useLauncher('launcher.status', props);
  const available = (Object.keys(locations) as Location[]).filter((action) =>
    actions.includes(action)
  );
  const [location, setLocation] = useState(available[0]);
  const [destination, setDestination] = useState<Destination>('home');

  function pin(action: Location) {
    const input = action === 'widget.pin' || destination === 'home' ? {} : { destination };
    return submit(action, input, (result) => {
      if (action === 'tile.add' && result.status === 'completed')
        return {
          message:
            handoffOutcome(action, result.status, result.data) ??
            copy('系统已确认磁贴在快捷设置中。')
        };
      if ((action === 'shortcut.pin' || action === 'widget.pin') && result.status === 'opened')
        return { message: copy('已请求添加。请在桌面确认后重新核对。') };
    });
  }
  return (
    <section className="mobile-plugin-members mobile-device-access mobile-personal-settings mobile-launcher-settings">
      {location && (
        <>
          <Facts title={copy('主屏幕与快捷设置')}>
            <div>
              <span>{copy('添加位置')}</span>
              <Select<Location>
                aria-label={copy('添加位置')}
                className="mobile-personal-input"
                virtual={false}
                value={location}
                disabled={locked}
                options={available.map((value) => ({ value, label: copy(locations[value]) }))}
                onChange={(value) => {
                  clear();
                  setLocation(value);
                }}
              />
            </div>
            {location === 'widget.pin' ? (
              <Fact label="小组件入口">{copy('主页、拍照、选照片、选文件')}</Fact>
            ) : (
              <div>
                <span>{copy('点击后')}</span>
                <Select<Destination>
                  aria-label={copy('点击后')}
                  className="mobile-personal-input"
                  virtual={false}
                  value={destination}
                  disabled={locked}
                  options={(['home', ...mobileDraftDestinations] as const).map((value) => ({
                    value,
                    label: copy(launcherLabels[value])
                  }))}
                  onChange={(value) => {
                    clear();
                    setDestination(value);
                  }}
                />
              </div>
            )}
            <Buttons>
              <Action disabled={locked} onClick={() => void pin(location)}>
                {pending ? '等待系统确认' : '在系统中添加'}
              </Action>
            </Buttons>
          </Facts>
          <Note>拍照或选择的附件只加入本机新草稿，不会自动发送。</Note>
          {message}
        </>
      )}
      <Facts title={copy('已固定在桌面')}>
        <Fact label="快捷方式">
          {home
            ? home.pinned.map((key) => copy(launcherLabels[key])).join('、') || copy('未发现')
            : copy(unknown)}
        </Fact>
        <Fact label="小组件">
          {home ? copy('{{count}} 个', { count: home.widgets }) : copy(unknown)}
        </Fact>
        <Buttons>{refresh}</Buttons>
      </Facts>
      {actions.includes('tile.add') && <Note>磁贴状态请在快捷设置中查看。</Note>}
      {error}
    </section>
  );
}

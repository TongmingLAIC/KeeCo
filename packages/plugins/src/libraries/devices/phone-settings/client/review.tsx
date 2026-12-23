import { mobileDeviceActions, mobileSettingLabels } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { type Review, type Reviews, direct, plain } from '../../client/core';

export const changeSetting: NonNullable<Review['describe']> = (tool, input) => {
  const set = tool === 'device.settings.set';
  const action = interfaceCopy(set ? '修改系统设置' : '打开系统设置页');
  const result = mobileDeviceActions[set ? 'settings.set' : 'settings.open'].safeParse(input);
  if (!result.success) return { action, unavailable: true };
  const value = 'value' in result.data ? result.data.value : undefined;
  // Android separates display writes and notification policy access. Stream volume needs neither.
  const key = result.data.key;
  const settingsPermission =
    key === 'display.brightness' || key === 'display.screen-timeout'
      ? ('settings-write' as const)
      : key === 'sound.ringer-mode' || key === 'focus.do-not-disturb'
        ? ('do-not-disturb' as const)
        : undefined;
  return {
    action,
    device: {
      icon: 'mobile' as const,
      ...(set && androidPresentation() && settingsPermission ? { settingsPermission } : {}),
      fields: [
        {
          label: interfaceCopy('设置项'),
          value: interfaceCopy(mobileSettingLabels[result.data.key])
        },
        ...(value === undefined
          ? []
          : [
              {
                label: interfaceCopy('目标值'),
                value:
                  typeof value === 'number'
                    ? key === 'display.brightness'
                      ? `${value}%`
                      : String(value)
                    : interfaceCopy(settingValues[String(value)]!)
              }
            ])
      ],
      hint: set ? direct() : interfaceCopy('允许后会打开系统页面，由你自己操作。')
    }
  };
};
const settingValues: Record<string, string> = {
  true: '开',
  false: '关',
  normal: '响铃',
  vibrate: '振动',
  silent: '静音'
};
export default {
  'settings.set': {
    permission: { title: '手机设置', confirm: '确认调整' },
    describe: changeSetting,
    completed: '系统设置已修改'
  },
  'settings.read': {
    describe: plain(
      'settings.read',
      '读取系统设置',
      'mobile',
      '亮度、音量、勿扰和网络开关等设置的当前值'
    ),
    completed: '已读取系统设置'
  }
} satisfies Reviews;

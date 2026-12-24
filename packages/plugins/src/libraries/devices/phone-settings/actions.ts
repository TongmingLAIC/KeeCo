import {
  iosSettingActions,
  mobileSettingLabels,
  iosReadableSettings,
  mobileDeviceValues
} from '@keeco/contracts/mobile-device';
import { type DevicePlugin, confirmed, text, summary } from '../define.js';

export default {
  actions: {
    'settings.read': {
      guide: ({ ios }) =>
        ios
          ? `只读取 iOS 可提供的设置，keys 可选 ${iosReadableSettings.map((key) => key + '（' + mobileSettingLabels[key] + '）').join('、')}。亮度和音量为百分比。专注状态取决于系统分享权限，缺少 value 时不可推断开关状态。`
          : `读取系统设置的当前值，keys 只能取目录里的键：${Object.entries(mobileSettingLabels)
              .map(([key, name]) => `${key}（${name}）`)
              .join(
                '、'
              )}。亮度和音量是0到100，自动锁屏时间是秒，响铃模式是 normal、vibrate、silent，其余是开关。结果里没有 value 的项在这台手机上读不到。不需要用户确认。`,
      schema: ({ ios }) => (ios ? iosSettingActions['settings.read'] : undefined)
    },
    'settings.set': {
      audit: ({ key }) => ({ settingKey: key }),
      verify({ data }, scope) {
        if (!data || !scope) return;
        const feedback = mobileDeviceValues['settings.set'].parse(data);
        if (feedback.key !== scope.settingKey) throw new Error('device_invalid_result');
        return { feedback };
      },
      guide: ({ ios }) =>
        ios
          ? `仅可设置本机屏幕亮度，key 为 display.brightness，value 为 0 到 100 的整数。previous 和 current 为设置前后的实测值。${confirmed}`
          : `修改一项系统设置，key 和取值同 settings.read。可以调整亮度、自动锁屏时间、三个音量、响铃模式和勿扰模式。通过 Shizuku 切换 Wi-Fi、蓝牙、移动数据、飞行模式、省电或深色模式时，必须由本人在手机上逐次确认。收到 settings_panel_required 时用 settings.open 打开对应的系统页面，由用户自己切换。收到 write_unverified 时先核实当前状态，禁止自动重试。previous 和 current 是系统实测值。勿扰模式的 ownRule 仅代表 KeeCo 规则，filter 为实际生效的全局过滤方式，不要承诺可以撤销其他规则。permission_denied 表示用户还没有在系统设置里给 KeeCo 这项特殊授权。${confirmed}`,
      schema: ({ ios }) => (ios ? iosSettingActions['settings.set'] : undefined)
    }
  },
  catalog({ has, ios }) {
    return summary(
      has('settings.read') &&
        text('查看系统允许读取的设备设置。', 'View the device settings available to this app.'),
      has('settings.set') &&
        (!ios
          ? text(
              '授权后可调整亮度、息屏时间、音量、响铃和勿扰。使用 Shizuku 切换网络、省电和深色模式时需逐次确认。',
              'Adjust brightness, timeout, volume, ringer and Do Not Disturb with permission. Confirm each network, battery saver or dark mode change made through Shizuku.'
            )
          : text('核对后可调整屏幕亮度。', 'Review changes to screen brightness.')),
      has('settings.open') &&
        text('其他选项由你在系统设置中操作。', 'Use system settings for other options.')
    );
  }
} satisfies DevicePlugin;

import { mobileDeviceLabels, mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { launcherLabel } from './launcher';
import { type Reviews, type Review, standard } from '../../../../../libraries/devices/client/core';

function pin(name: 'shortcut.pin' | 'tile.add', hint: string): NonNullable<Review['describe']> {
  return (_tool, input) => {
    const action = interfaceCopy(mobileDeviceLabels[name]);
    const parsed = mobileDeviceActions[name].safeParse(input);
    if (!parsed.success) return { action, unavailable: true };
    const target = launcherLabel('destination' in parsed.data ? parsed.data.destination : 'home');
    if (!target) return { action, unavailable: true };
    const fields = [{ label: interfaceCopy('点击后'), value: interfaceCopy(target) }];
    if ('destination' in parsed.data)
      fields.push({
        label: interfaceCopy('附件去向'),
        value: interfaceCopy('本机新草稿，不会自动发送')
      });
    return {
      action,
      device: {
        icon: 'mobile',
        fields,
        confirmLabel: interfaceCopy('在手机上核对'),
        hint: interfaceCopy(hint)
      }
    };
  };
}

export default {
  'shortcut.pin': {
    describe: pin('shortcut.pin', '请在系统桌面确认是否添加 KeeCo 快捷方式。'),
    opened: '已请求添加桌面快捷方式',
    completed: '已请求添加桌面快捷方式'
  },
  'widget.pin': {
    describe: standard('widget.pin', '请在系统桌面确认是否添加 KeeCo 小组件。'),
    opened: '已请求添加桌面小组件',
    completed: '已请求添加桌面小组件'
  },
  'tile.add': {
    describe: pin('tile.add', '请在快捷设置面板确认是否添加 KeeCo 磁贴。'),
    opened: '已请求添加快捷设置磁贴',
    completed: '已添加快捷设置磁贴'
  }
} satisfies Reviews;

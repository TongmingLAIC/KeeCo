import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { type DevicePlugin, text, summary } from '../../../../libraries/devices/define.js';
import { launcherRequest } from './discovery.js';
export default {
  discovery: { kind: 'entry', match: launcherRequest },
  actions: {
    'shortcut.pin': {
      completedAs: 'opened',
      audit: ({ destination }) => ({ destination: destination ?? 'home' }),
      guide: ({ hasLauncherTargets }) =>
        !hasLauncherTargets
          ? '向桌面请求添加仅打开 KeeCo 的快捷方式。'
          : '向系统桌面请求固定 KeeCo 快捷方式。省略 destination 打开主页，photo 拍照、photos 选照片、file 选文件均由本人稍后点击并确认，加入本机新草稿。仅确认提交，不保证已固定。',
      schema: ({ hasLauncherTargets }) =>
        hasLauncherTargets ? undefined : mobileDeviceActions['widget.pin']
    },
    'widget.pin': {
      completedAs: 'opened',
      guide: ({ hasLauncherTargets }) =>
        !hasLauncherTargets
          ? '向桌面请求添加仅打开 KeeCo 的小组件。'
          : '向桌面请求添加 KeeCo 小组件，含主页、拍照、选照片、选文件入口。由本人确认摆放，提交不代表已添加。'
    },
    'tile.add': {
      requiresCompletion: true,
      audit: ({ destination }) => ({ destination: destination ?? 'home' }),
      guide: ({ hasLauncherTargets }) =>
        !hasLauncherTargets
          ? '请求在快捷设置中添加打开 KeeCo 的磁贴。'
          : '请求添加一个 KeeCo 快捷设置磁贴。省略 destination 打开主页，photo 拍照、photos 选照片、file 选文件均由本人稍后点击并确认，加入本机新草稿。是否添加以系统确认为准。',
      schema: ({ hasLauncherTargets }) =>
        hasLauncherTargets ? undefined : mobileDeviceActions['widget.pin']
    }
  },
  catalog({ has }) {
    return summary(
      has('launcher.status') &&
        text(
          '核对本机已固定的 KeeCo 快捷方式和小组件数量。',
          'Check pinned KeeCo shortcuts and widget count.'
        ),
      has('shortcut.pin') && text('请求固定桌面快捷方式。', 'Request a home screen shortcut.'),
      has('widget.pin') && text('请求添加桌面小组件。', 'Request a home screen widget.'),
      has('tile.add') && text('在快捷设置添加磁贴。', 'Add a Quick Settings tile.'),
      has('launcher.status') &&
        (has('shortcut.pin') || has('widget.pin') || has('tile.add')) &&
        text(
          '点击入口可拍照、选照片或选文件，放入本机新草稿。',
          'Tap an entry to take a photo or choose photos or files for a new local draft.'
        )
    );
  }
} satisfies DevicePlugin;

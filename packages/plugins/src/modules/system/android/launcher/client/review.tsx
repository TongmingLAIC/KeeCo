import { type Reviews, standard } from '../../../../system-shared/client/reviews/core';

export default {
  'shortcut.pin': {
    describe: standard('shortcut.pin', '请在系统桌面确认是否添加 KeeCo 快捷方式。'),
    opened: '已请求添加桌面快捷方式',
    completed: '已请求添加桌面快捷方式'
  },
  'widget.pin': {
    describe: standard('widget.pin', '请在系统桌面确认是否添加 KeeCo 小组件。'),
    opened: '已请求添加桌面小组件',
    completed: '已请求添加桌面小组件'
  },
  'tile.add': {
    describe: standard('tile.add', '请在快捷设置面板确认是否添加 KeeCo 磁贴。'),
    opened: '已请求添加快捷设置磁贴',
    completed: '已添加快捷设置磁贴'
  }
} satisfies Reviews;

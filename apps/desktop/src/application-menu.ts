import { desktopText, type DesktopLanguage } from './localization.js';
import type { MenuItemConstructorOptions } from 'electron';

/** Only existing application destinations are exposed to the native host. */
export const MENU_DESTINATIONS = [
  { label: '此刻', path: '/' },
  { label: '资料', path: '/files' },
  { label: '记忆', path: '/memory/personal' },
  { label: '自动化', path: '/automations' },
  { label: '应用', path: '/applications' },
  { label: '应用商店', path: '/market' },
  { label: '通知', path: '/notifications' },
  { label: '我的', path: '/profile' }
] as const;

export function applicationMenu(options: {
  language?: DesktopLanguage;
  platform: string;
  packaged: boolean;
  navigate: (path: string) => void;
  show: () => void;
  quit: () => void;
  checkUpdate: () => void;
  openBrowser: () => void;
}): MenuItemConstructorOptions[] {
  const mac = options.platform === 'darwin';
  const destination = (
    label: string,
    path: string,
    accelerator?: string
  ): MenuItemConstructorOptions => ({
    id: `navigate:${path}`,
    label,
    ...(accelerator ? { accelerator } : {}),
    enabled: false,
    click: () => options.navigate(path)
  });
  const quit: MenuItemConstructorOptions = {
    label: '退出 KeeCo',
    accelerator: mac ? 'Command+Q' : 'Alt+F4',
    click: options.quit
  };
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'KeeCo',
      submenu: [
        { role: 'about', label: '关于 KeeCo' },
        { id: 'check-update', label: '检查更新…', click: options.checkUpdate },
        { type: 'separator' },
        {
          id: 'browser-open',
          label: '在浏览器打开',
          click: () => options.openBrowser()
        },
        { type: 'separator' },
        destination('设置…', '/settings?section=appearance', 'CmdOrCtrl+,'),
        ...(mac
          ? [
              { type: 'separator' as const },
              { role: 'services' as const, label: '服务' },
              { type: 'separator' as const },
              { role: 'hide' as const, label: '隐藏 KeeCo' },
              { role: 'hideOthers' as const, label: '隐藏其他应用' },
              { role: 'unhide' as const, label: '显示全部' }
            ]
          : []),
        { type: 'separator' },
        quit
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'pasteAndMatchStyle', label: '粘贴并匹配样式' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '前往',
      submenu: MENU_DESTINATIONS.map(({ label, path }) => destination(label, path))
    },
    {
      label: '视图',
      submenu: [
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '切换全屏' },
        ...(!options.packaged
          ? [
              { type: 'separator' as const },
              {
                label: '开发',
                submenu: [
                  { role: 'reload' as const, label: '重新加载界面' },
                  { role: 'toggleDevTools' as const, label: '开发者工具' }
                ]
              }
            ]
          : [])
      ]
    },
    {
      role: 'windowMenu',
      label: '窗口',
      submenu: [
        { label: '显示 KeeCo', click: options.show },
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放窗口' },
        { role: 'close', label: '关闭窗口' },
        ...(mac
          ? [{ type: 'separator' as const }, { role: 'front' as const, label: '前置全部窗口' }]
          : [])
      ]
    }
  ];
  const translate = (items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] =>
    items.map((item) => ({
      ...item,
      ...(item.label ? { label: desktopText(item.label, options.language ?? 'zh-CN') } : {}),
      ...(Array.isArray(item.submenu) ? { submenu: translate(item.submenu) } : {})
    }));
  return translate(template);
}

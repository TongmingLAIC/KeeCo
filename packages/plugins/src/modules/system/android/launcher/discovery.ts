export function launcherRequest(part: string) {
  const entries: string[] = [];
  if (/快捷方式|主屏幕?图标|桌面图标|\b(?:app |home screen )?shortcut\b/iu.test(part))
    entries.push('device.shortcut.pin');
  if (/小组件|桌面组件|\bwidget\b/iu.test(part)) entries.push('device.widget.pin');
  if (/磁贴|快捷设置.*(?:按钮|入口)|\bquick settings tile\b/iu.test(part))
    entries.push('device.tile.add');
  if (!entries.length) return;
  if (
    !/添加|新增|固定|创建|放到|放在|加到|装到|\b(?:pin|add|create|place)\b/iu.test(part) ||
    /不要|移除|删除|取消|\b(?:remove|delete|unpin)\b/iu.test(part)
  )
    return [];
  return entries;
}

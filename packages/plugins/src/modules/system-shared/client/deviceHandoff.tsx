import {
  mobileHandoffFeedback,
  mobilePanelFeedback,
  mobileSettingChange,
  mobileSettingLabels
} from '@keeco/contracts/mobile-device';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

const filters = {
  all: '允许全部',
  priority: '仅限优先事项',
  alarms: '仅限闹钟',
  none: '全部静音',
  unknown: '待核实'
};
const rules = { active: '已生效', inactive: '未生效', disabled: '已停用', unknown: '待核实' };
const modes = { normal: '响铃', vibrate: '振动', silent: '静音' };

export function settingEvidence(
  action: string,
  status: unknown,
  data: unknown,
  expected?: unknown
) {
  const schema =
    action === 'settings.open' && status === 'opened'
      ? mobilePanelFeedback
      : action === 'settings.set' && status === 'completed'
        ? mobileSettingChange
        : undefined;
  const parsed = schema?.safeParse(data);
  if (!parsed?.success || (expected !== undefined && expected !== parsed.data.key)) return;
  const { key, previous, current, filter, ownRule } = parsed.data;
  function display(value: typeof current) {
    if (typeof value === 'boolean') return copy(value ? '已开启' : '已关闭');
    if (typeof value === 'string') return copy(modes[value]);
    if (key === 'display.screen-timeout') return copy('{{count}} 秒', { count: value });
    return key === 'display.brightness' || key.startsWith('sound.volume.')
      ? value + '%'
      : String(value);
  }
  return {
    name: copy(mobileSettingLabels[key]),
    current: display(current),
    previous: previous === undefined ? undefined : display(previous),
    filter: filter && copy(filters[filter]),
    rule: ownRule && copy(rules[ownRule])
  };
}

// Only use explicit, action-specific evidence. Opening a chooser never proves delivery.
export function handoffOutcome(action: string, status: unknown, data: unknown) {
  if (
    status === 'opened' &&
    (action === 'file.share' || action === 'share.text') &&
    mobileHandoffFeedback[action].safeParse(data).success
  )
    return copy('已选择分享目标，无法确认送达');
  if (status === 'completed' && action === 'tile.add') {
    const result = mobileHandoffFeedback[action].safeParse(data);
    if (result.success)
      return copy(result.data.outcome === 'added' ? '已添加快捷设置磁贴' : '快捷设置中已有此磁贴');
  }
  const setting = settingEvidence(action, status, data);
  if (!setting) return;
  if (setting.rule)
    return copy('KeeCo 规则{{rule}}，系统勿扰模式{{state}}', {
      rule: setting.rule,
      state: setting.current
    });
  if (setting.filter)
    return copy('系统勿扰模式{{state}}，通知过滤方式为{{filter}}', {
      state: setting.current,
      filter: setting.filter
    });
  if (setting.current === copy('已开启') || setting.current === copy('已关闭'))
    return copy('{{name}}{{state}}', { name: setting.name, state: setting.current });
  return copy('{{name}}当前为{{value}}', { name: setting.name, value: setting.current });
}

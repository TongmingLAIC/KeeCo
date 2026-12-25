import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { MenuProps } from '@keeco/components/basic';
export type TabCloseAction = 'close' | 'close-right' | 'close-others' | 'close-all';
type Tab = { key: string };
export function tabCloseTargets(tabs: Tab[], key: string, action: TabCloseAction) {
  const index = tabs.findIndex((tab) => tab.key === key);
  if (index < 0) return [];
  return tabs
    .filter(
      (tab, i) =>
        action === 'close-all' ||
        (action === 'close'
          ? tab.key === key
          : action === 'close-right'
            ? i > index
            : tab.key !== key)
    )
    .map((tab) => tab.key);
}
export function tabCloseMenu(tabs: Tab[], key: string): NonNullable<MenuProps['items']> {
  return (
    [
      ['close', interfaceCopy('关闭标签页')],
      ['close-right', interfaceCopy('关闭右侧标签页')],
      ['close-others', interfaceCopy('关闭其他标签页')],
      ['close-all', interfaceCopy('关闭所有标签页')]
    ] as const
  ).map(([action, label]) => ({
    key: action,
    label,
    disabled: tabCloseTargets(tabs, key, action).length === 0
  }));
}
/** A cancellation/save in progress stops the batch; only approved files may be removed. */
export async function approvedTabCloses(
  keys: string[],
  canClose: (key: string) => boolean | Promise<boolean>
) {
  const approved: string[] = [];
  for (const key of [...new Set(keys)]) {
    if (!(await canClose(key))) break;
    approved.push(key);
  }
  return approved;
}

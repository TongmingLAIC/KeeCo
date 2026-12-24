import { tabPresentation } from './workspaceTabRegistry';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { SessionTab } from './useWorkspaceTabs';
/** Display disambiguation never changes authoritative resource identity or stored names. */
export function workspaceTabLabel(tab: SessionTab, tabs: SessionTab[]) {
  const fixed: Partial<Record<SessionTab['kind'], string>> = {
    start: '新标签页',
    changes: '产物与变更',
    goals: '目标与续行',
    participants: '参与与权限',
    fork: '会话分支'
  };
  if (tab.kind === 'plugin') {
    const label = interfaceCopy(tab.title);
    return { label, description: label };
  }
  const source = fixed[tab.kind];
  if (
    source &&
    [source, interfaceCopy(source, {}, 'zh-CN'), interfaceCopy(source, {}, 'en-US')].includes(
      tab.title
    )
  ) {
    const label = interfaceCopy(source);
    return { label, description: label };
  }
  const presentation = tabPresentation(tab, tabs);
  const label = presentation.label ?? tab.title;
  return { label, description: presentation.description ?? label };
}

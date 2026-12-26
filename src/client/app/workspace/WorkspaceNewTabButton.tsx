import { workspaceTools } from './workspaceTabRegistry';
import type { WorkspaceTool } from '@keeco/shared/pluginUI/workspaceTabs';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { tabCloseMenu, type TabCloseAction } from './workspaceTabActions';
import { EditorTabAction, EditorTabMenu } from '@keeco/components/advanced/EditorTabStrip';
import { Plus, ChevronDown } from 'lucide-react';
import type { ToolPanelCapability } from './toolPanelCapabilities';

/** How a click on the entry resolves, derived from the manifest and the
    session window's live tabs: create, append a sub-tab, or focus. The popup
    itself renders plain icon+label rows — an already-open entry is activated
    silently instead of announcing its state. */
export type CapabilityItemState = 'new' | 'append' | 'open';
export interface WorkspaceCapabilityItem extends Pick<
  ToolPanelCapability,
  'key' | 'label' | 'icon' | 'group'
> {
  state: CapabilityItemState;
}

const GROUP_LABELS: Record<ToolPanelCapability['group'], string> = {
  workspace: '工作区',
  surfaces: '主标签页',
  settings: '设置'
};

export function WorkspaceNewTabButton({
  onNew,
  tabs = [],
  active,
  onSelect,
  onReopen,
  onOpen,
  onClose,
  onNewResource,
  allTabs = tabs,
  dirtyTabs,
  showMenu = true,
  capabilities,
  onOpenCapability
}: {
  onNew?: (full?: boolean) => void;
  onNewResource?: (kind: WorkspaceTool) => void;
  tabs?: { key: string; title: string }[];
  active?: string | null;
  onSelect?: (key: string) => void;
  onOpen?: () => void;
  onClose?: (action: TabCloseAction) => void;
  onReopen?: () => void;
  dirtyTabs?: ReadonlySet<string>;
  allTabs?: { key: string; title: string; kind?: string }[];
  showMenu?: boolean;
  /** Declared main-tab capabilities; present turns the "+" into the capability popup. */
  capabilities?: readonly WorkspaceCapabilityItem[];
  onOpenCapability?: (key: string) => void;
}) {
  useInterfaceLanguage();
  const capabilityMenu = capabilities?.length ? (
    <EditorTabMenu
      trigger={['click']}
      placement="bottomRight"
      rootClassName="workspace-new-tab-menu"
      menu={{
        items: [...new Set(capabilities.map((item) => item.group))].flatMap((group) => [
          {
            type: 'group' as const,
            label: interfaceCopy(GROUP_LABELS[group])
          },
          ...capabilities
            .filter((item) => item.group === group)
            .map((item) => ({
              key: item.key,
              label: (
                <span className="workspace-capability-item">
                  <item.icon size={15} aria-hidden />
                  <span>{interfaceCopy(item.label)}</span>
                </span>
              ),
              title: interfaceCopy(item.label)
            }))
        ]),
        onClick: ({ key }) => onOpenCapability?.(key)
      }}
    >
      <EditorTabAction
        htmlType="button"
        aria-label={interfaceCopy('新建标签页')}
        aria-haspopup="menu"
        title={interfaceCopy('新建标签页')}
      >
        <Plus size={18} />
      </EditorTabAction>
    </EditorTabMenu>
  ) : null;
  return (
    <>
      {capabilityMenu ??
        (onNew ? (
          <EditorTabAction
            htmlType="button"
            aria-label={interfaceCopy('新建标签页')}
            title={interfaceCopy('新建标签页')}
            onClick={() => onNew()}
          >
            <Plus size={18} />
          </EditorTabAction>
        ) : null)}
      {showMenu ? (
        <EditorTabMenu
          trigger={['click']}
          placement="bottomRight"
          rootClassName="workspace-new-tab-menu"
          menu={{
            items: [
              ...(onNewResource
                ? [...workspaceTools.values()].map(({ kind, menuLabel }) => ({
                    key: 'tool:' + kind,
                    label: interfaceCopy(menuLabel)
                  }))
                : []),
              ...(onOpen ? [{ key: 'open', label: interfaceCopy('打开文件…') }] : []),
              ...(tabs.length
                ? [
                    {
                      type: 'group' as const,
                      label: interfaceCopy('已打开的标签页'),
                      children: tabs.map((tab) => ({
                        key: `tab:${tab.key}`,
                        label: dirtyTabs?.has(tab.key)
                          ? interfaceCopy('{{v0}} · 未保存', { v0: tab.title })
                          : tab.title,
                        title: tab.title
                      }))
                    }
                  ]
                : []),
              ...(onReopen
                ? [{ key: 'reopen', label: interfaceCopy('重新打开已关闭的标签页') }]
                : []),
              ...(onClose && active ? tabCloseMenu(allTabs, active) : [])
            ],
            selectedKeys: active ? [`tab:${active}`] : [],
            onClick: ({ key }) =>
              key.startsWith('tool:') && workspaceTools.has(key.slice(5))
                ? onNewResource?.(key.slice(5) as WorkspaceTool)
                : key === 'open'
                  ? onOpen?.()
                  : key.startsWith('tab:')
                    ? onSelect?.(key.slice(4))
                    : key === 'reopen'
                      ? onReopen?.()
                      : onClose?.(key as TabCloseAction)
          }}
        >
          <EditorTabAction
            htmlType="button"
            data-workspace-overflow="true"
            aria-label={interfaceCopy('打开标签页菜单')}
            title={interfaceCopy('已打开的标签页')}
          >
            <ChevronDown size={18} />
          </EditorTabAction>
        </EditorTabMenu>
      ) : null}
    </>
  );
}

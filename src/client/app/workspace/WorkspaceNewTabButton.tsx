import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { tabCloseMenu, type TabCloseAction } from './workspaceTabActions';
import { EditorTabAction, EditorTabMenu } from '@keeco/components/advanced/EditorTabStrip';
import { Dropdown } from '@keeco/components/basic';
import { Plus, ChevronDown } from 'lucide-react';
import type { ToolPanelCapability } from './toolPanelCapabilities';

/** How the popup describes the click's effect, derived from the manifest and
    the session window's live tabs: create, append a sub-tab, or focus. */
export type CapabilityItemState = 'new' | 'append' | 'open';
export interface WorkspaceCapabilityItem extends Pick<ToolPanelCapability, 'key' | 'label' | 'icon' | 'group'> {
  state: CapabilityItemState;
}

const GROUP_LABELS: Record<ToolPanelCapability['group'], string> = {
  workspace: '工作区',
  surfaces: '主标签页',
  settings: '设置'
};

const STATE_LABELS: Record<CapabilityItemState, string> = {
  new: '新建',
  append: '新建子标签页',
  open: '已打开'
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
  onNewResource?: (kind: 'browser' | 'computer') => void;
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
    <Dropdown
      trigger={['click']}
      placement="bottomRight"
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
                  <span className="workspace-capability-state">
                    {interfaceCopy(STATE_LABELS[item.state])}
                  </span>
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
    </Dropdown>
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
          menu={{
            items: [
              ...(onNewResource
                ? [
                    { key: 'browser', label: interfaceCopy('打开浏览器') },
                    { key: 'computer', label: interfaceCopy('电脑操作') }
                  ]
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
              key === 'browser' || key === 'computer'
                ? onNewResource?.(key)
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

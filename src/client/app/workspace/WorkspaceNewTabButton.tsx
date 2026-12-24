import { workspaceTools } from './workspaceTabRegistry';
import type { WorkspaceTool } from '@keeco/shared/pluginUI/workspaceTabs';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { tabCloseMenu, type TabCloseAction } from './workspaceTabActions';
import { EditorTabAction, EditorTabMenu } from '@keeco/components/advanced/EditorTabStrip';
import { Plus, ChevronDown } from 'lucide-react';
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
  showMenu = true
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
}) {
  useInterfaceLanguage();
  return (
    <>
      {onNew ? (
        <EditorTabAction
          htmlType="button"
          aria-label={interfaceCopy('新建标签页')}
          title={interfaceCopy('新建标签页')}
          onClick={() => onNew()}
        >
          <Plus size={18} />
        </EditorTabAction>
      ) : null}
      {showMenu ? (
        <EditorTabMenu
          trigger={['click']}
          placement="bottomRight"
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

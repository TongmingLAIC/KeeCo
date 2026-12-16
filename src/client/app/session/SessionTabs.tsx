import { useMobileForm } from '../../shared/hooks/useMobileForm';
import { WorkspaceGuideButton as Button } from '@keeco/components/advanced/WorkspaceGuideButton';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Dropdown } from '@keeco/components/basic';
import { FileDiff, FileText, Folder, Globe, MoreHorizontal, Target } from 'lucide-react';
import { type SessionTool } from './useSessionTabs';
import './SessionTabs.css';

/** Shortcuts only: resources are loaded in their own tabs after the user opens them. */
export function SessionTabStart({
  hasSession,
  localMobile,
  goalsAvailable = true,
  interactionResourcesAvailable = true,
  onOpen,
  onOpenFile,
  onOpenProjectFiles,
  onOpenProjectChanges,
  onWhiteboard,
  children
}: {
  hasSession: boolean;
  localMobile?: boolean;
  goalsAvailable?: boolean;
  interactionResourcesAvailable?: boolean;
  onOpen: (tool: SessionTool) => void;
  onOpenFile: () => void;
  onOpenProjectFiles?: () => void;
  onOpenProjectChanges?: () => void;
  onWhiteboard?: (create: boolean) => void;
  children?: import('react').ReactNode;
}) {
  useInterfaceLanguage();
  const compact = useMobileForm();
  return (
    <section
      className="sess-tab-start"
      data-compact={compact || undefined}
      aria-label={interfaceCopy(compact ? '工具' : '标签页首页')}
    >
      <nav className="sess-tab-start-content" aria-label={interfaceCopy('工具快捷入口')}>
        <div className="sess-tab-start-grid">
          <Button type="text" onClick={onOpenProjectFiles ?? onOpenFile}>
            <Folder size={20} aria-hidden />
            <span>{interfaceCopy(onOpenProjectFiles ? '项目文件' : '打开文档')}</span>
          </Button>
          {children}
          {interactionResourcesAvailable && (
            <Button type="text" onClick={() => onOpen('browser')}>
              <Globe size={18} aria-hidden />
              <span>{interfaceCopy('浏览器')}</span>
            </Button>
          )}
          {localMobile && onOpenProjectFiles && (
            <Button type="text" onClick={onOpenFile}>
              <FileText size={18} aria-hidden />
              <span>{interfaceCopy('打开文档')}</span>
            </Button>
          )}
          {localMobile && hasSession && goalsAvailable && (
            <Button type="text" onClick={() => onOpen('goals')}>
              <Target size={18} aria-hidden />
              <span>{interfaceCopy('目标与续行')}</span>
            </Button>
          )}
          {!localMobile && (
            <Button type="text" onClick={onOpenProjectChanges ?? (() => onOpen('changes'))}>
              <FileDiff size={18} aria-hidden />
              <span>{interfaceCopy('变更')}</span>
            </Button>
          )}
        </div>
        {!localMobile && (
          <Dropdown
            trigger={['click']}
            menu={{
              items: [
                ...(onOpenProjectFiles
                  ? [{ key: 'document', label: interfaceCopy('打开文档'), onClick: onOpenFile }]
                  : []),
                ...(interactionResourcesAvailable
                  ? [
                      {
                        key: 'computer',
                        label: interfaceCopy('电脑操作'),
                        onClick: () => onOpen('computer')
                      }
                    ]
                  : []),
                ...(onWhiteboard
                  ? [
                      {
                        key: 'whiteboard-new',
                        label: interfaceCopy('新建白板'),
                        onClick: () => onWhiteboard(true)
                      },
                      {
                        key: 'whiteboard-open',
                        label: interfaceCopy('打开白板'),
                        onClick: () => onWhiteboard(false)
                      }
                    ]
                  : []),
                ...(onOpenProjectChanges
                  ? [
                      {
                        key: 'changes',
                        label: interfaceCopy('会话产物'),
                        onClick: () => onOpen('changes')
                      }
                    ]
                  : []),
                ...(hasSession
                  ? [
                      {
                        key: 'goals',
                        label: interfaceCopy('目标与续行'),
                        onClick: () => onOpen('goals')
                      },
                      {
                        key: 'fork',
                        label: interfaceCopy('会话分支'),
                        onClick: () => onOpen('fork')
                      },
                      {
                        key: 'participants',
                        label: interfaceCopy('参与与权限'),
                        onClick: () => onOpen('participants')
                      }
                    ]
                  : [])
              ]
            }}
          >
            <Button type="text" className="sess-tab-start-more">
              <MoreHorizontal size={22} aria-hidden />
              <span>{interfaceCopy('更多工具')}</span>
            </Button>
          </Dropdown>
        )}
      </nav>
    </section>
  );
}

export { WorkspaceTabs as SessionTabs } from '../workspace/WorkspaceTabs';

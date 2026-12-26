import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { SidebarIconButton } from '@keeco/components/advanced/SidebarNavigation';
import { TextInput } from '@keeco/components/basic/TextFields';
import { useRef, useState, type ReactElement, type ReactNode } from 'react';
import { Dropdown, Modal } from '@keeco/components/basic';
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowDownUp,
  ArrowUp,
  Brain,
  Folder,
  FolderOpen,
  Folders,
  MessagesSquare,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Settings,
  Trash2
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import type { ProjectView } from '@keeco/contracts';
import {
  announceProjectsChanged,
  getProject,
  projectHref,
  projectManagementHref,
  updateProject
} from '@keeco/plugins/projects/client/projectApi';
import { ProjectDeleteDialog } from './ProjectDeleteDialog';
import { projectMessage } from './ProjectControls';
import { useProjectFileLauncher } from '../navigation/projectFileLauncher';
import { NativeAgentBadge } from '@keeco/components/advanced/NativeAgentBadge';
import { useWorkspaceMainTabs } from '@keeco/shared/pluginUI/workspaceMainTabs';

/** Project rows expose the same commands through context and keyboard menus. */
export function ProjectActionsMenu({
  project,
  relatedProjects = [],
  pinned,
  onPin,
  onMoveUp,
  onMoveDown,
  beforeNavigate,
  onOpen,
  children
}: {
  project: ProjectView;
  relatedProjects?: ProjectView[];
  pinned: boolean;
  onPin: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  beforeNavigate: () => boolean;
  onOpen: () => void;
  children: (trigger: ReactNode) => ReactElement;
}) {
  useInterfaceLanguage();
  const navigate = useNavigate();
  const panel = useWorkspaceMainTabs();

  const openProjectFiles = useProjectFileLauncher();
  const [modal, modalHolder] = Modal.useModal();
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [name, setName] = useState(project.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const working = useRef(false);
  async function save(changes: Partial<Pick<ProjectView, 'name' | 'lifecycle'>>) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      const latest = await getProject(project.id);
      await updateProject(latest.project, changes);
      setRenaming(false);
      announceProjectsChanged();
    } catch (cause) {
      setError(projectMessage(cause));
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  return (
    <>
      {modalHolder}
      <Dropdown
        trigger={['contextMenu']}
        open={open}
        onOpenChange={setOpen}
        menu={{
          items: [
            ...(relatedProjects.length > 1
              ? [
                  {
                    key: 'folder-projects',
                    label: interfaceCopy('同目录的项目'),
                    icon: <Folders size={14} aria-hidden />,
                    children: relatedProjects.map((member) => ({
                      key: `project:${member.id}`,
                      label: member.name,
                      icon: member.externalAgent ? (
                        <NativeAgentBadge iconOnly source={member.externalAgent} />
                      ) : (
                        <Folder size={14} aria-hidden />
                      )
                    }))
                  },
                  { type: 'divider' as const },
                  {
                    key: 'current-project',
                    label: interfaceCopy('当前操作项目：{{v0}}', { v0: project.name }),
                    icon: <Folder size={14} aria-hidden />,
                    disabled: true
                  }
                ]
              : []),
            {
              key: 'compose',
              label: interfaceCopy('新建会话'),
              icon: <Plus size={14} aria-hidden />,
              disabled: project.lifecycle !== 'active'
            },
            {
              key: 'files',
              label: interfaceCopy('浏览文件'),
              icon: <FolderOpen size={14} aria-hidden />
            },
            {
              key: 'sessions',
              label:
                relatedProjects.length > 1
                  ? interfaceCopy('查看此项目会话')
                  : interfaceCopy('查看全部会话'),
              icon: <MessagesSquare size={14} aria-hidden />
            },
            {
              key: 'memory',
              label: interfaceCopy('查看项目记忆'),
              icon: <Brain size={14} aria-hidden />
            },
            { type: 'divider' },
            {
              key: 'pin',
              label: pinned ? interfaceCopy('取消置顶') : interfaceCopy('置顶项目'),
              icon: pinned ? <PinOff size={14} aria-hidden /> : <Pin size={14} aria-hidden />
            },
            {
              key: 'rename',
              label: interfaceCopy('重命名项目'),
              icon: <Pencil size={14} aria-hidden />
            },
            {
              key: 'settings',
              label: interfaceCopy('项目设置'),
              icon: <Settings size={14} aria-hidden />
            },
            {
              key: 'reorder',
              label: interfaceCopy('调整项目顺序'),
              icon: <ArrowDownUp size={14} aria-hidden />,
              children: [
                {
                  key: 'up',
                  label: interfaceCopy('上移项目'),
                  icon: <ArrowUp size={14} aria-hidden />,
                  disabled: !onMoveUp
                },
                {
                  key: 'down',
                  label: interfaceCopy('下移项目'),
                  icon: <ArrowDown size={14} aria-hidden />,
                  disabled: !onMoveDown
                }
              ]
            },
            { type: 'divider' },
            {
              key: 'archive',
              label:
                project.lifecycle === 'active'
                  ? interfaceCopy('归档项目')
                  : interfaceCopy('恢复项目'),
              icon:
                project.lifecycle === 'active' ? (
                  <Archive size={14} aria-hidden />
                ) : (
                  <ArchiveRestore size={14} aria-hidden />
                ),
              danger: project.lifecycle === 'active',
              disabled: busy
            },
            {
              key: 'delete',
              label: interfaceCopy('删除项目'),
              icon: <Trash2 size={14} aria-hidden />,
              danger: true,
              disabled: busy
            }
          ],
          onClick: ({ key }) => {
            setOpen(false);
            setError('');
            if (key.startsWith('project:') && beforeNavigate()) {
              const memberId = key.slice('project:'.length);
              // The unified workspace opens the project details main tab in
              // place instead of swapping to the projects window.
              if (panel) panel.openProject(memberId);
              else navigate(projectManagementHref(memberId));
              onOpen();
              return;
            }
            if (key === 'files' && openProjectFiles) {
              openProjectFiles(project.id, project.name);
              onOpen();
              return;
            }
            if (['compose', 'sessions', 'files', 'memory'].includes(key) && beforeNavigate()) {
              if (key === 'compose') navigate(projectHref(project.id) + '&compose=1');
              else if (panel) panel.openProject(project.id, key);
              else navigate(projectManagementHref(project.id) + '&tab=' + key);
              onOpen();
            }
            if (key === 'pin') onPin();
            if (key === 'up') onMoveUp?.();
            if (key === 'down') onMoveDown?.();
            if (key === 'rename') {
              setName(project.name);
              setRenaming(true);
            }
            if (key === 'settings' && beforeNavigate()) {
              if (panel) panel.openProject(project.id, 'settings');
              else navigate(projectManagementHref(project.id) + '&tab=settings');
              onOpen();
            }
            if (key === 'archive') {
              if (project.lifecycle === 'archived') void save({ lifecycle: 'active' });
              else
                modal.confirm({
                  title: interfaceCopy('归档“{{v0}}”？', { v0: project.name }),
                  content: interfaceCopy(
                    '归档后暂停在项目中继续工作，历史会话与资料保留，可随时恢复。'
                  ),
                  okText: interfaceCopy('归档项目'),
                  cancelText: interfaceCopy('取消'),
                  okButtonProps: { danger: true },
                  onOk: () => save({ lifecycle: 'archived' })
                });
            }
            if (key === 'delete') setDeleting(true);
          }
        }}
      >
        <div
          onKeyDown={(event) => {
            if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
              event.preventDefault();
              event.stopPropagation();
              setOpen(true);
            }
          }}
        >
          {children(
            <SidebarIconButton
              htmlType="button"
              className="sess-icon-button sess-project-menu-trigger"
              aria-label={interfaceCopy('{{v0}} 的更多操作', { v0: project.name })}
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
            >
              <MoreHorizontal size={15} />
            </SidebarIconButton>
          )}
        </div>
      </Dropdown>
      {error && !renaming ? (
        <StatusNotice as="p" tone="error" role="alert" className="sess-project-empty">
          {error}
        </StatusNotice>
      ) : null}
      <Modal
        open={renaming}
        title={interfaceCopy('重命名项目')}
        okText={interfaceCopy('保存')}
        cancelText={interfaceCopy('取消')}
        onCancel={() => {
          if (!working.current) setRenaming(false);
        }}
        onOk={() => {
          if (name.trim()) void save({ name: name.trim() });
        }}
        confirmLoading={busy}
        okButtonProps={{ disabled: !name.trim() }}
      >
        <div className="sess-project-form">
          <label>
            {interfaceCopy('项目名称')}
            <TextInput
              autoFocus
              maxLength={120}
              value={name}
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing && name.trim()) {
                  event.preventDefault();
                  void save({ name: name.trim() });
                }
              }}
            />
          </label>
          {error ? (
            <StatusNotice as="p" tone="error" role="alert">
              {error}
            </StatusNotice>
          ) : null}
        </div>
      </Modal>
      {deleting ? (
        <ProjectDeleteDialog
          project={project}
          onClose={() => setDeleting(false)}
          onDeleted={() => {
            setDeleting(false);
            navigate('/projects');
          }}
        />
      ) : null}
    </>
  );
}

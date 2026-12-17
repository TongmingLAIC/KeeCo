import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { sessionTitle } from './sessionTitle';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { SidebarIconButton, SidebarRow } from '@keeco/components/advanced/SidebarNavigation';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { TextInput } from '@keeco/components/basic/TextFields';
import type { ProjectView } from '@keeco/contracts';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { Dropdown, Modal } from '@keeco/components/basic';
import {
  ChevronRight,
  FolderInput,
  FolderMinus,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Trash2
} from 'lucide-react';
import { ProjectMark } from './ProjectAppearance';
import { useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { CreateProjectDialog, projectMessage, useProjectsCatalog } from './ProjectControls';
import { deleteSession, getSessionDetail, renameSession } from './sessionApi';
import {
  announceSessionMetadataChanged,
  moveSessionToProject,
  SESSION_DRAG_TYPE,
  useSessionPins
} from './sessionOrganization';
import { useSidebarDragSource } from './sidebarDrag';

/** One menu for project children, recent history and search results. */
export function SessionProjectMenu({
  session,
  children,
  actionIcon,
  alwaysShowActions = false
}: {
  session: {
    id: string;
    title: string;
    scheduledTask?: boolean;
    projectId?: string | null;
  };
  children: ReactNode;
  actionIcon?: ReactNode;
  alwaysShowActions?: boolean;
}) {
  useInterfaceLanguage();
  const [menuOpen, setMenuOpen] = useState<'context' | 'button' | false>(false);
  const [action, setAction] = useState<'choose' | 'remove' | 'rename' | 'delete'>();
  const [error, setError] = useState('');
  const pins = useSessionPins();
  const pinned = pins.ids.includes(session.id);
  const drag = useSidebarDragSource({ kind: 'session', id: session.id, identity: pins.identity });
  const actionHeader = {
    title: interfaceCopy('会话操作'),
    context: sessionTitle(session),
    onClose: () => setMenuOpen(false)
  };
  const menu = {
    items: [
      {
        key: 'pin',
        label: pinned ? interfaceCopy('取消置顶') : interfaceCopy('置顶会话'),
        icon: pinned ? <PinOff size={17} aria-hidden /> : <Pin size={17} aria-hidden />
      },
      { type: 'divider' as const },
      { key: 'rename', label: interfaceCopy('重命名会话'), icon: <Pencil size={17} aria-hidden /> },
      { type: 'divider' as const },
      {
        key: 'choose',
        label: session.projectId ? interfaceCopy('移动到其他项目') : interfaceCopy('添加到项目'),
        icon: <FolderInput size={17} aria-hidden />
      },
      ...(session.projectId
        ? [
            { type: 'divider' as const },
            {
              key: 'remove',
              label: interfaceCopy('移出项目'),
              icon: <FolderMinus size={17} aria-hidden />
            }
          ]
        : []),
      { type: 'divider' as const },
      {
        key: 'delete',
        label: interfaceCopy('删除会话'),
        icon: <Trash2 size={17} aria-hidden />,
        danger: true
      }
    ],
    onClick: ({ key }: { key: string }) => {
      setMenuOpen(false);
      setError('');
      if (key === 'pin') {
        try {
          pins.toggle(session.id);
        } catch (cause) {
          setError(projectMessage(cause));
        }
      } else
        setAction(
          key === 'rename'
            ? 'rename'
            : key === 'remove'
              ? 'remove'
              : key === 'delete'
                ? 'delete'
                : 'choose'
        );
    }
  };
  return (
    <>
      <Dropdown
        trigger={['contextMenu']}
        open={menuOpen === 'context'}
        onOpenChange={(open) => setMenuOpen(open ? 'context' : false)}
        menu={menu}
        actionHeader={actionHeader}
      >
        <SidebarRow
          className="sess-history-row"
          draggable={!!pins.identity}
          onPointerDown={drag.onPointerDown}
          onDragStart={(event) => {
            if (drag.isPointerDragging()) {
              event.preventDefault();
              return;
            }
            setMenuOpen(false);
            event.dataTransfer.clearData();
            event.dataTransfer.setData('text/plain', session.id);
            event.dataTransfer.setData(
              SESSION_DRAG_TYPE,
              JSON.stringify({ id: session.id, identity: pins.identity })
            );
            event.dataTransfer.effectAllowed = 'move';
          }}
          onKeyDown={(event) => {
            if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
              event.preventDefault();
              setMenuOpen('button');
            }
          }}
        >
          {children}
          <Dropdown
            autoFocus
            trigger={['click']}
            placement="bottomRight"
            open={menuOpen === 'button'}
            onOpenChange={(open) => setMenuOpen(open ? 'button' : false)}
            menu={menu}
            actionHeader={actionHeader}
          >
            <SidebarIconButton
              reveal={!alwaysShowActions}
              htmlType="button"
              className="sess-icon-button sess-history-more"
              aria-label={interfaceCopy('{{v0}} 的更多操作', {
                v0: sessionTitle(session)
              })}
              aria-haspopup="menu"
              aria-expanded={!!menuOpen}
            >
              {actionIcon ?? <MoreHorizontal size={15} />}
            </SidebarIconButton>
          </Dropdown>
        </SidebarRow>
      </Dropdown>
      {error ? (
        <StatusNotice as="p" tone="error" role="alert" className="sess-muted sess-project-empty">
          {error}
        </StatusNotice>
      ) : null}
      {action === 'rename' ? (
        <RenameSessionDialog session={session} onClose={() => setAction(undefined)} />
      ) : action === 'delete' ? (
        <DeleteSessionDialog session={session} onClose={() => setAction(undefined)} />
      ) : action ? (
        <SessionProjectDialog
          session={session}
          remove={action === 'remove'}
          onClose={() => setAction(undefined)}
        />
      ) : null}
    </>
  );
}

export function SessionProjectDialog({
  session,
  remove,
  onClose,
  onChanged
}: {
  session: {
    id: string;
    title: string;
    scheduledTask?: boolean;
    projectId?: string | null;
  };
  remove: boolean;
  onClose: () => void;
  onChanged?: () => void;
}) {
  useInterfaceLanguage();
  const catalog = useProjectsCatalog();
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const [pending, setPending] = useState<ProjectView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const working = useRef(false);
  async function assign(project: ProjectView | null) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      await moveSessionToProject(session.id, project?.id ?? null, session.projectId ?? null);
      window.dispatchEvent(
        new CustomEvent('keeco-session-project-moved', {
          detail: {
            text: project
              ? interfaceCopy('会话已移至「{{v0}}」', { v0: project.name })
              : session.scheduledTask
                ? interfaceCopy('会话已移至“定时任务运行记录”。')
                : interfaceCopy('会话已移出项目，可在“未归入项目”中找到。')
          }
        })
      );
      onChanged?.();
      onClose();
    } catch (cause) {
      setError(projectMessage(cause));
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  const currentProject = catalog.projects.find((project) => project.id === session.projectId);
  const candidates = catalog.projects.filter(
    (project) =>
      project.lifecycle === 'active' &&
      project.id !== session.projectId &&
      project.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())
  );
  return (
    <>
      <Modal
        open={!creating}
        overlaySize={remove ? 'compact' : 'prompt'}
        confirmationTone={remove ? 'warning' : undefined}
        title={
          remove
            ? interfaceCopy('移出项目？')
            : pending || session.projectId
              ? interfaceCopy('移动会话')
              : interfaceCopy('添加到项目')
        }
        onCancel={() => {
          if (!working.current) onClose();
        }}
        footer={remove || pending ? undefined : null}
        onOk={() => void assign(remove ? null : (pending ?? null))}
        okText={interfaceCopy(remove ? '移出项目' : '移动')}
        cancelText={interfaceCopy('取消')}
        confirmLoading={busy}
        closable={!busy}
        keyboard={!busy}
        cancelButtonProps={{ disabled: busy }}
      >
        {!remove && <p className="sess-muted">{sessionTitle(session)}</p>}
        {remove ? (
          <>
            <p className="sess-confirm-impact">
              {session.scheduledTask
                ? interfaceCopy('会话将移至“定时任务运行记录”，并保留消息、草稿和附件。')
                : interfaceCopy('会话会保留在“未归入项目”中，消息、草稿和附件保持不变。')}
            </p>
            <dl className="sess-confirm-summary">
              <dt>{interfaceCopy('会话')}</dt>
              <dd>{sessionTitle(session)}</dd>
              {currentProject && (
                <>
                  <dt>{interfaceCopy('当前项目')}</dt>
                  <dd>{currentProject.name}</dd>
                </>
              )}
            </dl>
          </>
        ) : pending ? (
          <div className="sess-project-destination">
            <p className="sess-project-target">
              {interfaceCopy('目标项目')}
              <strong>{pending.name}</strong>
            </p>
            <p>{interfaceCopy('消息、草稿和附件会保留。后续输入将使用目标项目的上下文。')}</p>
          </div>
        ) : (
          <div className="sess-project-destination">
            {session.projectId ? (
              <p className="sess-project-target">
                <span>{interfaceCopy('当前项目：')}</span>
                <strong>{currentProject?.name ?? interfaceCopy('读取中…')}</strong>
              </p>
            ) : null}
            <label className="sess-project-target">
              <span>{interfaceCopy('搜索项目')}</span>
              <UnifiedSearchInput
                showLeadingIcon={false}
                autoFocus
                aria-label={interfaceCopy('搜索目标项目')}
                placeholder={interfaceCopy('搜索目标项目')}
                value={search}
                disabled={busy}
                onChange={(value) => setSearch(value)}
              />
            </label>
            {catalog.loading ? (
              <StatusNotice as="p" tone="info" role="status">
                {interfaceCopy('读取项目…')}
              </StatusNotice>
            ) : null}
            {catalog.error ? (
              <StatusNotice as="p" tone="error" role="alert">
                {catalog.error}
                <ControlButton className="sess-text-button" onClick={catalog.retry}>
                  {interfaceCopy('重试')}
                </ControlButton>
              </StatusNotice>
            ) : null}
            {!catalog.loading && !catalog.error && !catalog.available ? (
              <StatusNotice as="p" tone="warning" role="status">
                {catalog.unavailableReason === 'identity_unavailable'
                  ? interfaceCopy('暂时无法验证项目权限，请检查登录状态。')
                  : interfaceCopy('项目暂不可用，请稍后重试。')}
                <ControlButton className="sess-text-button" onClick={catalog.retry}>
                  {interfaceCopy('重新读取')}
                </ControlButton>
              </StatusNotice>
            ) : null}
            <div className="sess-project-picker-list keeco-action-list keeco-action-list-divided">
              {candidates.map((project) => (
                <ControlButton
                  htmlType="button"
                  type="text"
                  className="sess-project-option"
                  key={project.id}
                  disabled={busy || catalog.loading || !catalog.available}
                  onClick={() => {
                    setError('');
                    setPending(project);
                  }}
                >
                  <ProjectMark appearance={project.appearance} />
                  <span>{project.name}</span>
                  <ChevronRight size={16} aria-hidden />
                </ControlButton>
              ))}
            </div>
            {!catalog.loading && catalog.available && !candidates.length ? (
              <StatusNotice as="p" tone="neutral" className="sess-muted">
                {search
                  ? interfaceCopy('没有匹配的项目')
                  : interfaceCopy('暂无其他可用项目，可以直接新建。')}
              </StatusNotice>
            ) : null}
            <ControlButton
              htmlType="button"
              type="text"
              className="sess-text-button"
              disabled={busy || catalog.loading || !catalog.available}
              onClick={() => setCreating(true)}
            >
              <Plus size={15} />
              {session.projectId
                ? interfaceCopy('新建项目并移动')
                : interfaceCopy('新建项目并添加')}
            </ControlButton>
            <p className="sess-muted">
              {interfaceCopy('移动后消息、草稿和附件保持不变，后续输入将使用目标项目的上下文。')}
            </p>
          </div>
        )}
        {busy ? (
          <StatusNotice as="p" tone="loading" role="status">
            {interfaceCopy('正在更新项目归属…')}
          </StatusNotice>
        ) : null}
        {error ? (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        ) : null}
      </Modal>
      <CreateProjectDialog
        open={creating}
        initialName={search}
        onClose={() => setCreating(false)}
        onCreated={(project) => {
          setCreating(false);
          setPending(project);
        }}
      />
    </>
  );
}

function DeleteSessionDialog({
  session,
  onClose
}: {
  session: {
    id: string;
    title: string;
    scheduledTask?: boolean;
    projectId?: string | null;
  };
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const working = useRef(false);
  const pins = useSessionPins();
  const navigate = useNavigate();
  const location = useLocation();
  async function confirmDelete() {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      const detail = await getSessionDetail(session.id);
      await deleteSession(session.id, detail.session.revision);
      // Tombstoned sessions stay pinned in localStorage otherwise and render
      // as an unavailable row until the user unpins them manually.
      if (pins.ids.includes(session.id)) pins.toggle(session.id);
      announceSessionMetadataChanged(session.id);
      // With the open conversation deleted its reads 404 and the pane would
      // sit on a revoked-access error; fall back to the unselected start view.
      if (location.pathname === `/session/${encodeURIComponent(session.id)}`)
        navigate('/session', { replace: true });
      onClose();
    } catch (cause) {
      setError(projectMessage(cause));
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  return (
    <Modal
      overlaySize="compact"
      confirmationTone="danger"
      open
      title={interfaceCopy('删除会话？')}
      onCancel={() => {
        if (!busy) onClose();
      }}
      onOk={() => void confirmDelete()}
      okText={interfaceCopy('删除')}
      cancelText={interfaceCopy('取消')}
      confirmLoading={busy}
      okButtonProps={{ danger: true }}
    >
      <p className="sess-confirm-impact">
        {session.scheduledTask
          ? interfaceCopy('删除后该运行记录将从列表中消失，历史消息将无法再访问。此操作不可撤销。')
          : interfaceCopy(
              '删除后会话将从列表中消失，历史消息、草稿和附件将无法再访问。此操作不可撤销。'
            )}
      </p>
      <dl className="sess-confirm-summary">
        <dt>{interfaceCopy('会话')}</dt>
        <dd>{sessionTitle(session)}</dd>
      </dl>
      {error ? (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
    </Modal>
  );
}

function RenameSessionDialog({
  session,
  onClose
}: {
  session: { id: string; title: string };
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [title, setTitle] = useState(session.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const working = useRef(false);
  async function save() {
    if (!title.trim() || working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      const detail = await getSessionDetail(session.id);
      await renameSession(session.id, {
        title: title.trim(),
        expectedRevision: detail.session.revision
      });
      announceSessionMetadataChanged(session.id);
      onClose();
    } catch (cause) {
      setError(projectMessage(cause));
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  return (
    <Modal
      overlaySize="prompt"
      open
      title={interfaceCopy('重命名会话')}
      onCancel={() => {
        if (!busy) onClose();
      }}
      onOk={() => void save()}
      okText={interfaceCopy('保存')}
      cancelText={interfaceCopy('取消')}
      confirmLoading={busy}
      okButtonProps={{ disabled: !title.trim() }}
    >
      <div className="sess-project-form sess-rename-form">
        <p className="sess-muted">{interfaceCopy('修改名称不会改变会话内容。')}</p>
        <label>
          {interfaceCopy('会话名称')}
          <TextInput
            autoFocus
            value={title}
            maxLength={200}
            disabled={busy}
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void save();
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
  );
}

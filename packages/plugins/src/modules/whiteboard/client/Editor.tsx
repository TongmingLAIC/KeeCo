import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  FilePicker,
  ColorInput,
  ColorSwatch,
  ColorSwatchRow,
  RangeInput
} from '@keeco/components/basic/SpecialFields';
import { ListItemButton } from '@keeco/components/basic/ListItemButton';
import { TextInput, MultilineInput } from '@keeco/components/basic/TextFields';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { useWhiteboardLibrary, type WhiteboardLibraryPosition } from './library';
import { Alert, Button, ContentState, Dropdown, Modal } from '@keeco/components/basic';
import { drawingHistory } from './history';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { formatDateTime } from '@keeco/shared/dateTime';
import {
  Undo2,
  Redo2,
  Shapes,
  MoreHorizontal,
  Check,
  LoaderCircle,
  CircleAlert,
  Copy,
  Trash2,
  LockKeyhole,
  Group,
  AlignStartVertical,
  X,
  ArrowUpRight,
  Circle,
  Diamond,
  Eraser,
  Frame,
  Presentation,
  Hand,
  ImagePlus,
  MousePointer2,
  Pencil,
  Square,
  StickyNote,
  Type
} from 'lucide-react';
import { WhiteboardCanvas, type DrawingTool } from './Canvas';
import {
  backupSchema,
  stickyFills,
  boardSvg,
  bounds,
  objectBody,
  type BoardBatch,
  type BoardCommand,
  type BoardObject,
  type Whiteboard
} from '../model';
import { download, exportBoard, exportNote, printPdf, renderPng } from './export';
import './Whiteboard.css';

export interface WhiteboardEditorProps {
  presentation?: 'dialog' | 'workspace';
  openCreate?: boolean;
  boardId?: string;
  sessionId?: string;
  tabKey: string;
  onOpen: (id: string, title: string) => void;
  onAsk: (text: string, files?: File[], attachmentIds?: string[]) => void;
  onDirtyChange?: (dirty: boolean) => void;
  libraryPosition?: RefObject<WhiteboardLibraryPosition>;
  registerGuard: (
    key: string,
    guard?: () => boolean | Promise<boolean>,
    canReplace?: () => boolean
  ) => void;
}
const tools: { key: DrawingTool; label: string; icon: typeof Pencil }[] = [
  { key: 'select', label: '选择', icon: MousePointer2 },
  { key: 'hand', label: '移动画布', icon: Hand },
  { key: 'stroke', label: '画笔', icon: Pencil },
  { key: 'erase', label: '橡皮', icon: Eraser },
  { key: 'text', label: '文字', icon: Type },
  { key: 'sticky', label: '便签', icon: StickyNote },
  { key: 'rect', label: '矩形', icon: Square },
  { key: 'ellipse', label: '圆形', icon: Circle },
  { key: 'diamond', label: '菱形', icon: Diamond },
  { key: 'arrow', label: '连接线', icon: ArrowUpRight },
  { key: 'frame', label: '分区', icon: Frame }
];
const colors = [
  '#111111',
  '#6b7280',
  '#92400e',
  '#dc2626',
  '#f97316',
  '#f59e0b',
  '#16a34a',
  '#0d9488',
  '#06b6d4',
  '#2563eb',
  '#4f46e5',
  '#9333ea',
  '#db2777'
];
const primaryTools = ['select', 'stroke', 'text', 'erase', 'hand'];
const message = (e: unknown) => (e instanceof Error ? e.message : '操作未完成，请重试。');
export default function WhiteboardEditor({
  presentation = 'workspace',
  openCreate = false,
  boardId,
  sessionId,
  tabKey,
  onOpen,
  onAsk,
  onDirtyChange,
  registerGuard,
  libraryPosition
}: WhiteboardEditorProps) {
  const [board, setBoard] = useState<Whiteboard>();
  const ownPosition = useRef<WhiteboardLibraryPosition>({ pages: 1, scrollTop: 0 });
  const position = libraryPosition ?? ownPosition;
  const library = useWhiteboardLibrary(!boardId, position);
  const libraryElement = useRef<HTMLElement>(null);
  const restoredPosition = useRef(false);
  useEffect(() => {
    if (boardId) {
      restoredPosition.current = false;
      return;
    }
    if (library.loading || !library.items.length || restoredPosition.current) return;
    const element = libraryElement.current;
    if (!element) return;
    restoredPosition.current = true;
    element.scrollTop = position.current.scrollTop;
    const target = [...element.querySelectorAll<HTMLButtonElement>('button[data-board-id]')].find(
      (button) => button.dataset.boardId === position.current.focusedId
    );
    target?.focus({ preventScroll: true });
  }, [boardId, library.loading, library.items, position]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [interacting, setInteracting] = useState(false);
  const [failed, setFailed] = useState<BoardCommand>();
  const [selected, setSelected] = useState<string[]>([]);
  const [tool, setTool] = useState<DrawingTool>('stroke');
  const [color, setColor] = useState('#111111');
  const [lineWidth, setLineWidth] = useState(4);
  const [editing, setEditing] = useState<BoardObject>();
  const [editText, setEditText] = useState('');
  const [noteId, setNoteId] = useState<string>();
  const [noteText, setNoteText] = useState('');
  const [noteDirty, setNoteDirty] = useState(false);
  const [history, setHistory] = useState(false);
  const [notesMenu, setNotesMenu] = useState(false);
  const [objectsMenu, setObjectsMenu] = useState(false);
  const [boardMenuOpen, setBoardMenuOpen] = useState(false);
  const [shapesOpen, setShapesOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [multiSelect, setMultiSelect] = useState(false);
  const [backup, setBackup] = useState<{
    name: string;
    data?: ReturnType<typeof backupSchema.parse>;
    issue?: string;
  }>();
  const [titleDraft, setTitleDraft] = useState<string | undefined>(
    openCreate && !boardId ? '' : undefined
  );
  const composing = useRef(false);
  const upload = useRef<HTMLInputElement>(null);
  const backupInput = useRef<HTMLInputElement>(null);
  const active = useRef(true),
    busy = useRef(false);
  const refreshAfterSave = useRef<(() => void) | undefined>(undefined);
  const pendingShare = useRef<
    { signature: string; input: { version: number; ids: string[]; sessionId?: string } } | undefined
  >(undefined);
  const select = useCallback((ids: string[]) => {
    pendingShare.current = undefined;
    setSelected(ids);
  }, []);
  useEffect(() => {
    pendingShare.current = undefined;
  }, [boardId, sessionId]);
  const currentId = useRef(boardId);
  currentId.current = boardId;
  const dirty = useRef(false);
  dirty.current =
    interacting ||
    sharing ||
    Boolean(failed) ||
    Boolean(editing) ||
    noteDirty ||
    titleDraft !== undefined;
  const isDirty = dirty.current || saving;
  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => onDirtyChange?.(false);
  }, [isDirty, onDirtyChange]);
  const accept = useCallback((next: Whiteboard) => {
    if (active.current && next.id === currentId.current)
      // Only a strictly newer snapshot is news: an equal version is the board
      // already on screen, and accepting it re-renders the canvas on every poll.
      setBoard((old) => (!old || old.id !== next.id || next.version > old.version ? next : old));
  }, []);
  useEffect(() => {
    active.current = true;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activeController: AbortController | undefined;
    let pendingVisibleRefresh = false;
    const isHidden = () => document.visibilityState === 'hidden';
    const isAlive = () => !cancelled && active.current;
    const schedule = () => {
      clearTimeout(timer);
      timer = undefined;
      if (isAlive() && boardId && !isHidden()) {
        timer = setTimeout(() => void load(), 1800);
      }
    };
    const load = async () => {
      clearTimeout(timer);
      timer = undefined;
      if (!isAlive() || !boardId || activeController || isHidden()) return;
      if (busy.current) {
        schedule();
        return;
      }
      pendingVisibleRefresh = false;
      const passController = new AbortController();
      activeController = passController;
      try {
        const next = await apiGet<Whiteboard>(`/api/v1/whiteboards/${boardId}`, {
          signal: passController.signal
        });
        if (isAlive() && !passController.signal.aborted && currentId.current === boardId)
          accept(next);
      } catch (e) {
        if (isAlive() && !passController.signal.aborted && currentId.current === boardId)
          setError(message(e));
      } finally {
        if (activeController === passController) activeController = undefined;
        if (isAlive()) {
          if (pendingVisibleRefresh && !busy.current && !isHidden()) {
            void load();
          } else {
            schedule();
          }
        }
      }
    };
    const onVisibilityChange = () => {
      if (isHidden()) {
        pendingVisibleRefresh = false;
        clearTimeout(timer);
        timer = undefined;
        activeController?.abort();
      } else {
        pendingVisibleRefresh = true;
        if (!activeController) void load();
      }
    };
    if (boardId) {
      refreshAfterSave.current = () => {
        if (pendingVisibleRefresh && !activeController) void load();
      };
      document.addEventListener('visibilitychange', onVisibilityChange);
      void load();
    }
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (dirty.current || busy.current) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', beforeUnload);
    registerGuard(
      tabKey,
      () => {
        if (!dirty.current && !busy.current) return true;
        setError('尚有未保存内容，请保存、重试或明确放弃后再关闭白板。');
        return false;
      },
      () => !dirty.current && !busy.current
    );
    return () => {
      cancelled = true;
      active.current = false;
      refreshAfterSave.current = undefined;
      clearTimeout(timer);
      activeController?.abort();
      activeController = undefined;
      if (boardId) document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('beforeunload', beforeUnload);
      registerGuard(tabKey);
    };
  }, [boardId, accept, registerGuard, tabKey]);
  const command = async (cmd: BoardCommand) => {
    if (!boardId || busy.current) throw new Error('请等待当前保存完成。');
    busy.current = true;
    setSaving(true);
    setError('');
    try {
      const next = await apiCommand<Whiteboard>(`/api/v1/whiteboards/${boardId}`, cmd);
      accept(next);
      pendingShare.current = undefined;
      setFailed(undefined);
      return next;
    } catch (e) {
      if (active.current && currentId.current === boardId) {
        setFailed(cmd);
        setError(message(e));
      }
      throw e;
    } finally {
      busy.current = false;
      if (active.current) setSaving(false);
      refreshAfterSave.current?.();
    }
  };
  const commit = (batch: Omit<BoardBatch, 'key'>) =>
    command({
      action: 'apply',
      batch: { ...batch, key: createClientIdempotencyKey('whiteboard') }
    }).then((next) => {
      if (batch.creates.some((c) => c.body.kind === 'text')) {
        const created = next.objects.find(
          (o) => o.kind === 'text' && !board?.objects.some((old) => old.id === o.id)
        );
        if (created) {
          setEditing(created);
          setEditText(created.text);
          select([created.id]);
        }
      }
      return next;
    });
  const saveLibraryBoard = async (url: string, body: object) => {
    if (busy.current || !active.current || currentId.current) return;
    busy.current = true;
    setSaving(true);
    let next: Whiteboard;
    try {
      next = await apiCommand<Whiteboard>(url, body);
    } finally {
      busy.current = false;
      if (active.current) setSaving(false);
      refreshAfterSave.current?.();
    }
    if (active.current && !currentId.current) {
      setTitleDraft(undefined);
      setBackup(undefined);
      // The navigation guard runs synchronously, before the title state clears.
      dirty.current = false;
      onOpen(next.id, next.title);
    }
  };
  function saveTitle() {
    const title = titleDraft?.trim();
    if (saving || !title) return;
    setError('');
    if (!boardId) {
      if (backup && !backup.data) return;
      act(() =>
        backup?.data
          ? saveLibraryBoard('/api/v1/whiteboards/import', { ...backup.data, title })
          : saveLibraryBoard('/api/v1/whiteboards', { title })
      );
    } else if (board) {
      const { version } = board;
      act(async () => {
        const next = await command({ action: 'rename', title, version });
        setTitleDraft(undefined);
        onOpen(next.id, next.title);
      });
    }
  }
  const create = () => {
    setError('');
    setTitleDraft('');
  };
  const reviewBackup = async (file?: File) => {
    if (!file || busy.current) return;
    setError('');
    busy.current = true;
    setSaving(true);
    const name = file.name;
    try {
      if (file.size > 12_000_000) {
        setBackup({ name, issue: '备份文件超过容量限制。' });
        return;
      }
      const result = backupSchema.safeParse(JSON.parse(await file.text()));
      if (!active.current || currentId.current) return;
      if (result.success) {
        setBackup({ name, data: result.data });
        setTitleDraft(result.data.title);
      } else {
        setBackup({ name, issue: '请重新选择从白板导出的完整备份。' });
      }
    } catch {
      if (active.current && !currentId.current)
        setBackup({ name, issue: '无法读取此文件，请选择有效的白板 JSON 备份。' });
    } finally {
      busy.current = false;
      if (active.current) setSaving(false);
    }
  };
  const chosen = board?.objects.filter((o) => selected.includes(o.id)) ?? [];
  const content = chosen.length ? chosen : (board?.objects ?? []);
  const edit = (id: string) => {
    const o = board?.objects.find((o) => o.id === id);
    if (!o || o.locked || saving || failed) return;
    setEditing(o);
    setEditText(o.text);
  };
  const saveText = async () => {
    if (!editing || composing.current) return;
    const { id, version, ...body } = editing;
    await commit({
      creates: [],
      reads: [],
      deletes: [],
      updates: [
        {
          id,
          version,
          body: {
            ...body,
            text: editText,
            height: Math.max(body.height, editText.split('\n').length * body.fontSize * 1.4 + 24)
          }
        }
      ]
    });
    setEditing(undefined);
  };
  const ask = async (note = false) => {
    if (!board || sharing) return;
    const signature = JSON.stringify([board.id, sessionId, selected]);
    if (pendingShare.current?.signature !== signature)
      pendingShare.current = {
        signature,
        input: {
          version: board.version,
          ids: content.map((object) => object.id),
          ...(sessionId ? { sessionId } : {})
        }
      };
    const attempt = pendingShare.current;
    setError('');
    setSharing(true);
    try {
      const published = await apiCommand<{ attachmentId: string; boardVersion: number }>(
        `/api/v1/whiteboards/${board.id}/share`,
        attempt.input
      );
      if (!active.current || currentId.current !== board.id) return;
      if (pendingShare.current === attempt) pendingShare.current = undefined;
      onAsk(
        !sessionId
          ? ''
          : note
            ? `请将我刚刚分享的白板「${board.title}」内容整理成独立图文笔记，保留重要文字和图示。手写或图片中看不清的地方请标明，不要猜测。`
            : `请和我一起编辑白板「${board.title}」。我已分享${chosen.length ? '选中内容' : '当前白板内容'}，请读取最新内容，在保留原有内容的基础上：`,
        undefined,
        [published.attachmentId]
      );
    } finally {
      if (active.current && currentId.current === board.id) setSharing(false);
    }
  };
  const currentExport = async () => {
    if (!board || !active.current || currentId.current !== board.id)
      throw new Error('白板已切换。');
    const result = await apiCommand<Whiteboard>(`/api/v1/whiteboards/${board.id}/export`, {
      version: board.version,
      ids: content.map((object) => object.id)
    });
    if (!active.current || currentId.current !== board.id) throw new Error('白板已切换。');
    return result;
  };
  const exportCurrent = async (format: 'png' | 'svg' | 'json' | 'pdf') => {
    const original = await currentExport();
    const objects = original.objects.filter((object) =>
      content.some((selected) => selected.id === object.id)
    );
    if (format === 'png') {
      const bytes = await renderPng(objects);
      await currentExport();
      download(`${original.title}.png`, bytes);
    } else if (format === 'pdf')
      await printPdf(original.title, boardSvg(objects), '', currentExport);
    else exportBoard(original, objects, format);
  };
  const exportCurrentNote = async (print = false) => {
    const original = await currentExport();
    const current = original.notes.find((entry) => entry.id === noteId);
    if (!current || current.version !== note?.version) throw new Error('笔记已更新，请重新读取。');
    if (print) await printPdf(current.title, current.svg, current.markdown, currentExport);
    else exportNote(current);
  };
  const note = board?.notes.find((n) => n.id === noteId);
  const openNote = (id: string) => {
    const n = board?.notes.find((n) => n.id === id);
    if (n && !noteDirty) {
      setNoteId(id);
      setNoteText(n.markdown);
    }
  };
  const makeNote = async () => {
    if (!board || !content.length) return;
    const next = await command({
      action: 'note',
      key: createClientIdempotencyKey('whiteboard-note'),
      version: board.version,
      ids: content.map((o) => o.id),
      title: `${board.title} · 图文笔记`
    });
    const n = next.notes.at(-1)!;
    setNoteId(n.id);
    setNoteText(n.markdown);
  };
  const importImage = async (file?: File) => {
    if (!file || !board) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 1_000_000)
      throw new Error('请使用不超过 1MB 的 PNG、JPEG 或 WebP 图片。');
    const image = await new Promise<string>((resolve, reject) => {
      const r = new FileReader();
      r.onerror = reject;
      r.onload = () => resolve(String(r.result));
      r.readAsDataURL(file);
    });
    const bitmap = await createImageBitmap(file);
    try {
      if (bitmap.width * bitmap.height > 20_000_000) throw new Error('图片尺寸过大，请先缩小。');
      const ratio = Math.min(1, 600 / bitmap.width, 500 / bitmap.height),
        b = bounds(board.objects);
      await commit({
        creates: [
          {
            ref: 'image',
            body: objectBody.parse({
              kind: 'image',
              x: b.x + b.width + 24,
              y: b.y + 24,
              width: bitmap.width * ratio,
              height: bitmap.height * ratio,
              image
            })
          }
        ],
        reads: [],
        updates: [],
        deletes: []
      });
    } finally {
      bitmap.close();
    }
  };
  const remove = () =>
    commit({
      creates: [],
      updates: [],
      reads: [],
      deletes: chosen.filter((o) => !o.locked).map((o) => ({ id: o.id, version: o.version }))
    });
  const alter = (fn: (o: BoardObject) => BoardObject) =>
    commit({
      creates: [],
      deletes: [],
      reads: [],
      updates: chosen.map(fn).map(({ id, version, ...body }) => ({ id, version, body }))
    });
  const duplicate = () => {
    const map = new Map(chosen.map((o, i) => [o.id, `copy${i}`]));
    return commit({
      reads: [],
      updates: [],
      deletes: [],
      creates: chosen.map(({ id, version: _version, ...o }) => ({
        ref: map.get(id)!,
        body: {
          ...o,
          x: o.x + 24,
          y: o.y + 24,
          ...(o.from ? { from: map.get(o.from) ?? o.from } : {}),
          ...(o.to ? { to: map.get(o.to) ?? o.to } : {})
        }
      }))
    });
  };
  const group = async () => {
    const b = bounds(chosen);
    await commit({
      reads: [],
      deletes: [],
      creates: [
        {
          ref: 'group',
          body: objectBody.parse({ kind: 'frame', ...b, text: '分组', stroke: color })
        }
      ],
      updates: chosen.map(({ id, version, ...body }) => ({
        id,
        version,
        body: { ...body, group: 'group' }
      }))
    });
  };
  const act = (fn: () => Promise<unknown>) => {
    const started = currentId.current;
    void fn().catch((e) => {
      if (active.current && currentId.current === started) setError(message(e));
    });
  };
  const titleDialog = titleDraft !== undefined && (
    <Modal
      open
      overlaySize={backup ? 'compact' : 'prompt'}
      className={backup ? 'wb-review-backup' : undefined}
      title={backup ? '导入白板备份' : boardId ? '重命名白板' : '新建白板'}
      okText={backup ? '导入' : boardId ? '保存' : '创建'}
      cancelText="取消"
      confirmLoading={saving}
      okButtonProps={{ disabled: !titleDraft.trim() }}
      onCancel={() => {
        if (saving) return;
        setTitleDraft(undefined);
        setBackup(undefined);
        setError('');
      }}
      onOk={saveTitle}
    >
      {backup && (
        <div className="wb-rename">
          备份文件<strong>{backup.name}</strong>
        </div>
      )}
      <label className="wb-rename">
        {boardId || backup ? '白板名称' : '名称'}
        <TextInput
          autoFocus
          value={titleDraft}
          maxLength={160}
          disabled={saving}
          onChange={(e) => setTitleDraft(e.target.value)}
          onPressEnter={(e) => {
            if (!e.nativeEvent.isComposing) {
              e.preventDefault();
              saveTitle();
            }
          }}
        />
      </label>
      {error && (
        <StatusNotice as="div" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
    </Modal>
  );
  const libraryEmpty = !library.loading && !error && !library.error && !library.items.length;
  if (!boardId)
    return (
      <section
        ref={libraryElement}
        className="wb-library"
        aria-label="白板目录"
        onScroll={(event) => {
          position.current.scrollTop = event.currentTarget.scrollTop;
        }}
      >
        <header>
          <div>
            <h2>白板</h2>
          </div>
          <div>
            <Button type="text" disabled={library.loading} onClick={library.refresh}>
              刷新
            </Button>
            {!libraryEmpty && (
              <Button type="primary" disabled={saving} onClick={create}>
                新建白板
              </Button>
            )}
            <Button
              variant="outlined"
              disabled={saving}
              onClick={() => backupInput.current?.click()}
            >
              导入备份
            </Button>
            <FilePicker
              ref={backupInput}
              hidden
              accept="application/json,.json"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                void reviewBackup(file);
              }}
            />
          </div>
        </header>
        {titleDialog}
        {backup?.issue && (
          <Modal
            open
            title="无法导入备份"
            overlaySize="compact"
            confirmationTone="warning"
            onCancel={() => setBackup(undefined)}
            okText="重新选择文件"
            cancelText="取消"
            onOk={() => {
              setBackup(undefined);
              backupInput.current?.click();
            }}
          >
            <StatusNotice as="p" tone="error">
              {backup.issue}
            </StatusNotice>
            <div className="wb-rename">
              备份文件<strong>{backup.name}</strong>
            </div>
          </Modal>
        )}
        {((error && titleDraft === undefined) || library.error) && (
          <Alert
            type="error"
            title="白板暂时无法加载"
            description={error || library.error}
            action={
              <Button
                onClick={() => {
                  setError('');
                  void library.retry();
                }}
              >
                重试
              </Button>
            }
          />
        )}
        {library.loading && !library.items.length && <ContentState busy title="正在读取白板…" />}
        {libraryEmpty && (
          <ContentState
            title="暂无白板"
            description="用白板整理想法、绘制流程，或与会话一起推敲方案。"
            actions={
              <Button type="primary" disabled={saving} onClick={create} loading={saving}>
                创建白板
              </Button>
            }
          />
        )}
        <ul className="wb-library-list">
          {library.items.map((row) => (
            <li key={row.id}>
              <ListItemButton
                variant="navigation"
                data-board-id={row.id}
                onClick={() => {
                  position.current.focusedId = row.id;
                  onOpen(row.id, row.title);
                }}
              >
                <Presentation size={18} aria-hidden />
                <strong>{row.title}</strong>
                <span>{new Date(row.updatedAt).toLocaleString()}</span>
              </ListItemButton>
            </li>
          ))}
        </ul>
        {library.nextCursor && (
          <Button type="text" loading={library.loading} onClick={() => void library.more()}>
            加载更多
          </Button>
        )}
      </section>
    );
  if (!board || board.id !== boardId)
    return (
      <section className="wb-library">
        <ContentState
          busy={!error}
          tone={error ? 'error' : 'neutral'}
          title={error || '正在打开白板…'}
        />
      </section>
    );
  const historyActions = drawingHistory(board.operations);
  const blocked =
    interacting ||
    sharing ||
    Boolean(failed) ||
    Boolean(editing) ||
    titleDraft !== undefined ||
    exportOpen ||
    noteDirty;
  const revert = (operationId?: string) => {
    if (operationId)
      act(() =>
        command({
          action: 'revert',
          operationId,
          key: createClientIdempotencyKey('whiteboard-history')
        })
      );
  };
  const selectTool = (next: DrawingTool) => {
    setTool(next);
    select([]);
  };
  return (
    <section
      className={`wb-editor${presentation === 'dialog' ? ' wb-editor-dialog' : ''}`}
      aria-label="白板编辑器"
      onKeyDownCapture={(e) => {
        if ((e.target as HTMLElement).matches('input,textarea,[contenteditable]') || blocked)
          return;
        if (e.key === 'Delete' || e.key === 'Backspace') {
          e.preventDefault();
          e.stopPropagation();
          act(remove);
        }
        if ((e.ctrlKey || e.metaKey) && e.key === 'd') {
          e.preventDefault();
          e.stopPropagation();
          act(duplicate);
        }
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
          e.preventDefault();
          e.stopPropagation();
          revert(e.shiftKey ? historyActions.redo : historyActions.undo);
        }
        if (e.key === 'Escape') {
          e.stopPropagation();
          select([]);
          setTool('select');
          setHistory(false);
          setNotesMenu(false);
          setObjectsMenu(false);
        }
        if (!e.ctrlKey && !e.metaKey && !e.altKey) {
          const shortcut = (
            { v: 'select', p: 'stroke', t: 'text', e: 'erase', h: 'hand' } as Record<
              string,
              DrawingTool
            >
          )[e.key.toLowerCase()];
          if (shortcut) {
            e.preventDefault();
            e.stopPropagation();
            selectTool(shortcut);
          }
        }
      }}
      onPaste={(e) => {
        if ((e.target as HTMLElement).matches('input,textarea')) return;
        const file = e.clipboardData.files[0];
        if (file) {
          e.preventDefault();
          act(() => importImage(file));
        }
      }}
    >
      <header className="wb-header">
        <div className="wb-heading">
          <Dropdown
            open={boardMenuOpen}
            onOpenChange={setBoardMenuOpen}
            actionHeader={{
              title: '白板操作',
              context: board.title,
              onClose: () => setBoardMenuOpen(false)
            }}
            trigger={['click']}
            menu={{
              onClick: () => setBoardMenuOpen(false),
              items: [
                {
                  key: 'rename',
                  label: '重命名',
                  disabled: blocked,
                  onClick: () => setTitleDraft(board.title)
                },
                {
                  key: 'objects',
                  label: '对象',
                  onClick: () => {
                    setObjectsMenu(!objectsMenu);
                    setMultiSelect(false);
                    setHistory(false);
                    setNotesMenu(false);
                  }
                },
                {
                  key: 'history',
                  label: '历史',
                  onClick: () => {
                    setHistory(!history);
                    setObjectsMenu(false);
                    setNotesMenu(false);
                  }
                },
                { type: 'divider' },
                {
                  key: 'export',
                  label: '导出',
                  onClick: () => setExportOpen(true)
                },
                { type: 'divider' },
                {
                  key: 'note',
                  label: '整理成笔记',
                  disabled: blocked || !content.length,
                  onClick: () => act(makeNote)
                },
                {
                  key: 'notes',
                  label: '图文笔记',
                  disabled: !board.notes.length,
                  onClick: () => {
                    setNotesMenu(!notesMenu);
                    setHistory(false);
                    setObjectsMenu(false);
                  }
                }
              ]
            }}
          >
            <Button type="text" aria-label="白板菜单" title={board.title}>
              <MoreHorizontal size={20} />
            </Button>
          </Dropdown>
          <time className="wb-updated" dateTime={board.updatedAt}>
            {formatDateTime(board.updatedAt)}
          </time>
          <span
            role="status"
            className="wb-save-state"
            aria-label={saving ? '保存中…' : failed ? '未保存' : '已保存'}
            title={saving ? '保存中…' : failed ? '未保存' : '已保存'}
          >
            {saving ? (
              <LoaderCircle size={14} />
            ) : failed ? (
              <CircleAlert size={14} />
            ) : (
              <Check size={14} />
            )}
          </span>
        </div>
        {!note && (
          <div className="wb-header-actions">
            <Button
              type="text"
              aria-label="撤销"
              title="撤销 (⌘/Ctrl Z)"
              disabled={blocked || !historyActions.undo}
              onClick={() => revert(historyActions.undo)}
            >
              <Undo2 size={19} />
            </Button>
            <Button
              type="text"
              aria-label="重做"
              title="重做 (⌘/Ctrl Shift Z)"
              disabled={blocked || !historyActions.redo}
              onClick={() => revert(historyActions.redo)}
            >
              <Redo2 size={19} />
            </Button>
          </div>
        )}
      </header>
      {titleDialog}
      {exportOpen && (
        <Modal
          open
          title="导出白板"
          overlaySize="picker"
          onCancel={() => setExportOpen(false)}
          footer={
            <Button type="primary" onClick={() => setExportOpen(false)}>
              关闭
            </Button>
          }
        >
          <ul className="wb-export wb-menu-list">
            {(
              [
                ['png', '导出 PNG', '保存画布图像'],
                ['svg', '导出 SVG', '保存矢量图像'],
                ['pdf', '打印 / 保存 PDF', '保存为文档'],
                ['json', '白板备份', '保留可编辑对象']
              ] as const
            ).map(([format, label, description]) => (
              <li key={format}>
                <ListItemButton
                  variant="row"
                  onClick={() => {
                    setExportOpen(false);
                    act(() => exportCurrent(format));
                  }}
                >
                  <span className="wb-export-item">
                    <span>{label}</span>
                    <span>{description}</span>
                  </span>
                </ListItemButton>
              </li>
            ))}
          </ul>
        </Modal>
      )}
      {error && titleDraft === undefined && (
        <StatusNotice as="div" tone="error" className="wb-error" role="alert">
          {error}
          {failed && (
            <>
              <Button
                variant="outlined"
                disabled={saving}
                onClick={() =>
                  act(async () => {
                    await command(failed);
                    if (failed.action === 'apply') setEditing(undefined);
                  })
                }
              >
                重试原操作
              </Button>
              <Button
                variant="outlined"
                onClick={() => {
                  setFailed(undefined);
                  setError('');
                }}
              >
                放弃未保存操作
              </Button>
            </>
          )}
        </StatusNotice>
      )}
      {note && (
        <div className="wb-note" aria-label="图文笔记">
          <div className="wb-note-bar">
            <strong>{note.title}</strong>
            <span>来源版本 {note.sourceVersion} · 原白板保留</span>
            {note.objectIds.some(
              (id) => !board.objects.some((o) => o.id === id && o.version <= note.sourceVersion)
            ) && <span>来源已更新 · 笔记内容保留</span>}
            <Button
              variant="outlined"
              disabled={!noteDirty || saving}
              onClick={() =>
                act(async () => {
                  await command({
                    action: 'editNote',
                    noteId: note.id,
                    version: note.version,
                    markdown: noteText
                  });
                  setNoteDirty(false);
                })
              }
            >
              保存笔记
            </Button>
            <Button type="text" disabled={noteDirty} onClick={() => act(() => exportCurrentNote())}>
              导出图文包
            </Button>
            <Button
              type="text"
              disabled={noteDirty}
              onClick={() => act(() => exportCurrentNote(true))}
            >
              打印 / 保存 PDF
            </Button>
            <Button type="text" disabled={noteDirty} onClick={() => setNoteId(undefined)}>
              返回白板
            </Button>
          </div>
          <div className="wb-note-content">
            <MultilineInput
              aria-label="笔记正文"
              value={noteText}
              onChange={(e) => {
                setNoteText(e.target.value);
                setNoteDirty(true);
              }}
            />
            <img
              alt="笔记来源白板图示"
              src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(note.svg)}`}
            />
          </div>
        </div>
      )}
      {!note && (
        <div className="wb-main">
          <WhiteboardCanvas
            objects={board.objects}
            selected={selected}
            onSelect={select}
            tool={tool}
            color={color}
            lineWidth={lineWidth}
            busy={blocked && !interacting}
            commit={commit}
            onInteracting={setInteracting}
            onEdit={edit}
            onError={setError}
          />
          <div className="wb-tools" role="toolbar" aria-label="绘图工具">
            {primaryTools
              .map((key) => tools.find((t) => t.key === key)!)
              .map((t) => (
                <Button
                  key={t.key}
                  type="text"
                  aria-label={t.label}
                  title={t.label}
                  aria-pressed={tool === t.key}
                  disabled={blocked}
                  onClick={() => selectTool(t.key)}
                >
                  <t.icon size={20} />
                </Button>
              ))}
            <Dropdown
              open={shapesOpen}
              onOpenChange={setShapesOpen}
              actionHeader={{
                title: '图形与图片',
                context: board.title,
                onClose: () => setShapesOpen(false)
              }}
              trigger={['click']}
              menu={{
                onClick: () => setShapesOpen(false),
                items: [
                  ...tools
                    .filter((t) => !primaryTools.includes(t.key))
                    .map((t) => ({
                      key: t.key,
                      label: t.label,
                      icon: <t.icon size={17} />,
                      onClick: () => selectTool(t.key)
                    })),
                  {
                    key: 'image',
                    label: '插入图片',
                    icon: <ImagePlus size={17} />,
                    onClick: () => upload.current?.click()
                  }
                ],
                selectedKeys: [tool]
              }}
            >
              <Button
                type="text"
                aria-label="图形与图片"
                title="图形与图片"
                aria-pressed={!primaryTools.includes(tool)}
                disabled={blocked}
              >
                <Shapes size={20} />
              </Button>
            </Dropdown>
          </div>
          <FilePicker
            ref={upload}
            hidden

            accept="image/png,image/jpeg,image/webp"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              act(() => importImage(file));
            }}
          />
          <div className="wb-colors">
            <ColorInput
              aria-label="自定义颜色"
              value={color}
              onChange={setColor}
              disabled={blocked}
            />
            <ColorSwatchRow>
              {colors.map((value) => (
                <ColorSwatch
                  key={value}
                  color={value}
                  label={'颜色 ' + value}
                  active={color === value}
                  onPick={() => setColor(value)}
                  disabled={blocked}
                />
              ))}
            </ColorSwatchRow>
            {tool === 'stroke' && (
              <div className="wb-line-width">
                <RangeInput
                  aria-label="画笔粗细"
                  title={lineWidth + ' px'}
                  min="1"
                  max="12"
                  value={lineWidth}
                  onChange={(e) => setLineWidth(Number(e.target.value))}
                />
              </div>
            )}
          </div>
          <Button
            className="wb-done"
            type="primary"
            shape="circle"
            icon={<Check size={24} />}
            aria-label="添加到输入框"
            title={sessionId ? '添加到输入框并允许智能体编辑' : '添加图片到输入框'}
            disabled={blocked || (!sessionId && !content.length)}
            onClick={() => act(() => ask())}
          />
          {chosen.length > 0 && (
            <div className="wb-context" role="toolbar" aria-label="选中对象">
              <Button
                type="text"
                title="编辑文字"
                aria-label="编辑文字"
                disabled={blocked}
                onClick={() => edit(chosen[0]!.id)}
              >
                <Type size={17} />
              </Button>
              <Button
                type="text"
                title="复制"
                aria-label="复制"
                disabled={blocked}
                onClick={() => act(duplicate)}
              >
                <Copy size={17} />
              </Button>
              <Button
                type="text"
                title="删除"
                aria-label="删除"
                disabled={blocked}
                onClick={() => act(remove)}
              >
                <Trash2 size={17} />
              </Button>
              <Button
                type="text"
                title="锁定 / 解锁"
                aria-label="锁定 / 解锁"
                disabled={blocked}
                onClick={() => act(() => alter((o) => ({ ...o, locked: !o.locked })))}
              >
                <LockKeyhole size={17} />
              </Button>
              {chosen.length === 1 && chosen[0]?.kind === 'sticky' && (
                <ColorSwatchRow>
                  {(
                    [
                      [stickyFills.yellow, '淡黄'],
                      [stickyFills.blue, '浅蓝'],
                      [stickyFills.green, '浅绿'],
                      [stickyFills.pink, '浅粉']
                    ] as const
                  ).map(([fill, label]) => (
                    <ColorSwatch
                      key={fill}
                      color={fill}
                      label={'便签背景 · ' + label}
                      active={chosen[0]?.fill === fill}
                      disabled={blocked || saving || chosen[0]?.locked}
                      onPick={() => act(() => alter((o) => ({ ...o, fill })))}
                    />
                  ))}
                </ColorSwatchRow>
              )}
              {chosen.length > 1 && (
                <>
                  <Button
                    type="text"
                    title="分组"
                    aria-label="分组"
                    disabled={blocked}
                    onClick={() => act(group)}
                  >
                    <Group size={17} />
                  </Button>
                  <Button
                    type="text"
                    title="左对齐"
                    aria-label="左对齐"
                    disabled={blocked}
                    onClick={() =>
                      act(() => alter((o) => ({ ...o, x: Math.min(...chosen.map((n) => n.x)) })))
                    }
                  >
                    <AlignStartVertical size={17} />
                  </Button>
                </>
              )}
            </div>
          )}
          {editing && (
            <div className="wb-text-edit">
              <label htmlFor="wb-edit-text">编辑文字</label>
              <MultilineInput
                id="wb-edit-text"
                autoFocus
                value={editText}
                maxLength={12000}
                onChange={(e) => setEditText(e.target.value)}
                onCompositionStart={() => {
                  composing.current = true;
                }}
                onCompositionEnd={() => {
                  composing.current = false;
                }}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    act(saveText);
                  }
                }}
              />
              <Button variant="outlined" disabled={saving} onClick={() => act(saveText)}>
                保存文字
              </Button>
              <Button type="text" disabled={saving} onClick={() => setEditing(undefined)}>
                取消
              </Button>
            </div>
          )}
          {objectsMenu && (
            <aside className="wb-object-list" aria-label="对象清单">
              <header>
                <strong>白板对象</strong>
                <Button
                  type="text"
                  aria-pressed={multiSelect}
                  onClick={() => setMultiSelect(!multiSelect)}
                >
                  多选
                </Button>
                <Button type="text" aria-label="关闭对象清单" onClick={() => setObjectsMenu(false)}>
                  <X size={16} />
                </Button>
              </header>
              {!board.objects.length && <p>暂无对象</p>}
              <ul className="wb-menu-list">
                {board.objects.map((o) => (
                  <li key={o.id}>
                    <ListItemButton
                      aria-pressed={selected.includes(o.id)}
                      onClick={() => {
                        if (multiSelect) {
                          select(
                            selected.includes(o.id)
                              ? selected.filter((id) => id !== o.id)
                              : [...selected, o.id]
                          );
                        } else select([o.id]);
                      }}
                      onDoubleClick={() => edit(o.id)}
                    >
                      {o.locked ? '锁定 · ' : ''}
                      {o.text || tools.find((t) => t.key === o.kind)?.label || o.kind}
                    </ListItemButton>
                  </li>
                ))}
              </ul>
            </aside>
          )}
        </div>
      )}
      {history && (
        <aside className="wb-history" aria-label="修改历史">
          <header>
            <strong>白板历史</strong>
            <Button type="text" aria-label="关闭修改历史" onClick={() => setHistory(false)}>
              <X size={16} />
            </Button>
          </header>
          {!board.operations.some((o) => o.before.length || o.after.length) && <p>暂无修改记录</p>}
          {board.operations
            .filter((o) => o.before.length || o.after.length)
            .slice(-30)
            .reverse()
            .map((o) => (
              <div key={o.id}>
                <span>
                  <time dateTime={o.at}>{formatDateTime(o.at)}</time>
                  {' · '}
                  {o.source === 'agent' ? '智能体' : '你'} · 修改{' '}
                  {o.after.length || o.before.length} 项 · 版本 {o.version}
                </span>
                <Button
                  type="text"
                  disabled={Boolean(o.revertedBy) || saving}
                  onClick={() =>
                    act(() =>
                      command({
                        action: 'revert',
                        operationId: o.id,
                        key: createClientIdempotencyKey('whiteboard-undo')
                      })
                    )
                  }
                >
                  {o.revertedBy ? '已撤销' : '撤销此修改'}
                </Button>
              </div>
            ))}
        </aside>
      )}
      {notesMenu && !note && (
        <aside className="wb-notes" aria-label="图文笔记目录">
          <header>
            <strong>图文笔记</strong>
            <Button type="text" aria-label="关闭笔记目录" onClick={() => setNotesMenu(false)}>
              <X size={16} />
            </Button>
          </header>
          <ul className="wb-menu-list">
            {board.notes.map((n) => (
              <li key={n.id}>
                <Button
                  type="text"
                  onClick={() => {
                    openNote(n.id);
                    setNotesMenu(false);
                  }}
                >
                  {n.title}
                </Button>
              </li>
            ))}
            <li>
              <Button
                type="text"
                disabled={blocked || !sessionId}
                onClick={() => act(() => ask(true))}
              >
                让智能体整理
              </Button>
            </li>
          </ul>
        </aside>
      )}
    </section>
  );
}

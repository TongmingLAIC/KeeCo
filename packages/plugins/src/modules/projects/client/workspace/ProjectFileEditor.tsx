import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectFileView, ProjectFileRead } from '@keeco/contracts';
import type { OnMount } from '@keeco/components/advanced/CodeEditor';
import { App, ContentState } from '@keeco/components/basic';
import { Button, IconButton } from '@keeco/components/basic/Controls';
import { MaterialDetailHeader } from '@keeco/components/advanced/resourceDocument/MaterialsCatalog';
import { Save, Undo2, Redo2, RefreshCw, Eye, Code } from 'lucide-react';
import { FileTabActions } from '@keeco/components/advanced/FileTabActions';
import { ApiError } from '@keeco/shared/api/errors';
import { useEditorDraft } from '@keeco/shared/pluginUI/editorDraftStorage';
import { useFileEditingState } from '@keeco/components/advanced/FileEditingState';
import { writeProjectFile, readProjectFileBlob } from '@keeco/plugins/projects/client/projectApi';
import { readProjectFileContent } from './projectFileContent';
import {
  FileTextPreview,
  FileVisualPreview,
  filePreviewKind
} from '@keeco/components/advanced/resourceDocument/FileVisualPreview';
import { useFileReadOnlyPresentation } from '@keeco/shared/hooks/useFileReadOnlyPresentation';
import { formatDateTime } from '@keeco/shared/dateTime';
import type { ProjectFileRevision } from '@keeco/shared/pluginUI/fileNavigation';
import { optionalWorkspaceService } from '@keeco/shared/pluginUI/workspaceServices';
import './WorkspaceFiles.css';

import type { RegisterFileGuard } from '@keeco/shared/pluginUI/sessionWorkspace';
export type { RegisterFileGuard } from '@keeco/shared/pluginUI/sessionWorkspace';
const FileContentDiff = lazy(
  () => import('@keeco/components/advanced/fileExplorer/FileContentDiff')
);
const loadSourceEditor = optionalWorkspaceService<
  () => Promise<{
    default: import('react').ComponentType<{
      modelKey: string;
      version: number;
      windowStart: number;
      name: string;
      value: string;
      readOnly: boolean;
      onChange(value: string): void;
      onSelection(start: number, end: number): void;
      onMount: OnMount;
      onDispose(): void;
    }>;
  }>
>('source.editor');
const SourceEditor = loadSourceEditor && lazy(loadSourceEditor);

export function ProjectFileEditor(props: ProjectFileEditorProps) {
  const readOnly = useFileReadOnlyPresentation();
  return readOnly || !SourceEditor ? (
    <ProjectFileReader key={`${props.projectId}:${props.path}`} {...props} />
  ) : (
    <EditableProjectFile {...props} />
  );
}

interface ProjectFileEditorProps {
  projectId: string;
  path: string;
  tabKey: string;
  actionsContainer: HTMLElement | null;
  registerGuard: RegisterFileGuard;
}

export function ProjectFileReader({
  projectId,
  path,
  revision,
  onBack
}: Pick<ProjectFileEditorProps, 'projectId' | 'path'> & {
  revision?: ProjectFileRevision;
  onBack?: () => void;
}) {
  const [content, setContent] = useState<ProjectFileRead>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const version = revision?.version;
  const digest = revision?.digest;
  useEffect(() => {
    const controller = new AbortController();
    setContent(undefined);
    setError('');
    void readProjectFileContent(projectId, path, undefined, {
      signal: controller.signal,
      ...(version !== undefined && digest !== undefined ? { revision: { version, digest } } : {})
    })
      .then((value) => {
        if (controller.signal.aborted) return;
        setContent(value);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : interfaceCopy('文件读取失败'));
      });
    return () => controller.abort();
  }, [projectId, path, attempt, version, digest]);
  return (
    <section className="workspace-file-editor" aria-label={interfaceCopy('文件预览')}>
      <MaterialDetailHeader
        title={path.split('/').at(-1) ?? path}
        meta={
          path.includes('/')
            ? path.slice(0, path.lastIndexOf('/')).replaceAll('/', ' / ')
            : undefined
        }
        onBack={onBack}
        actions={
          <>
            <span className="file-reader-access">{interfaceCopy('只读')}</span>
            {version !== undefined && (
              <span className="file-reader-access">
                {interfaceCopy('固定版本 {{v0}}', { v0: version })}
              </span>
            )}
            {content?.file.updatedAt && (
              <span className="file-reader-access">
                <time dateTime={content.file.updatedAt}>
                  {interfaceCopy('更新于 {{time}}', {
                    time: formatDateTime(content.file.updatedAt)
                  })}
                </time>
              </span>
            )}
            <IconButton
              label={interfaceCopy('刷新')}
              icon={<RefreshCw size={15} />}
              onClick={() => setAttempt((value) => value + 1)}
            />
          </>
        }
      />
      {error ? (
        <ContentState
          layout="fill"
          tone="error"
          title={interfaceCopy('文件读取失败')}
          description={error}
          actions={
            <Button onClick={() => setAttempt((value) => value + 1)}>
              {interfaceCopy('重试')}
            </Button>
          }
        />
      ) : content === undefined ? (
        <ContentState layout="fill" busy title={interfaceCopy('正在读取文件…')} />
      ) : content.formatClass === 'binary' ? (
        <ProjectBinaryPreview projectId={projectId} file={content.file} expectedDigest={digest} />
      ) : (
        <FileTextPreview name={path} kind={filePreviewKind(path)} text={content.text} />
      )}
    </section>
  );
}

function ProjectBinaryPreview({
  projectId,
  file,
  expectedDigest
}: {
  projectId: string;
  file: ProjectFileView;
  expectedDigest?: string | undefined;
}) {
  const loadBlob = useCallback(
    (signal: AbortSignal) =>
      expectedDigest
        ? readProjectFileBlob(projectId, file.path, file.version, signal, expectedDigest)
        : readProjectFileBlob(projectId, file.path, file.version, signal),
    [projectId, file.path, file.version, expectedDigest]
  );
  return (
    <FileVisualPreview
      sourceKey={`${projectId}:${file.path}:${file.version}:${file.digest}`}
      name={file.path}
      mediaType=""
      sizeBytes={file.sizeBytes}
      loadBlob={loadBlob}
    />
  );
}

function EditableProjectFile({
  projectId,
  path,
  tabKey,
  actionsContainer,
  registerGuard
}: ProjectFileEditorProps) {
  useInterfaceLanguage();
  const { modal } = App.useApp();
  const { store, error: recoveryError } = useEditorDraft<{
    file: ProjectFileView;
    saved: string;
    text: string;
  }>();
  const resource = `project-file:${projectId}:${path}`;
  const recoveryReady = useRef(false);
  const visit = useRef(0);
  const recoveryOwner = useRef({ store, resource });
  const [recovered, setRecovered] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [file, setFile] = useState<ProjectFileView>();
  const [binary, setBinary] = useState<ProjectFileView>();
  const [saved, setSaved] = useState('');
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [reload, setReload] = useState(0);
  const [preview, setPreview] = useState(() =>
    ['markdown', 'html', 'table'].includes(filePreviewKind(path))
  );
  const [syncError, setSyncError] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [remote, setRemote] = useState<{ file: ProjectFileView; text: string }>();
  const [updateNotice, setUpdateNotice] = useState('');
  const editor = useRef<Parameters<OnMount>[0] | null>(null);
  const dirty = Boolean(file) && text !== saved;
  useFileEditingState(dirty || busy);
  const current = useRef({ dirty, busy, file, binary, saved, text });
  current.current = { dirty, busy, file, binary, saved, text };
  const persist = useCallback(() => {
    const value = current.current;
    if (
      !recoveryReady.current ||
      recoveryOwner.current.store !== store ||
      recoveryOwner.current.resource !== resource ||
      !value.file
    )
      return false;
    return store.write(
      resource,
      value.text !== value.saved
        ? { file: value.file, saved: value.saved, text: value.text }
        : undefined
    );
  }, [store, resource]);
  useEffect(() => {
    persist();
  }, [persist, text, saved, file]);
  const canLeave = useCallback(async () => {
    if (current.current.busy) return false;
    if (!current.current.dirty) return true;
    if (store.enabled && persist()) return true;
    return Boolean(
      await modal.confirm({
        title: interfaceCopy('放弃未保存的文件修改？'),
        content: interfaceCopy('{{v0}} 的修改尚未保存，放弃后无法恢复。', { v0: path }),
        okText: interfaceCopy('放弃修改'),
        cancelText: interfaceCopy('继续编辑'),
        okButtonProps: { danger: true }
      })
    );
  }, [modal, path, store, persist]);
  useEffect(() => {
    registerGuard(
      tabKey,
      canLeave,
      () =>
        recoveryReady.current &&
        Boolean(current.current.file || current.current.binary) &&
        current.current.text === current.current.saved &&
        !current.current.busy
    );
    const beforeUnload = (event: BeforeUnloadEvent) => {
      persist();
      if (current.current.dirty || current.current.busy) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      registerGuard(tabKey);
      window.removeEventListener('beforeunload', beforeUnload);
    };
  }, [tabKey, registerGuard, canLeave, persist]);
  useEffect(() => {
    const controller = new AbortController();
    visit.current += 1;
    recoveryReady.current = false;
    setSyncError('');
    setUpdateNotice('');
    setRemote(undefined);
    setBusy(false);
    current.current.busy = false;
    setRecovered(false);
    setConflict(false);
    setFile(undefined);
    setBinary(undefined);
    setError('');
    setNote('');
    void readProjectFileContent(projectId, path, undefined, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (result.formatClass === 'binary') {
          setBinary(result.file);
          recoveryReady.current = true;
          return;
        }
        const draft = store.read(resource);
        if (
          draft &&
          (typeof draft.text !== 'string' ||
            typeof draft.saved !== 'string' ||
            !draft.file ||
            draft.file.path !== path)
        )
          throw new Error(interfaceCopy('本地草稿无法读取，恢复记录已保留。'));
        if (draft && draft.text !== result.text) {
          const sameContent =
            draft.file.digest === result.file.digest && draft.saved === result.text;
          setFile(sameContent ? result.file : draft.file);
          setText(draft.text);
          setSaved(draft.saved);
          setRecovered(true);
          if (
            !sameContent &&
            (result.file.version !== draft.file.version || result.text !== draft.saved)
          ) {
            setConflict(true);
            setRemote({ file: result.file, text: result.text });
            setError(
              interfaceCopy(
                '已恢复未保存草稿，但服务器内容已有更新。草稿和原始版本均已保留，请核对后继续。'
              )
            );
          }
        } else {
          setFile(result.file);
          setText(result.text);
          setSaved(result.text);
          if (draft) store.write(resource);
        }
        recoveryOwner.current = { store, resource };
        recoveryReady.current = true;
      })
      .catch((cause) => {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : interfaceCopy('文件读取失败'));
      });
    return () => {
      controller.abort();
      visit.current += 1;
    };
  }, [projectId, path, resource, store, attempt]);

  // Read-only reconciliation also catches agent writes and edits from other windows.
  // Recheck the baseline after I/O: a save or a new local edit may have won the race.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let checking = false;
    const check = async () => {
      const baseline = current.current.file ?? current.current.binary;
      if (signal.aborted || checking || !baseline || current.current.busy) return;
      checking = true;
      setSyncing(true);
      try {
        const latest = await readProjectFileContent(projectId, path, baseline, { signal });
        if (
          signal.aborted ||
          current.current.busy ||
          (current.current.file ?? current.current.binary) !== baseline
        )
          return;
        setSyncError('');
        if (!latest) return;
        if (latest.file.version === baseline.version && latest.file.digest === baseline.digest)
          return;
        if (latest.file.version < baseline.version) return;
        if (current.current.binary) {
          if (latest.formatClass === 'binary') setBinary(latest.file);
          else setAttempt((value) => value + 1);
          return;
        }
        if (latest.formatClass === 'binary') {
          setConflict(true);
          setUpdateNotice(interfaceCopy('文件已变为二进制，当前内容仍保留，请重新打开文件。'));
          return;
        }
        if (current.current.text !== current.current.saved) {
          setConflict(true);
          setRemote({ file: latest.file, text: latest.text });
          setUpdateNotice(
            interfaceCopy('文件已有更新，未保存的修改已保留。请对照最新内容后继续。')
          );
        } else {
          current.current = {
            ...current.current,
            file: latest.file,
            saved: latest.text,
            text: latest.text,
            dirty: false
          };
          setFile(latest.file);
          setSaved(latest.text);
          setText(latest.text);
          setConflict(false);
          setRemote(undefined);
          setUpdateNotice(interfaceCopy('已载入文件的最新内容'));
        }
      } catch {
        if (!signal.aborted)
          setSyncError(interfaceCopy('暂时无法检查文件更新，当前内容和草稿仍保留。'));
      } finally {
        checking = false;
        if (!signal.aborted) setSyncing(false);
      }
    };
    const visibleCheck = () => {
      if (document.visibilityState !== 'hidden') void check();
    };
    const changed = (event: Event) => {
      if ((event as CustomEvent<string>).detail === projectId) void check();
    };
    const folderChanged = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== projectId) return;
      if (current.current.binary) {
        setAttempt((value) => value + 1);
        return;
      }
      setConflict(true);
      setUpdateNotice(
        interfaceCopy('项目关联文件夹已变化，当前草稿已保留。请重新读取文件后再保存。')
      );
      void check();
    };
    const timer = window.setInterval(() => {
      if (current.current.file) visibleCheck();
    }, 10000);
    window.addEventListener('focus', visibleCheck);
    document.addEventListener('visibilitychange', visibleCheck);
    window.addEventListener('keeco-project-files-changed', changed);
    window.addEventListener('keeco-project-folder-changed', folderChanged);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', visibleCheck);
      document.removeEventListener('visibilitychange', visibleCheck);
      window.removeEventListener('keeco-project-files-changed', changed);
      window.removeEventListener('keeco-project-folder-changed', folderChanged);
    };
  }, [projectId, path]);

  async function reloadFile() {
    const startedVisit = visit.current;
    if (current.current.busy) return;
    if (
      current.current.text !== current.current.saved &&
      !(await modal.confirm({
        title: interfaceCopy('放弃未保存的修改并重新读取文件？'),
        okText: interfaceCopy('放弃修改'),
        cancelText: interfaceCopy('继续编辑')
      }))
    )
      return;
    if (current.current.busy || startedVisit !== visit.current) return;
    current.current.busy = true;
    setBusy(true);
    try {
      const latest = await readProjectFileContent(projectId, path);
      if (startedVisit !== visit.current) return;
      if (latest.formatClass === 'binary')
        throw new Error(interfaceCopy('文件已变为二进制，当前草稿仍保留。'));
      // Discard only after a successful read; failed reloads must remain recoverable.
      if (store.enabled && !store.write(resource))
        throw new Error(interfaceCopy('无法更新草稿恢复记录，当前修改仍保留。'));
      current.current = {
        ...current.current,
        file: latest.file,
        saved: latest.text,
        text: latest.text,
        dirty: false
      };
      setFile(latest.file);
      setSaved(latest.text);
      setText(latest.text);
      setConflict(false);
      setRemote(undefined);
      setError('');
      setSyncError('');
      setUpdateNotice(interfaceCopy('已载入文件的最新内容'));
      setReload((value) => value + 1);
    } catch (cause) {
      if (startedVisit !== visit.current) return;
      setSyncError(
        cause instanceof Error ? cause.message : interfaceCopy('读取失败，当前修改仍保留。')
      );
    } finally {
      if (startedVisit === visit.current) {
        current.current.busy = false;
        setBusy(false);
      }
    }
  }
  async function save() {
    const startedVisit = visit.current;
    if (!file || !current.current.dirty || current.current.busy || conflict) return;
    const submitted = text;
    current.current.busy = true;
    setBusy(true);
    setError('');
    try {
      const result = await writeProjectFile(projectId, path, submitted, file.version);
      if (startedVisit !== visit.current) return;
      setFile(result.file);
      setSaved(submitted);
      current.current = { ...current.current, file: result.file, saved: submitted };
      persist();
      window.dispatchEvent(new CustomEvent('keeco-project-files-changed', { detail: projectId }));
    } catch (cause) {
      if (startedVisit !== visit.current) return;
      if (cause instanceof ApiError && cause.status === 409) setConflict(true);
      persist();
      setError(
        interfaceCopy('{{v0}}；本地草稿已保留。', {
          v0: cause instanceof Error ? cause.message : interfaceCopy('保存失败')
        })
      );
    } finally {
      if (startedVisit === visit.current) {
        current.current.busy = false;
        setBusy(false);
      }
    }
  }
  const saveRef = useRef(save);
  saveRef.current = save;
  const kind = filePreviewKind(path);
  const canRender = ['html', 'markdown', 'table'].includes(kind);
  const hasContent = Boolean(binary || file || note);
  const readError = syncError || recoveryError || error;
  return (
    <div
      className="workspace-file-editor"
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
          event.preventDefault();
          void saveRef.current();
        }
      }}
    >
      <FileTabActions
        container={actionsContainer}
        more={
          <>
            {file && canRender && (
              <Button
                htmlType="button"
                aria-label={preview ? interfaceCopy('编辑源文件') : interfaceCopy('渲染文件')}
                title={preview ? interfaceCopy('编辑源文件') : interfaceCopy('渲染文件')}
                onClick={() => setPreview((value) => !value)}
              >
                {preview ? <Code size={16} /> : <Eye size={16} />}
              </Button>
            )}
            <Button
              htmlType="button"
              aria-label={interfaceCopy('重新读取文件')}
              title={interfaceCopy('重新读取文件')}
              disabled={busy || (!hasContent && !readError)}
              onClick={() => {
                if (file) void reloadFile();
                else setAttempt((value) => value + 1);
              }}
            >
              <RefreshCw size={16} />
            </Button>
          </>
        }
      >
        {file && (
          <>
            <Button
              htmlType="button"
              aria-label={interfaceCopy('撤销')}
              title={interfaceCopy('撤销')}
              disabled={!file || busy || preview}
              onClick={() => {
                editor.current?.trigger('workbench', 'undo', null);
                editor.current?.focus();
              }}
            >
              <Undo2 size={16} />
            </Button>
            <Button
              htmlType="button"
              aria-label={interfaceCopy('重做')}
              title={interfaceCopy('重做')}
              disabled={!file || busy || preview}
              onClick={() => {
                editor.current?.trigger('workbench', 'redo', null);
                editor.current?.focus();
              }}
            >
              <Redo2 size={16} />
            </Button>
            <Button
              htmlType="button"
              color="primary"
              aria-label={interfaceCopy('保存')}
              title={interfaceCopy('保存 ⌘/Ctrl+S')}
              disabled={!dirty || busy || conflict}
              onClick={() => void save()}
            >
              <Save size={16} />
            </Button>
          </>
        )}
      </FileTabActions>
      {hasContent && (error || recoveryError) && (
        <StatusNotice as="p" tone="error" className="workspace-file-error" role="alert">
          {recoveryError || error}
        </StatusNotice>
      )}
      {hasContent && syncError && (
        <StatusNotice as="p" tone="error" role="alert" className="workspace-file-error">
          {syncError}
        </StatusNotice>
      )}
      {updateNotice && (
        <StatusNotice as="p" tone="info" role="status" className="workspace-file-notice">
          {updateNotice}
        </StatusNotice>
      )}
      {conflict && remote && (
        <section className="workspace-file-conflict" aria-label={interfaceCopy('对照最新文件内容')}>
          <Suspense fallback={<ContentState busy title={interfaceCopy('加载差异视图…')} />}>
            <FileContentDiff
              path={path}
              original={remote.text}
              modified={text}
              originalLabel={interfaceCopy('文件最新版本')}
              modifiedLabel={interfaceCopy('未保存草稿')}
            />
          </Suspense>
        </section>
      )}
      {conflict && (
        <Button
          disabled={busy}
          onClick={async () => {
            const startedVisit = visit.current;
            if (current.current.busy) return;
            current.current.busy = true;
            setBusy(true);
            try {
              const latest = await readProjectFileContent(projectId, path);
              if (startedVisit !== visit.current) return;
              if (latest.formatClass === 'binary')
                throw new Error(interfaceCopy('服务器文件已变为二进制，草稿已保留。'));
              if (
                !remote ||
                latest.file.version !== remote.file.version ||
                latest.file.digest !== remote.file.digest ||
                latest.text !== remote.text
              ) {
                setRemote({ file: latest.file, text: latest.text });
                setUpdateNotice(interfaceCopy('已更新对照内容，请核对最新差异后再保留草稿。'));
                return;
              }
              if (
                !(await modal.confirm({
                  title: interfaceCopy('以当前草稿继续编辑？'),
                  content: interfaceCopy('下次保存将用草稿替换服务器当前内容，请确认已核对差异。'),
                  okText: interfaceCopy('保留草稿继续'),
                  cancelText: interfaceCopy('返回核对')
                }))
              )
                return;
              if (startedVisit !== visit.current) return;
              setFile(latest.file);
              setSaved(latest.text);
              setConflict(false);
              setRemote(undefined);
              setUpdateNotice('');
              setError(interfaceCopy('已保留草稿，请核对内容后保存。'));
            } catch (cause) {
              if (startedVisit === visit.current)
                setError(
                  cause instanceof Error ? cause.message : interfaceCopy('读取失败，草稿已保留。')
                );
            } finally {
              if (startedVisit === visit.current) {
                current.current.busy = false;
                setBusy(false);
              }
            }
          }}
        >
          {remote ? interfaceCopy('保留草稿并继续编辑') : interfaceCopy('读取最新版本进行核对')}
        </Button>
      )}
      {recovered && !error && !recoveryError && (
        <StatusNotice as="p" tone="info" role="status">
          {interfaceCopy('已恢复未保存草稿')}
        </StatusNotice>
      )}
      {binary ? (
        <ProjectBinaryPreview
          key={`${projectId}:${path}:${binary.version}`}
          projectId={projectId}
          file={binary}
        />
      ) : note ? (
        <p className="workspace-file-notice">{note}</p>
      ) : file && SourceEditor ? (
        <>
          <div className="workspace-file-editor-body" hidden={preview}>
            <Suspense
              fallback={
                <ContentState layout="fill" busy title={interfaceCopy('正在载入编辑器…')} />
              }
            >
              <SourceEditor
                key={reload}
                modelKey={tabKey}
                version={file.version}
                windowStart={0}
                name={path}
                value={text}
                readOnly={busy}
                onChange={(value) => {
                  current.current.text = value;
                  setText(value);
                  persist();
                }}
                onSelection={() => {}}
                onMount={(instance) => {
                  editor.current = instance;
                }}
                onDispose={() => {
                  // The editor is destroyed with this tab; a stale instance would
                  // route undo/redo into a disposed InstantiationService.
                  editor.current = null;
                }}
              />
            </Suspense>
          </div>
          {preview && <FileTextPreview name={path} kind={kind} text={text} />}
        </>
      ) : readError ? (
        <ContentState
          layout="fill"
          tone="error"
          title={interfaceCopy('文件读取失败')}
          description={readError}
          actions={
            <Button onClick={() => setAttempt((value) => value + 1)}>
              {interfaceCopy('重试')}
            </Button>
          }
        />
      ) : (
        <ContentState layout="fill" busy title={interfaceCopy('正在读取文件…')} />
      )}
      <StatusNotice
        as="span"
        tone={busy ? 'loading' : syncing ? 'loading' : dirty ? 'info' : file ? 'success' : 'info'}
        className="workspace-file-save-status"
        role="status"
      >
        {busy
          ? interfaceCopy('正在处理文件')
          : syncing
            ? interfaceCopy('正在检查更新')
            : dirty
              ? interfaceCopy('未保存')
              : file
                ? interfaceCopy('已保存')
                : ''}
      </StatusNotice>
    </div>
  );
}

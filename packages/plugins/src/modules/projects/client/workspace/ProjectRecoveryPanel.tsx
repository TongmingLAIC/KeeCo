import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEditorDraft } from '@keeco/plugins/documents/client/editorDraftStorage';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type {
  ProjectRecoveryReview,
  ProjectRecoveryFile,
  ProjectRecoveryResolve
} from '@keeco/contracts';
import { projectFilePathSchema } from '@keeco/contracts';
import { Input, Modal } from '@keeco/components/basic';
import { Button } from '@keeco/components/basic/Controls';
import { type ExplorerEntry } from '@keeco/components/advanced/fileExplorer/directoryEntries';
import { FileDirectoryNavigator } from '@keeco/components/advanced/fileExplorer/FileDirectoryNavigator';
import { apiResponse, apiErrorFromResponse } from '@keeco/shared/api';
import {
  getProjectRecovery,
  getProjectRecoveryFile,
  resolveProjectRecovery
} from '@keeco/plugins/projects/client/projectApi';
import { useProjectOpen } from '@keeco/shared/pluginUI/fileNavigation';
import './ProjectRecoveryPanel.css';
const Diff = lazy(() => import('./ProjectRecoveryDiff'));

export function ProjectRecoveryPanel({
  projectId,
  revision
}: {
  projectId: string;
  revision: number;
}) {
  useInterfaceLanguage();
  const { store } = useEditorDraft();
  return (
    <Recovery
      key={JSON.stringify([store.scope, projectId])}
      projectId={projectId}
      revision={revision}
    />
  );
}
function Recovery({ projectId, revision }: { projectId: string; revision: number }) {
  useInterfaceLanguage();
  const host = useProjectOpen();
  const [review, setReview] = useState<ProjectRecoveryReview>();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState('');
  const [file, setFile] = useState<ProjectRecoveryFile>();
  const [reload, setReload] = useState(0);
  const [error, setError] = useState('');
  const [reviewError, setReviewError] = useState('');
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const mounted = useRef(true);
  const [confirm, setConfirm] = useState<ProjectRecoveryResolve['action']>();
  const [destination, setDestination] = useState('');
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = 500;
    async function refresh() {
      try {
        const value = await getProjectRecovery(projectId, controller.signal);
        if (controller.signal.aborted) return;
        setReviewError('');
        setChecking(Boolean(value.pending));
        if (value.pending) {
          // A busy workspace has not established that there are no conflicts.
          // Retain the last reviewed entries and retry without holding a server lock.
          timer = setTimeout(() => void refresh(), delay);
          delay = Math.min(delay * 2, 5000);
        } else setReview(value);
      } catch (cause) {
        if (controller.signal.aborted) return;
        setChecking(false);
        setReviewError(cause instanceof Error ? cause.message : interfaceCopy('同步状态读取失败'));
      }
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [projectId, revision, reload]);
  useEffect(() => {
    setFile(undefined);
    setConfirm(undefined);
    if (!selected) return;
    let active = true;
    void getProjectRecoveryFile(projectId, selected)
      .then((value) => {
        if (active) setFile(value);
      })
      .catch((cause) => {
        if (active)
          setError(cause instanceof Error ? cause.message : interfaceCopy('执行结果读取失败'));
      });
    return () => {
      active = false;
    };
  }, [projectId, selected, reload]);
  const load = useCallback(
    async (parent: ExplorerEntry | null) => {
      const prefix = parent ? `${parent.key}/` : '';
      const found = new Map<string, ExplorerEntry>();
      for (const entry of review?.entries ?? []) {
        if (!entry.path.startsWith(prefix)) continue;
        const rest = entry.path.slice(prefix.length),
          name = rest.split('/')[0]!;
        if (!name) continue;
        const key = prefix + name;
        found.set(key, {
          key,
          name,
          folder: rest.includes('/') || entry.kind === 'directory',
          pathLabel: key
        });
      }
      return { entries: [...found.values()] };
    },
    [review]
  );
  async function resolve() {
    if (!file || !confirm || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (confirm === 'use-execution') {
        if (!host?.beforeFileChange || !(await host.beforeFileChange(projectId, selected))) return;
      }
      if (!mounted.current) return;
      const result = await resolveProjectRecovery(projectId, {
        path: selected,
        revision: file.revision,
        action: confirm,
        ...(confirm === 'save-copy' ? { destination } : {}),
        ...(confirm === 'use-execution' ? { expectedVersion: file.current?.version ?? 0 } : {})
      });
      if (!mounted.current) return;
      setReview(result);
      setSelected('');
      setFile(undefined);
      setConfirm(undefined);
      setNotice(
        result.entries.length
          ? interfaceCopy('此项已处理，请继续核对剩余结果。')
          : interfaceCopy('同步冲突已处理，可以继续执行。')
      );
      window.dispatchEvent(new CustomEvent('keeco-project-files-changed', { detail: projectId }));
    } catch (cause) {
      if (mounted.current) {
        setError(
          interfaceCopy('{{v0}} 如已保存副本，请先核对目标文件，再决定如何处理原结果。', {
            v0: cause instanceof Error ? cause.message : interfaceCopy('处理失败')
          })
        );
        setConfirm(undefined);
        setReload((value) => value + 1);
      }
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  async function download() {
    if (!file || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const response = await apiResponse(
        `/api/v1/projects/${encodeURIComponent(projectId)}/workspace/recovery/download`,
        { method: 'GET', query: { path: selected, revision: file.revision } }
      );
      if (!response.ok) throw await apiErrorFromResponse(response);
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = selected.split('/').at(-1)!;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (cause) {
      if (mounted.current)
        setError(cause instanceof Error ? cause.message : interfaceCopy('下载失败'));
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  if (!open && !review?.entries.length && !error && !reviewError && !checking) return null;
  return (
    <>
      <div className="project-recovery-notice">
        <StatusNotice
          as="span"
          tone={(error || reviewError) && !open ? 'error' : checking ? 'loading' : 'warning'}
          role={checking ? 'status' : undefined}
        >
          {(error || reviewError) && !open
            ? error || reviewError
            : checking
              ? interfaceCopy('正在核对同步状态…')
              : interfaceCopy('{{v0}} 项执行结果尚未同步', { v0: review?.entries.length ?? 0 })}
        </StatusNotice>
        <Button
          disabled={checking && !review?.entries.length}
          onClick={() => {
            setOpen(true);
            setReload((value) => value + 1);
          }}
        >
          {interfaceCopy('同步冲突')}
        </Button>
      </div>
      <Modal
        title={interfaceCopy('同步冲突')}
        open={open}
        overlaySize="wide"
        footer={null}
        onCancel={() => {
          if (!busy) setOpen(false);
        }}
      >
        <p>
          {interfaceCopy('比较项目当前内容与执行结果，再决定保留哪一份。处理完后可继续运行命令。')}
        </p>
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
        {reviewError && (
          <StatusNotice as="p" tone="error" role="alert">
            {reviewError}
          </StatusNotice>
        )}
        {notice && (
          <StatusNotice as="p" tone="info" role="status">
            {notice}
          </StatusNotice>
        )}
        {review?.truncated && (
          <StatusNotice as="p" tone="warning" role="status">
            {interfaceCopy('结果较多，当前目录未完整读取。请先逐项处理文件，不能直接放弃整目录。')}
          </StatusNotice>
        )}
        <div className="project-recovery-layout">
          <FileDirectoryNavigator
            compact
            previewOnSelect
            label={interfaceCopy('未同步结果')}
            load={load}
            revision={reload + revision + (review?.entries.length ?? 0)}
            selectedKey={selected}
            onOpen={(entry) => {
              if (busy) return;
              setSelected(entry.key);
              setError('');
            }}
            onFolder={(entry) => {
              if (busy) return;
              if (review?.entries.some((item) => item.path === entry.key)) setSelected(entry.key);
              setError('');
            }}
            onRoot={() => {
              if (!busy) setSelected('');
            }}
            onRefresh={() => setReload((value) => value + 1)}
          />
          <section className="project-recovery-content" aria-label={interfaceCopy('执行结果核对')}>
            {!selected ? (
              <p>{interfaceCopy('选择需要核对的文件或文件夹。')}</p>
            ) : !file ? (
              error ? null : (
                <StatusNotice as="p" tone="info" role="status">
                  {interfaceCopy('读取执行结果…')}
                </StatusNotice>
              )
            ) : (
              <>
                <strong>{file.entry.path}</strong>
                <p>{file.entry.reason}</p>
                {file.entry.kind === 'directory' ? (
                  <p>
                    {interfaceCopy(
                      '这是未同步的文件夹。选择子文件可查看内容、保存或另存副本；保留项目版本会放弃此文件夹及其下的执行结果。'
                    )}
                  </p>
                ) : file.entry.kind === 'missing' ? (
                  <p>{interfaceCopy('执行结果中已没有此路径，项目中的内容仍保留。')}</p>
                ) : file.entry.kind === 'unsupported' ? (
                  <StatusNotice as="p" tone="warning">
                    {interfaceCopy(
                      '此节点无法作为普通文件导入。保留项目版本只会移除执行环境中的节点，不会访问链接目标。'
                    )}
                  </StatusNotice>
                ) : (
                  <>
                    {(file.execution.truncated || file.current?.truncated) && (
                      <StatusNotice as="p" tone="info" role="status">
                        {interfaceCopy('以下仅显示内容开头，完整执行结果可下载后核对。')}
                      </StatusNotice>
                    )}
                    {file.execution.text !== null &&
                    (!file.current || file.current.text !== null) ? (
                      <Suspense fallback={<ContentState busy title={interfaceCopy('加载差异…')} />}>
                        <Diff
                          path={selected}
                          current={file.current?.text ?? null}
                          execution={file.execution.text}
                        />
                      </Suspense>
                    ) : (
                      <StatusNotice as="p" tone="warning">
                        {interfaceCopy('此文件无法以文本比较，可先下载执行结果核对。')}
                      </StatusNotice>
                    )}
                  </>
                )}
                <div className="project-recovery-actions">
                  <Button
                    disabled={busy || (review?.truncated && file.entry.kind === 'directory')}
                    onClick={() => setConfirm('keep-project')}
                  >
                    {interfaceCopy('保留项目版本')}
                  </Button>
                  {file.entry.kind === 'file' && (
                    <>
                      <Button
                        disabled={busy || !host?.beforeFileChange || file.entry.size > 1_048_576}
                        onClick={() => setConfirm('use-execution')}
                      >
                        {interfaceCopy('使用执行版本')}
                      </Button>
                      <Button
                        disabled={busy || file.entry.size > 1_048_576}
                        onClick={() => {
                          setDestination(selected.replace(/(\.[^/.]+)?$/, ' 副本$1'));
                          setConfirm('save-copy');
                        }}
                      >
                        {interfaceCopy('另存副本')}
                      </Button>
                      <Button
                        disabled={busy || file.entry.size > 33_554_432}
                        onClick={() => void download()}
                      >
                        {interfaceCopy('下载执行结果')}
                      </Button>
                    </>
                  )}
                </div>
                {confirm && (
                  <form
                    className="project-recovery-confirm"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (
                        confirm !== 'save-copy' ||
                        (projectFilePathSchema.safeParse(destination).success &&
                          destination !== selected)
                      )
                        void resolve();
                    }}
                  >
                    <p>
                      {confirm === 'keep-project'
                        ? interfaceCopy('放弃“{{v0}}”的未同步执行结果，保留项目当前内容？', {
                            v0: selected
                          })
                        : confirm === 'use-execution'
                          ? interfaceCopy(
                              '用此执行结果保存到原路径？如果项目文件再次变化，保存会被拒绝。'
                            )
                          : interfaceCopy('填写项目内的副本路径。同名文件不会被覆盖。')}
                    </p>
                    {confirm === 'save-copy' && (
                      <Input
                        aria-label={interfaceCopy('副本路径')}
                        value={destination}
                        onChange={(event) => setDestination(event.target.value)}
                        disabled={busy}
                      />
                    )}
                    <Button
                      type="primary"
                      danger={confirm === 'keep-project'}
                      htmlType="submit"
                      disabled={
                        busy ||
                        (confirm === 'save-copy' &&
                          (!projectFilePathSchema.safeParse(destination).success ||
                            destination === selected))
                      }
                    >
                      {interfaceCopy('确认')}
                      {confirm === 'save-copy'
                        ? interfaceCopy('另存')
                        : confirm === 'use-execution'
                          ? interfaceCopy('保存')
                          : interfaceCopy('放弃')}
                    </Button>
                    <Button disabled={busy} onClick={() => setConfirm(undefined)}>
                      {interfaceCopy('取消')}
                    </Button>
                  </form>
                )}
              </>
            )}
          </section>
        </div>
      </Modal>
    </>
  );
}

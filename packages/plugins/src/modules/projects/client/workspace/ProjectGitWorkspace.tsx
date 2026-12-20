import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ProjectRecoveryPanel } from './ProjectRecoveryPanel';
import { RepositoryBrowserDialog } from '@keeco/plugins/projects/client/RepositoryBrowserDialog';
import { ProjectGitOperationPanel } from './ProjectGitOperationPanel';
import { ProjectGitBranchDialog } from './ProjectGitBranchDialog';
import { ProjectGitCommitDialog } from './ProjectGitCommitDialog';
import type { ProjectGitIndexReview } from '@keeco/contracts';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { Button } from '@keeco/components/basic/Controls';
import {
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
  History,
  Cloud,
  RefreshCw,
  PanelLeft
} from 'lucide-react';
import { FileTabActions } from '@keeco/plugins/documents/client/FileTabActions';
import {
  getProjectWorkspace,
  getProjectGitIndex,
  updateProjectGitIndex,
  getProjectWorkspaceDiff,
  getProjectWorkspaceLog,
  type ProjectWorkspaceStatus
} from '@keeco/plugins/projects/client/projectApi';
import { parseGitEntry } from './gitEntry';
import { ProjectDiffViewer } from '@keeco/components/advanced/fileExplorer/ProjectDiffViewer';
import { ProjectChangesTree } from './ProjectChangesTree';
import './WorkspaceFiles.css';

const ProjectGitConflictView = lazy(() =>
  import('./ProjectGitConflictView').then((module) => ({ default: module.ProjectGitConflictView }))
);

export function projectWorkspaceChanges(status: ProjectWorkspaceStatus) {
  return status.changes ?? status.entries.map(parseGitEntry).filter((entry) => entry !== null);
}

interface ProjectGitWorkspaceProps {
  projectId: string;
  actionsContainer: HTMLElement | null;
  active?: boolean;
  focus?: { path: string; staged: boolean } | undefined;
}

export function ProjectGitWorkspace(props: ProjectGitWorkspaceProps) {
  useInterfaceLanguage();
  return <ProjectGitView key={props.projectId} {...props} />;
}

function ProjectGitView({
  projectId,
  actionsContainer,
  active = true,
  focus
}: ProjectGitWorkspaceProps) {
  useInterfaceLanguage();
  const [indexReview, setIndexReview] = useState<ProjectGitIndexReview>();
  const [indexBusy, setIndexBusy] = useState(false);
  const indexPending = useRef(false);
  const [indexError, setIndexError] = useState('');
  const [indexUnavailable, setIndexUnavailable] = useState('');
  const [indexNotice, setIndexNotice] = useState('');
  const [status, setStatus] = useState<ProjectWorkspaceStatus>();
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [revision, setRevision] = useState(0);
  const [selection, setSelection] = useState<{ path?: string; staged: boolean }>(
    focus ?? { staged: false }
  );
  const [history, setHistory] = useState(false);
  const [commitOpen, setCommitOpen] = useState(false);
  const [branchOpen, setBranchOpen] = useState(false);
  const [repositoriesOpen, setRepositoriesOpen] = useState(false);
  const [details, setDetails] = useState<
    | { key: string; kind: 'diff'; patch: string; truncated: boolean }
    | { key: string; kind: 'log'; entries: string[] }
  >();
  const detailKey = JSON.stringify([selection.path, selection.staged, history]);
  const currentDetails = details?.key === detailKey ? details : undefined;
  const patch = currentDetails?.kind === 'diff' ? currentDetails.patch : undefined;
  const log = currentDetails?.kind === 'log' ? currentDetails.entries : undefined;
  const [diffOptions, setDiffOptions] = useState({ split: false, wrap: false });
  const [diffToolbar, setDiffToolbar] = useState<HTMLDivElement | null>(null);
  // Persist the chosen tree side across mounts; absent or corrupt = 'left'.
  const [treePosition, setTreePositionState] = useState<'left' | 'right' | 'hidden'>(() => {
    try {
      const value = localStorage.getItem('keeco.git-workspace.tree-position');
      return value === 'right' || value === 'hidden' ? value : 'left';
    } catch {
      return 'left';
    }
  });
  const setTreePosition: Dispatch<
    SetStateAction<'left' | 'right' | 'hidden'>
  > = (action) => {
    setTreePositionState((value) => {
      const next = typeof action === 'function' ? action(value) : action;
      try {
        localStorage.setItem('keeco.git-workspace.tree-position', next);
      } catch {
        // Storage unavailable (private mode); the choice stays session-scoped.
      }
      return next;
    });
  };
  const [loadingDiff, setLoadingDiff] = useState(false);
  const wasActive = useRef(active);
  useEffect(() => {
    if (!focus) return;
    setSelection(focus);
    setHistory(false);
  }, [focus]);
  useEffect(() => {
    if (active && !wasActive.current) setReload((value) => value + 1);
    wasActive.current = active;
    if (!active) return;
    const refresh = () => {
      if (document.visibilityState !== 'hidden') setReload((value) => value + 1);
    };
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [active]);
  useEffect(() => {
    const changed = (event: Event) => {
      if ((event as CustomEvent<string>).detail === projectId) setReload((value) => value + 1);
    };
    window.addEventListener('keeco-project-files-changed', changed);
    return () => window.removeEventListener('keeco-project-files-changed', changed);
  }, [projectId]);
  useEffect(() => {
    let active = true;
    setLoadingStatus(true);
    setError('');
    void getProjectWorkspace(projectId)
      .then((result) => {
        if (active) {
          if (result.status.exitCode !== 0)
            throw new Error(interfaceCopy('当前项目尚无可读取的 Git 仓库。'));
          setStatus(result.status);
          setRevision((value) => value + 1);
          const entries = projectWorkspaceChanges(result.status);
          setSelection((current) => {
            if (!current.path && entries.some((entry) => entry.conflicted)) {
              return { path: entries.find((entry) => entry.conflicted)!.path, staged: false };
            }
            if (
              entries.some(
                (entry) =>
                  (!current.path || entry.path === current.path) &&
                  (current.staged
                    ? entry.staged
                    : entry.unstaged || (Boolean(current.path) && entry.untracked))
              )
            )
              return current;
            const first =
              entries.find((entry) => entry.conflicted) ??
              entries.find((entry) => entry.unstaged) ??
              entries.find((entry) => entry.untracked) ??
              entries[0];
            return {
              staged: Boolean(first?.staged && !first.unstaged),
              ...(first?.untracked || first?.conflicted ? { path: first.path } : {})
            };
          });
        }
      })
      .catch((cause) => {
        if (active) {
          setStatus(undefined);
          setDetails(undefined);
          setLoadingDiff(false);
          setError(cause instanceof Error ? cause.message : interfaceCopy('Git 状态读取失败'));
        }
      })
      .finally(() => {
        if (active) setLoadingStatus(false);
      });
    return () => {
      active = false;
    };
  }, [projectId, reload]);
  const entries = status ? projectWorkspaceChanges(status) : [];
  const selectedConflict = entries.find(
    (entry) => entry.path === selection.path && entry.conflicted
  )?.path;
  useEffect(() => {
    if (loadingStatus || !status || status.exitCode !== 0) return;
    setError('');
    if (!history && selectedConflict) {
      setDetails(undefined);
      setLoadingDiff(false);
      return;
    }
    let active = true;
    setLoadingDiff(true);
    void (
      history
        ? getProjectWorkspaceLog(projectId).then((result) => {
            if (active) {
              if (result.exitCode !== 0) throw new Error(interfaceCopy('无法读取提交历史'));
              setDetails({ key: detailKey, kind: 'log', entries: result.entries });
            }
          })
        : getProjectWorkspaceDiff(projectId, selection.path, selection.staged).then((result) => {
            if (active) {
              if (result.exitCode !== 0) throw new Error(interfaceCopy('无法读取差异'));
              setDetails({
                key: detailKey,
                kind: 'diff',
                patch: result.patch,
                truncated: result.truncated
              });
            }
          })
    )
      .catch((cause) => {
        if (active)
          setError(cause instanceof Error ? cause.message : interfaceCopy('Git 读取失败'));
      })
      .finally(() => {
        if (active) setLoadingDiff(false);
      });
    return () => {
      active = false;
    };
  }, [projectId, status, selection, history, loadingStatus, selectedConflict, detailKey]);
  useEffect(() => {
    if (loadingStatus || !status) return;
    let active = true;
    setIndexReview(undefined);
    void getProjectGitIndex(projectId)
      .then((review) => {
        if (active) {
          setIndexReview(review);
          setIndexUnavailable('');
        }
      })
      .catch((cause) => {
        if (active)
          setIndexUnavailable(
            cause instanceof Error ? cause.message : interfaceCopy('暂存能力暂不可用')
          );
      });
    return () => {
      active = false;
    };
  }, [projectId, status, loadingStatus, revision]);
  const changeIndex = async (action: 'stage' | 'unstage', paths: string[]) => {
    if (!indexReview || loadingStatus || indexPending.current) return;
    indexPending.current = true;
    setIndexBusy(true);
    setIndexError('');
    setIndexNotice('');
    try {
      await updateProjectGitIndex(projectId, {
        action,
        paths,
        expectedRevision: indexReview.revision
      });
      setIndexNotice(
        interfaceCopy('{{v0}} {{v1}} 个文件', {
          v0: action === 'stage' ? interfaceCopy('已暂存') : interfaceCopy('已取消暂存'),
          v1: paths.length
        })
      );
      window.dispatchEvent(new CustomEvent('keeco-project-files-changed', { detail: projectId }));
    } catch (cause) {
      setIndexError(cause instanceof Error ? cause.message : interfaceCopy('Git 操作失败'));
      setReload((value) => value + 1);
    } finally {
      setIndexReview(undefined);
      indexPending.current = false;
      setIndexBusy(false);
    }
  };
  return (
    <div
      className="workspace-git"
      data-ready={Boolean(status)}
      data-tree={Boolean(status && entries.length && !history && treePosition !== 'hidden')}
      data-tree-position={treePosition}
    >
      <FileTabActions
        container={actionsContainer}
        children={
          !history ? <div className="workspace-git-diff-tools" ref={setDiffToolbar} /> : null
        }
        more={
          <>
            {status && (
              <Button
                htmlType="button"
                aria-label={interfaceCopy('切换分支')}
                className="workspace-git-branch-action"
                title={status.branch ?? interfaceCopy('切换分支')}
                disabled={indexBusy || loadingStatus}
                onClick={() => setBranchOpen(true)}
              >
                <GitBranch size={16} />
                <span>{status.branch ?? interfaceCopy('游离 HEAD')}</span>
              </Button>
            )}
            {status && (
              <Button
                htmlType="button"
                aria-label={interfaceCopy('提交')}
                title={interfaceCopy('提交')}
                disabled={indexBusy || loadingStatus}
                onClick={() => setCommitOpen(true)}
              >
                <GitCommitHorizontal size={16} />
              </Button>
            )}
            {status && (
              <Button
                htmlType="button"
                aria-label={history ? interfaceCopy('查看差异') : interfaceCopy('提交历史')}
                title={history ? interfaceCopy('查看差异') : interfaceCopy('提交历史')}
                onClick={() => {
                  setHistory((value) => !value);
                }}
              >
                {history ? <FileDiff size={16} /> : <History size={16} />}
              </Button>
            )}
            <Button
              htmlType="button"
              aria-label={interfaceCopy('在线代码仓库')}
              title={interfaceCopy('在线代码仓库')}
              onClick={() => setRepositoriesOpen(true)}
            >
              <Cloud size={16} />
            </Button>
            <Button
              htmlType="button"
              aria-label={interfaceCopy(
                treePosition === 'left'
                  ? '将文件树移到右侧'
                  : treePosition === 'right'
                    ? '隐藏文件树'
                    : '显示文件树'
              )}
              title={interfaceCopy(
                treePosition === 'left'
                  ? '将文件树移到右侧'
                  : treePosition === 'right'
                    ? '隐藏文件树'
                    : '显示文件树'
              )}
              aria-expanded={treePosition !== 'hidden'}
              disabled={!entries.length || history}
              onClick={() =>
                setTreePosition((value) =>
                  value === 'left' ? 'right' : value === 'right' ? 'hidden' : 'left'
                )
              }
            >
              <PanelLeft size={16} />
            </Button>
            <Button
              htmlType="button"
              aria-label={interfaceCopy('刷新 Git')}
              title={interfaceCopy('刷新 Git')}
              onClick={() => {
                setIndexNotice('');
                setReload((value) => value + 1);
              }}
            >
              <RefreshCw size={16} />
            </Button>
          </>
        }
      />
      <RepositoryBrowserDialog
        open={repositoriesOpen}
        onClose={() => setRepositoriesOpen(false)}
        project={{
          id: projectId,
          branch: status?.branch ?? undefined,
          local: !!status?.localFolder
        }}
      />
      <ProjectGitBranchDialog
        projectId={projectId}
        open={branchOpen}
        onClose={() => setBranchOpen(false)}
        onComplete={(result) => {
          setBranchOpen(false);
          const incomplete =
            result.sync &&
            (result.sync.conflicts.length ||
              result.sync.rejected.length ||
              result.sync.skippedOversized.length ||
              result.sync.skippedInvalid.length ||
              result.sync.scanTruncated);
          setIndexError(
            incomplete
              ? interfaceCopy('分支已切换，但部分文件未同步到项目。请检查工作区同步状态后再编辑。')
              : ''
          );
          setIndexNotice(interfaceCopy('当前分支：{{v0}}', { v0: result.branch }));
        }}
      />
      <ProjectGitCommitDialog
        projectId={projectId}
        open={commitOpen}
        onClose={() => setCommitOpen(false)}
        onReview={(path) => {
          setCommitOpen(false);
          setSelection({ path, staged: true });
          setHistory(false);
        }}
        onComplete={(result) => {
          setCommitOpen(false);
          setIndexNotice(
            interfaceCopy('已提交 {{v0}} 到 {{v1}}', {
              v0: result.commit.slice(0, 8),
              v1: result.branch
            })
          );
          window.dispatchEvent(
            new CustomEvent('keeco-project-files-changed', { detail: projectId })
          );
        }}
      />
      {status && entries.length > 0 && !history && treePosition !== 'hidden' && (
        <nav className="workspace-git-navigation" aria-label={interfaceCopy('Git 变更文件')}>
          <ProjectChangesTree
            projectId={projectId}
            changes={entries}
            revision={revision}
            selection={selection}
            truncated={status.entriesTruncated}
            indexReview={indexReview}
            indexBusy={indexBusy || loadingStatus}
            onIndexChange={(action, paths) => void changeIndex(action, paths)}
            onSelect={setSelection}
            onRefresh={() => setReload((value) => value + 1)}
          />
        </nav>
      )}
      <div className="workspace-git-content">
        {(loadingStatus || loadingDiff) && patch !== undefined && (
          <StatusNotice placement="overlay" tone="loading" role="status">
            {interfaceCopy('正在刷新…')}
          </StatusNotice>
        )}
        <ProjectRecoveryPanel projectId={projectId} revision={reload} />
        {status && (
          <ProjectGitOperationPanel
            projectId={projectId}
            revision={revision}
            disabled={indexBusy || loadingStatus}
            onChanged={() =>
              window.dispatchEvent(
                new CustomEvent('keeco-project-files-changed', { detail: projectId })
              )
            }
          />
        )}
        {!!indexReview?.blockedPaths.some(
          (path) => !entries.some((entry) => entry.path === path && entry.conflicted)
        ) && (
          <StatusNotice as="p" tone="warning" className="workspace-file-notice">
            {interfaceCopy('部分文件无法在此暂存，请检查文件访问权限或文件大小。')}
          </StatusNotice>
        )}
        {(indexError || indexUnavailable) && (
          <StatusNotice
            as="p"
            tone={indexError ? 'error' : 'warning'}
            role="alert"
            className="workspace-file-error"
          >
            {indexError || indexUnavailable}
          </StatusNotice>
        )}
        {indexBusy ? (
          <StatusNotice as="p" tone="loading" role="status">
            {interfaceCopy('正在更新暂存区…')}
          </StatusNotice>
        ) : (
          indexNotice && (
            <StatusNotice as="p" tone="info" role="status">
              {indexNotice}
            </StatusNotice>
          )
        )}
        {error ? (
          <StatusNotice as="p" tone="error" role="alert" className="workspace-file-error">
            {error}
          </StatusNotice>
        ) : history ? (
          log ? (
            <ul className="workspace-git-log">
              {log.length ? (
                log.map((entry) => <li key={entry}>{entry}</li>)
              ) : (
                <li>{interfaceCopy('还没有提交记录')}</li>
              )}
            </ul>
          ) : (
            <StatusNotice as="p" tone="info" role="status">
              {interfaceCopy('读取历史…')}
            </StatusNotice>
          )
        ) : selectedConflict && !loadingStatus ? (
          <Suspense fallback={<ContentState busy title={interfaceCopy('加载冲突视图…')} />}>
            <ProjectGitConflictView
              key={`${projectId}:${selectedConflict}:${revision}`}
              projectId={projectId}
              path={selectedConflict}
              onResolved={() => {
                setIndexNotice(
                  interfaceCopy('此文件已标记解决并暂存；请继续检查其他冲突和仓库操作状态。')
                );
                window.dispatchEvent(
                  new CustomEvent('keeco-project-files-changed', { detail: projectId })
                );
              }}
            />
          </Suspense>
        ) : patch === undefined ? (
          <StatusNotice as="p" tone="info" role="status">
            {interfaceCopy('读取差异…')}
          </StatusNotice>
        ) : patch ? (
          <>
            <ProjectDiffViewer
              patch={patch}
              truncated={currentDetails?.kind === 'diff' && currentDetails.truncated}
              viewOptions={diffOptions}
              onViewOptionsChange={setDiffOptions}
              toolbarContainer={diffToolbar}
            />
          </>
        ) : (
          <StatusNotice as="p" tone="info" className="workspace-file-notice">
            {!entries.length
              ? interfaceCopy('工作区干净')
              : selection.staged
                ? interfaceCopy('没有已暂存的差异')
                : interfaceCopy('没有已跟踪文件的未暂存差异')}
          </StatusNotice>
        )}
      </div>
    </div>
  );
}

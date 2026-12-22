import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useRef, useState } from 'react';
import { Checkbox, Input, Modal } from '@keeco/components/basic';
import { Button } from '@keeco/components/basic/Controls';
import { GitMerge, RefreshCw } from 'lucide-react';
import { projectGitOperationActionSchema, type ProjectGitOperationReview } from '@keeco/contracts';
import {
  getProjectGitOperation,
  actProjectGitOperation
} from '@keeco/plugins/projects/client/projectApi';
import { useProjectOpen } from '@keeco/shared/pluginUI/fileNavigation';
import './ProjectGitOperationPanel.css';

const labels = {
  get merge() {
    return interfaceCopy('合并');
  },
  get rebase() {
    return interfaceCopy('变基');
  },
  get 'cherry-pick'() {
    return interfaceCopy('拣选提交');
  },
  get revert() {
    return interfaceCopy('还原提交');
  },
  get sequencer() {
    return interfaceCopy('批量操作');
  }
};
export function ProjectGitOperationPanel({
  projectId,
  revision,
  disabled,
  onChanged
}: {
  projectId: string;
  revision: number;
  disabled: boolean;
  onChanged(): void;
}) {
  useInterfaceLanguage();
  const host = useProjectOpen();
  const [review, setReview] = useState<ProjectGitOperationReview>();
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const manualReview = useRef(false);
  const [action, setAction] = useState<'continue' | 'abort'>();
  const [confirmed, setConfirmed] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const refresh = () => {
    manualReview.current = false;
    setError('');
    setReload((value) => value + 1);
  };
  useEffect(() => {
    if (manualReview.current) return;
    let active = true;
    setLoading(true);
    setReview(undefined);
    setConfirmed(false);
    void getProjectGitOperation(projectId)
      .then((value) => {
        if (!active) return;
        setReview(value);
        if (value.kind) setNotice('');
        setError('');
        setName((current) => current || value.author.name);
        setEmail((current) => current || value.author.email);
      })
      .catch((cause) => {
        if (active)
          setError(cause instanceof Error ? cause.message : interfaceCopy('Git 操作状态读取失败'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [projectId, revision, reload]);
  const reason = action === 'abort' ? review?.abortUnavailable : review?.continueUnavailable;
  const input = projectGitOperationActionSchema.safeParse(
    action === 'abort'
      ? { action, expectedRevision: review?.revision, confirmDiscard: confirmed }
      : { action, expectedRevision: review?.revision, author: { name, email } }
  );
  const ready = !!review?.kind && input.success && !reason && !busy && !loading && !disabled;
  const submit = async () => {
    if (!ready || !input.success || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    let requested = false;
    try {
      if (host?.beforeFileChange && !(await host.beforeFileChange(projectId, ''))) {
        setError(interfaceCopy('请先保存编辑器草稿或完成正在进行的文件操作。'));
        return;
      }
      requested = true;
      const result = await actProjectGitOperation(projectId, input.data);
      const sync = result.sync;
      const incomplete =
        sync &&
        (sync.conflicts.length ||
          sync.rejected.length ||
          sync.skippedInvalid.length ||
          sync.skippedOversized.length ||
          sync.scanTruncated);
      setNotice(
        result.notice +
          (incomplete ? interfaceCopy(' 部分文件未同步到项目，请检查同步状态后再编辑。') : '')
      );
      setAction(undefined);
      setConfirmed(false);
      setReview(result.review);
    } catch (cause) {
      manualReview.current = true;
      setError(
        cause instanceof Error ? cause.message : interfaceCopy('操作结果尚未确认，请重新读取。')
      );
      setReview(undefined);
      setConfirmed(false);
    } finally {
      pending.current = false;
      setBusy(false);
      if (requested) onChanged();
    }
  };
  const label = review?.kind ? labels[review.kind] : interfaceCopy('Git 操作');
  return (
    <>
      {notice && (
        <StatusNotice as="p" tone="info" role="status" className="workspace-file-notice">
          {notice}
        </StatusNotice>
      )}
      {error && !action && (
        <StatusNotice as="p" tone="error" role="alert" className="workspace-file-error">
          {error}{' '}
          <Button disabled={busy || loading} onClick={refresh}>
            {interfaceCopy('重新读取 Git 操作')}
          </Button>
        </StatusNotice>
      )}
      {review?.kind && (
        <section
          className="project-git-operation"
          aria-label={interfaceCopy('进行中的 Git 操作')}
          aria-busy={busy}
        >
          <GitMerge size={16} aria-hidden="true" />
          <div className="project-git-operation-summary">
            <strong>
              {label}
              {interfaceCopy('进行中')}
              {review.branch && ` · ${review.branch}`}
              {review.step && review.total ? ` · ${review.step}/${review.total}` : ''}
            </strong>
            <span>
              {review.conflicts.length
                ? interfaceCopy('{{v0}} 个文件待解决', { v0: review.conflicts.length })
                : (review.continueUnavailable ?? interfaceCopy('冲突已处理，可核对并继续操作。'))}
            </span>
          </div>
          <Button
            disabled={disabled || busy || loading || !!review.continueUnavailable}
            onClick={() => {
              setAction('continue');
              refresh();
            }}
          >
            {interfaceCopy('继续')}
            {label}
          </Button>
          <Button
            disabled={disabled || busy || loading}
            onClick={() => {
              setAction('abort');
              refresh();
            }}
          >
            {interfaceCopy('取消')}
            {label}…
          </Button>
        </section>
      )}
      <Modal
        open={!!action}
        overlaySize="standard"
        title={`${action === 'abort' ? interfaceCopy('取消') : interfaceCopy('继续')}${label}`}
        okText={action === 'abort' ? interfaceCopy('确认取消操作') : interfaceCopy('确认继续操作')}
        cancelText={interfaceCopy('返回')}
        confirmLoading={busy}
        okButtonProps={{
          disabled: !ready,
          danger: action === 'abort',
          'aria-label':
            action === 'abort' ? interfaceCopy('确认取消操作') : interfaceCopy('确认继续操作')
        }}
        onOk={() => void submit()}
        onCancel={() => {
          if (!busy) {
            setAction(undefined);
            setConfirmed(false);
          }
        }}
      >
        {loading && (
          <StatusNotice as="p" tone="loading" role="status">
            {interfaceCopy('正在重新核对操作与文件…')}
          </StatusNotice>
        )}
        {review?.kind && (
          <>
            <p>
              {action === 'abort'
                ? interfaceCopy(
                    'Git 将尝试恢复操作开始前的状态。下列文件可能被恢复或移除，当前已保存的冲突解决结果及其他修改可能丢失。'
                  )
                : interfaceCopy(
                    'Git 将继续{{v0}}。暂存内容会用于当前步骤；后续步骤可能再次产生冲突。',
                    { v0: label }
                  )}
            </p>
            <ul className="workspace-git-commit-files">
              {review.affectedPaths.map((path) => (
                <li key={path}>
                  {path}
                  {review.stagedPaths.includes(path) && (
                    // Only staged files are consumed by the current step; the
                    // rest still need handling before the operation can continue.
                    <span className="project-git-operation-staged">
                      {' · '}
                      {interfaceCopy('已暂存')}
                    </span>
                  )}
                </li>
              ))}
            </ul>
            {action === 'continue' && (
              <>
                {review.message && (
                  <pre className="project-git-operation-message">{review.message}</pre>
                )}
                <label className="workspace-git-commit-field">
                  <span>{interfaceCopy('提交者姓名')}</span>
                  <Input
                    aria-label={interfaceCopy('提交者姓名')}
                    value={name}
                    disabled={busy}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                <label className="workspace-git-commit-field">
                  <span>{interfaceCopy('提交者邮箱')}</span>
                  <Input
                    aria-label={interfaceCopy('提交者邮箱')}
                    value={email}
                    disabled={busy}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </label>
                <StatusNotice as="p" tone="info" className="workspace-file-notice">
                  {interfaceCopy('提交者身份会写入 Git 历史；重放提交时保留原作者。')}
                </StatusNotice>
              </>
            )}
            {action === 'abort' && (
              <Checkbox
                checked={confirmed}
                disabled={busy || !!reason}
                onChange={(e) => setConfirmed(e.target.checked)}
              >
                {interfaceCopy('我确认取消当前操作，并接受上述文件修改可能丢失')}
              </Checkbox>
            )}
            {reason && (
              <StatusNotice as="p" tone="error" role="alert">
                {reason}
              </StatusNotice>
            )}
          </>
        )}
        {review && !review.kind && <p>{interfaceCopy('当前没有进行中的 Git 操作。')}</p>}
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
        <Button icon={<RefreshCw size={14} />} disabled={busy || loading} onClick={refresh}>
          {interfaceCopy('重新核对')}
        </Button>
      </Modal>
    </>
  );
}

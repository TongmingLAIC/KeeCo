import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useRef, useState } from 'react';
import type { ProjectGitConflictReview, ProjectGitConflictVersion } from '@keeco/contracts';
import { Checkbox, Tabs } from '@keeco/components/basic';
import { Button } from '@keeco/components/basic/Controls';
import CodeEditor from '@keeco/components/advanced/CodeEditor';
import { Check, FilePenLine, RefreshCw } from 'lucide-react';
import { sourceLanguage } from '@keeco/shared/domain/sourceLanguage';
import {
  getProjectGitConflict,
  resolveProjectGitConflict
} from '@keeco/plugins/projects/client/projectApi';
import { useProjectOpen } from '@keeco/shared/pluginUI/fileNavigation';
import './ProjectGitConflictView.css';

function Version({
  title,
  value,
  path
}: {
  title: string;
  value: ProjectGitConflictVersion;
  path: string;
}) {
  useInterfaceLanguage();
  return (
    <section className="project-conflict-version" aria-label={title}>
      <header>
        <strong>{title}</strong>
        {value.mode === '100755' && <small>{interfaceCopy('可执行文件')}</small>}
      </header>
      {value.state === 'text' ? (
        <div className="project-conflict-code">
          <CodeEditor
            value={value.text ?? ''}
            language={sourceLanguage(path)}
            options={{
              ariaLabel: title,
              readOnly: true,
              domReadOnly: true,
              lineNumbers: 'on',
              folding: true,
              wordWrap: 'off',
              renderLineHighlight: 'none'
            }}
          />
        </div>
      ) : (
        <StatusNotice as="p" tone="info" className="workspace-file-notice">
          {value.state === 'absent' ? interfaceCopy('此版本中没有该文件') : value.reason}
        </StatusNotice>
      )}
    </section>
  );
}

/** Source versions are immutable observations; the existing file editor owns working drafts. */
export function ProjectGitConflictView({
  projectId,
  path,
  onResolved
}: {
  projectId: string;
  path: string;
  onResolved: () => void;
}) {
  useInterfaceLanguage();
  const host = useProjectOpen();
  const [review, setReview] = useState<ProjectGitConflictReview>();
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [markers, setMarkers] = useState(false);
  const [source, setSource] = useState('current');
  const pending = useRef(false);
  useEffect(() => {
    let active = true;
    setReview(undefined);
    setError('');
    setMarkers(false);
    void getProjectGitConflict(projectId, path)
      .then((value) => {
        if (active) setReview(value);
      })
      .catch((cause) => {
        if (active)
          setError(cause instanceof Error ? cause.message : interfaceCopy('冲突内容读取失败'));
      });
    return () => {
      active = false;
    };
  }, [projectId, path, reload]);
  const resolve = async () => {
    if (!review || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      // A dirty file tab must be handled before confirming its on-disk result.
      if (host?.beforeFileChange && !(await host.beforeFileChange(projectId, path))) return;
      await resolveProjectGitConflict(projectId, {
        path,
        expectedRevision: review.revision,
        acknowledgeMarkers: markers
      });
      onResolved();
    } catch (cause) {
      setReview(undefined);
      setError(cause instanceof Error ? cause.message : interfaceCopy('标记解决失败，请重新读取'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return (
    <section className="project-conflict" aria-label={interfaceCopy('处理文件冲突')}>
      <header className="project-conflict-toolbar">
        <strong title={path}>{path}</strong>
        <Button
          icon={<RefreshCw size={15} />}
          disabled={busy}
          onClick={() => setReload((value) => value + 1)}
        >
          {interfaceCopy('重新读取')}
        </Button>
        <Button
          variant="outlined"
          icon={<FilePenLine size={15} />}
          disabled={busy || !host || !review || review.working.state === 'absent'}
          onClick={() => host?.openProjectFile(projectId, path, { preview: false })}
        >
          {interfaceCopy('编辑结果')}
        </Button>
        <Button
          type="primary"
          danger={review?.working.state === 'absent'}
          icon={<Check size={15} />}
          loading={busy}
          disabled={!review?.canResolve || (review.hasMarkers && !markers)}
          onClick={() => void resolve()}
        >
          {review?.working.state === 'absent'
            ? interfaceCopy('确认删除并标记解决')
            : interfaceCopy('标记解决并暂存')}
        </Button>
      </header>
      {error && (
        <StatusNotice as="p" tone="error" role="alert" className="workspace-file-error">
          {error}
        </StatusNotice>
      )}
      {!review ? (
        !error && (
          <StatusNotice as="p" tone="info" role="status" className="workspace-file-notice">
            {interfaceCopy('读取冲突版本…')}
          </StatusNotice>
        )
      ) : (
        <>
          <StatusNotice as="p" tone="info" className="workspace-file-notice">
            {interfaceCopy(
              '编辑并保存文件后，重新读取已保存结果，再标记解决。此操作只暂存当前文件，合并或变基仍需完成后续步骤。'
            )}
          </StatusNotice>
          <Tabs
            className="project-conflict-source-tabs"
            size="small"
            activeKey={source}
            onChange={setSource}
            destroyOnHidden
            items={[
              {
                key: 'current',
                label: interfaceCopy('当前侧'),
                children: (
                  <Version
                    title={interfaceCopy('当前侧 · ours')}
                    value={review.current}
                    path={path}
                  />
                )
              },
              {
                key: 'incoming',
                label: interfaceCopy('传入侧'),
                children: (
                  <Version
                    title={interfaceCopy('传入侧 · theirs')}
                    value={review.incoming}
                    path={path}
                  />
                )
              },
              {
                key: 'base',
                label: interfaceCopy('共同基础'),
                children: (
                  <Version title={interfaceCopy('共同基础')} value={review.base} path={path} />
                )
              },
              {
                key: 'compare',
                label: interfaceCopy('双方对照'),
                children: (
                  <div className="project-conflict-sides">
                    <Version
                      title={interfaceCopy('当前侧 · ours')}
                      value={review.current}
                      path={path}
                    />
                    <Version
                      title={interfaceCopy('传入侧 · theirs')}
                      value={review.incoming}
                      path={path}
                    />
                  </div>
                )
              }
            ]}
          />
          <p className="project-conflict-caption">
            {interfaceCopy('变基时，当前侧为接受变更的分支，传入侧为正在重放的提交。')}
          </p>
          <Version title={interfaceCopy('已保存结果')} value={review.working} path={path} />
          {review.hasMarkers && (
            <div className="project-conflict-markers">
              <p>{interfaceCopy('已保存结果仍含疑似冲突标记。')}</p>
              <Checkbox
                checked={markers}
                disabled={busy}
                onChange={(event) => setMarkers(event.target.checked)}
              >
                {interfaceCopy('这些标记是需要保留的文件内容，确认暂存')}
              </Checkbox>
            </div>
          )}
          {!review.canResolve && (
            <StatusNotice as="p" tone="warning" className="workspace-file-notice">
              {interfaceCopy('当前文件暂不可在此标记解决，请检查文件类型、访问权限和大小。')}
            </StatusNotice>
          )}
        </>
      )}
    </section>
  );
}

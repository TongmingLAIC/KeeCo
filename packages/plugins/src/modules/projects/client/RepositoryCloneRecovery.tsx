import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { formatDateTime } from '@keeco/shared/dateTime';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Modal, PrimaryActionButton } from '@keeco/components/basic';
import { Button } from '@keeco/components/basic/Controls';
import { apiGet, apiCommand } from '@keeco/shared/api';
import type { RepositoryCloneRecoveryReview, RepositoryCloneView } from '@keeco/contracts';

export function RepositoryCloneRecovery({
  job,
  onRecovered
}: {
  job: RepositoryCloneView;
  onRecovered(): Promise<unknown>;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const catalog = useQuery({
    queryKey: ['connections-catalog'],
    retry: false,
    queryFn: () =>
      apiGet<{ connectors: { connectorId: string; operations: { id: string }[] }[] }>(
        '/api/v1/connectors'
      )
  });
  const operations = catalog.data?.connectors.find(
    (item) => item.connectorId === job.provider
  )?.operations;
  const [open, setOpen] = useState(false);
  const [review, setReview] = useState<RepositoryCloneRecoveryReview>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  if (
    !operations?.some((operation) => operation.id === 'review-clone-recovery') ||
    !operations.some((operation) => operation.id === 'recover-clone')
  )
    return null;
  async function run(recover: boolean) {
    if (working.current || (recover && !review?.revision)) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      await apiCommand(`/api/v1/connections/${encodeURIComponent(job.connectionId)}/operations`, {
        operations: [recover ? 'recover-clone' : 'review-clone-recovery']
      });
      const base = `/api/v1/repository-clones/${encodeURIComponent(job.id)}`;
      if (recover) {
        const result = await apiCommand<{ clone: RepositoryCloneView; projectReady: boolean }>(
          `${base}/recover`,
          {
            expectedRevision: review!.revision,
            confirm: true
          }
        );
        if (!result.projectReady || result.clone.id !== job.id || !result.clone.projectId)
          throw new Error('项目结果尚未确认，请刷新原任务核对。');
        await onRecovered();
        setOpen(false);
      } else {
        setReview(undefined);
        const result = await apiCommand<{ recovery: RepositoryCloneRecoveryReview }>(
          `${base}/recovery-review`,
          {}
        );
        setReview(result.recovery);
      }
    } catch (cause) {
      setReview(undefined);
      setError(cause instanceof Error ? cause.message : '无法确认恢复结果，请检查原任务。');
      if (recover) await onRecovered().catch(() => {});
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  return (
    <>
      <Button
        variant="outlined"
        onClick={() => {
          setOpen(true);
          setReview(undefined);
          setError('');
        }}
      >
        {interfaceCopy('检查保留的下载')}
      </Button>
      <Modal
        title={interfaceCopy('恢复仓库项目')}
        open={open}
        overlaySize="compact"
        onCancel={() => {
          if (!busy) setOpen(false);
        }}
        footer={null}
      >
        <p>
          {job.repository} · {job.destination}
        </p>
        <p>
          {interfaceCopy('创建于：')}
          <time dateTime={job.createdAt}>{formatDateTime(job.createdAt)}</time>
          {job.updatedAt !== job.createdAt && (
            <>
              {interfaceCopy(' · 最近进展：')}
              <time dateTime={job.updatedAt}>{formatDateTime(job.updatedAt)}</time>
            </>
          )}
        </p>
        <p>
          {interfaceCopy(
            '检查已保留的下载内容。确认完整且可用后，可继续创建原项目，无需再次下载。'
          )}
        </p>
        {review?.unavailableReason && (
          <StatusNotice as="p" tone="warning" role="status">
            {review.unavailableReason}
          </StatusNotice>
        )}
        {review?.revision && (
          <StatusNotice as="p" tone="info" role="status">
            {review.destinationKind === 'local-folder' ? (
              <>{interfaceCopy('已核对原本地仓库目录。现有文件及修改会直接保留，')}</>
            ) : (
              <>
                {interfaceCopy('已核对 ')}
                {review.fileCount}
                {interfaceCopy(' 个文件，共')}{' '}
                {(review.totalBytes / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 })}{' '}
                KiB。
              </>
            )}
            {interfaceCopy('恢复后项目名称为“')}
            {review.projectName}”。
          </StatusNotice>
        )}
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
        <div className="repository-browser-actions">
          <PrimaryActionButton loading={busy} onClick={() => void run(Boolean(review?.revision))}>
            {review?.revision ? interfaceCopy('允许并恢复项目') : interfaceCopy('允许并检查下载')}
          </PrimaryActionButton>
          <Button disabled={busy} onClick={() => setOpen(false)}>
            {interfaceCopy('关闭')}
          </Button>
        </div>
      </Modal>
    </>
  );
}

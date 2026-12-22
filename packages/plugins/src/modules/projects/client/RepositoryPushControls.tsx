import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Checkbox, Input } from '@keeco/components/basic';
import { apiCommand, apiGet, createClientIdempotencyKey } from '@keeco/shared/api';
import {
  repositoryBranchNameSchema,
  repositoryPushRequestSchema,
  type ManagedConnection,
  type RemoteRepositoryView,
  type RepositoryPushReview,
  type RepositoryPushRequest,
  type RepositoryPushSubmission
} from '@keeco/contracts';

export function useRepositoryPushCapability(provider: string, operation = 'push') {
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
  return (
    catalog.data?.connectors.some(
      (item) => item.connectorId === provider && item.operations.some((op) => op.id === operation)
    ) ?? false
  );
}
const labels = {
  pending: '推送已登记，结果待确认',
  unknown: '推送结果未确认',
  rejected: '推送未完成',
  succeeded: '推送成功'
};
export function RepositoryPushControls({
  repository,
  connection,
  project
}: {
  repository: RemoteRepositoryView;
  connection: ManagedConnection;
  project: { id: string; branch?: string };
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const client = useQueryClient();
  const storageKey = `keeco:repository-push:${JSON.stringify([connection.ownerId ?? connection.ownerAccountId, connection.connectionId, project.id, repository.fullName])}`;
  const [submitted, setSubmitted] = useState<RepositoryPushRequest | undefined>(() => {
    try {
      const parsed = repositoryPushRequestSchema.safeParse(
        JSON.parse(sessionStorage.getItem(storageKey) ?? 'null')
      );
      if (
        parsed.success &&
        parsed.data.projectId === project.id &&
        parsed.data.owner === repository.owner &&
        parsed.data.repo === repository.name
      )
        return parsed.data;
    } catch {
      /* Storage is optional; server records remain authoritative. */
    }
    return undefined;
  });
  const [branch, setBranch] = useState(
    submitted?.branch || project.branch || repository.defaultBranch || 'main'
  );
  const [review, setReview] = useState<RepositoryPushReview>();
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<RepositoryPushSubmission>();
  const [readGranted, setReadGranted] = useState(false);
  const working = useRef(false);
  const writeGranted = connection.grantedOperations.includes('push');
  const readOperations = ['push-review', 'push-submissions'];
  const allowed =
    readGranted || readOperations.every((op) => connection.grantedOperations.includes(op));
  const selection = {
    provider: repository.provider,
    connectionId: connection.connectionId,
    owner: repository.owner,
    repo: repository.name,
    projectId: project.id
  };
  const records = useQuery({
    queryKey: [
      'repository-push-submissions',
      connection.connectionId,
      repository.fullName,
      project.id
    ],
    enabled: allowed,
    retry: false,
    queryFn: ({ signal }) =>
      apiGet<{ submissions: RepositoryPushSubmission[] }>('/api/v1/repositories/push-submissions', {
        query: selection,
        signal
      })
  });
  const currentSubmission = useQuery({
    queryKey: [
      'repository-push-submissions',
      connection.connectionId,
      repository.fullName,
      project.id,
      submitted?.commandKey
    ],
    enabled: allowed && !!submitted,
    retry: false,
    queryFn: ({ signal }) =>
      apiGet<{ submissions: RepositoryPushSubmission[] }>('/api/v1/repositories/push-submissions', {
        query: { ...selection, commandKey: submitted!.commandKey },
        signal
      })
  });
  async function refreshRecords() {
    await records.refetch();
    if (submitted) await currentSubmission.refetch();
  }
  async function grant(operations: string[]) {
    await apiCommand(
      `/api/v1/connections/${encodeURIComponent(connection.connectionId)}/operations`,
      { operations }
    );
    void client.invalidateQueries({ queryKey: ['repository-connections'] });
  }
  async function loadReview() {
    if (working.current || submitted) return;
    working.current = true;
    setBusy(true);
    setError('');
    setReview(undefined);
    setConsent(false);
    try {
      if (!allowed) {
        await grant(readOperations);
        setReadGranted(true);
      }
      const response = await apiGet<{ review: RepositoryPushReview }>(
        '/api/v1/repositories/push-review',
        { query: { ...selection, branch } }
      );
      setReview(response.review);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法读取待推送提交。');
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  async function submit() {
    if (
      working.current ||
      submitted ||
      !review ||
      review.unavailableReason ||
      (!writeGranted && !consent)
    )
      return;
    working.current = true;
    setBusy(true);
    setError('');
    let started = false;
    try {
      if (!writeGranted) await grant(['push']);
      const input = {
        owner: repository.owner,
        repo: repository.name,
        projectId: project.id,
        branch: review.branch,
        expectedRevision: review.revision,
        commandKey: createClientIdempotencyKey('repository-push')
      };
      try {
        sessionStorage.setItem(storageKey, JSON.stringify(input));
      } catch {
        /* No credentials are stored; record queries still work without storage. */
      }
      setSubmitted(input);
      started = true;
      const response = await apiCommand<{ submission: RepositoryPushSubmission }>(
        '/api/v1/repositories/pushes',
        { ...selection, ...input }
      );
      setResult(response.submission);
      void refreshRecords();
      void client.invalidateQueries({
        queryKey: ['repository-branches', connection.connectionId, repository.externalId]
      });
    } catch (cause) {
      const code = (cause as { code?: string })?.code;
      if (
        started &&
        ['invalid_request', 'repository_invalid_input', 'repository_review_changed'].includes(
          code ?? ''
        )
      ) {
        setSubmitted(undefined);
        setReview(undefined);
        setConsent(false);
        try {
          sessionStorage.removeItem(storageKey);
        } catch {
          /* Optional local recovery state. */
        }
      }
      setError(cause instanceof Error ? cause.message : '推送结果未确认，请查询原记录。');
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  async function verify(commandKey: string) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      if (!connection.grantedOperations.includes('verify-push')) await grant(['verify-push']);
      const response = await apiCommand<{ submission: RepositoryPushSubmission }>(
        '/api/v1/repositories/pushes/verify',
        { ...selection, commandKey }
      );
      if (submitted?.commandKey === commandKey) setResult(response.submission);
      await refreshRecords();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法核验远端分支，原推送结果仍未确认。');
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  const unresolved = records.data?.submissions.find(
    (item) =>
      ['pending', 'unknown'].includes(item.status) &&
      !item.verification?.matches &&
      item.branch === review?.branch &&
      item.sourceCommit === review?.sourceCommit
  );
  const observed =
    currentSubmission.data?.submissions[0] ??
    records.data?.submissions.find((item) => item.commandKey === submitted?.commandKey) ??
    result;
  const synchronized = review?.remoteCommit === review?.sourceCommit && !!review;
  return (
    <section className="repository-push" aria-label={interfaceCopy('推送当前项目')}>
      <p>
        {interfaceCopy('推送当前项目中的已提交改动到 ')}
        <strong>{repository.fullName}</strong>。
      </p>
      <label>
        {interfaceCopy('远端分支')}
        <Input
          aria-label={interfaceCopy('推送目标分支')}
          value={branch}
          disabled={busy || !!submitted}
          onChange={(event) => {
            setBranch(event.target.value);
            setReview(undefined);
            setConsent(false);
          }}
        />
      </label>
      {!submitted && (
        <Button
          variant="outlined"
          disabled={
            busy || repository.archived || !repositoryBranchNameSchema.safeParse(branch).success
          }
          loading={busy && !review}
          onClick={() => void loadReview()}
        >
          {interfaceCopy('审阅待推送提交')}
        </Button>
      )}
      {!allowed && (
        <small>{interfaceCopy('审阅时将启用此连接的推送范围读取和本人推送记录查询。')}</small>
      )}
      {repository.archived && (
        <StatusNotice as="p" tone="warning" role="alert">
          {interfaceCopy('仓库已归档，无法推送。')}
        </StatusNotice>
      )}
      {review && (
        <>
          <div className="repository-push-route">
            <span>
              {interfaceCopy('项目 · ')}
              {review.sourceBranch}
              <code>{review.sourceCommit.slice(0, 10)}</code>
            </span>
            <span aria-hidden="true">→</span>
            <span>
              {interfaceCopy('远端 · ')}
              {review.branch}
              <code>{review.remoteCommit?.slice(0, 10) ?? interfaceCopy('首次发布')}</code>
            </span>
          </div>
          {review.unavailableReason ? (
            <StatusNotice as="p" tone="warning" role="alert">
              {review.unavailableReason}
            </StatusNotice>
          ) : synchronized ? (
            <StatusNotice as="p" tone="info" role="status">
              {interfaceCopy('此提交已与远端同步。')}
            </StatusNotice>
          ) : (
            <>
              <ul className="repository-push-commits" aria-label={interfaceCopy('待推送提交')}>
                {review.commits.map((item) => (
                  <li key={item.commit}>
                    <code>{item.commit.slice(0, 8)}</code>
                    <span>{item.subject}</span>
                  </li>
                ))}
              </ul>
              {review.truncated && (
                <small>
                  {interfaceCopy('仅展示前 100 条提交；本次将推送完整的已审阅提交历史。')}
                </small>
              )}
              {!submitted && !unresolved && (
                <>
                  {!writeGranted && (
                    <Checkbox
                      checked={consent}
                      disabled={busy}
                      onChange={(event) => setConsent(event.target.checked)}
                    >
                      {interfaceCopy('允许此连接推送代码')}
                    </Checkbox>
                  )}
                  <Button
                    type="primary"
                    loading={busy}
                    disabled={
                      busy || !records.data || records.isError || (!writeGranted && !consent)
                    }
                    onClick={() => void submit()}
                  >
                    {interfaceCopy('确认推送')}
                  </Button>
                </>
              )}
            </>
          )}
        </>
      )}
      {(submitted || unresolved) && (
        <StatusNotice as="p" tone="success" role="status">
          {observed?.verification
            ? interfaceCopy('原请求：{{v0}}', { v0: labels[observed.status] })
            : (observed?.message ??
              (observed
                ? labels[observed.status]
                : interfaceCopy('推送已提交，结果待确认。')))}{' '}
          {(!observed || ['pending', 'unknown'].includes(observed.status)) &&
          !observed?.message &&
          !observed?.verification?.matches
            ? interfaceCopy('请查询原推送记录或检查远端分支；不会自动重发。')
            : ''}
        </StatusNotice>
      )}
      {observed?.verification && <VerificationNotice submission={observed} />}
      {(submitted || unresolved) &&
        (!observed || ['pending', 'unknown'].includes(observed.status)) && (
          <Button
            variant="outlined"
            disabled={busy}
            loading={busy}
            onClick={() => void verify((submitted ?? unresolved)!.commandKey)}
          >
            {interfaceCopy('核验当前推送')}
          </Button>
        )}
      {observed &&
        (['succeeded', 'rejected'].includes(observed.status) || observed.verification?.matches) && (
          <Button
            disabled={busy}
            onClick={() => {
              setSubmitted(undefined);
              setResult(undefined);
              setReview(undefined);
              setConsent(false);
              try {
                sessionStorage.removeItem(storageKey);
              } catch {
                /* Optional local recovery state. */
              }
            }}
          >
            {interfaceCopy('重新审阅')}
          </Button>
        )}
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
      {allowed && (
        <div className="repository-submissions">
          <div className="repository-browser-actions">
            <strong>{interfaceCopy('最近推送')}</strong>
            <Button
              disabled={records.isFetching || currentSubmission.isFetching}
              onClick={() => void refreshRecords()}
            >
              {interfaceCopy('刷新推送记录')}
            </Button>
          </div>
          {records.isPending && <ContentState busy title={interfaceCopy('正在读取推送记录…')} />}
          {records.error && (
            <StatusNotice as="p" tone="error" role="alert">
              {records.error.message}
            </StatusNotice>
          )}
          {currentSubmission.error && (
            <StatusNotice as="p" tone="error" role="alert">
              {currentSubmission.error.message}
            </StatusNotice>
          )}
          {records.data?.submissions.length === 0 && (
            <small>{interfaceCopy('当前项目尚无推送记录。')}</small>
          )}
          {records.data?.submissions.map((item) => (
            <div className="repository-submission" key={item.id}>
              <strong>{item.branch}</strong>
              <code>{item.sourceCommit.slice(0, 10)}</code>
              {item.remoteCommit && item.remoteCommit !== item.sourceCommit && (
                // The recorded receipt keeps the base the push was checked
                // against; without it the row only shows where the commit went.
                <>
                  {' → '}
                  <code title={item.remoteCommit}>{item.remoteCommit.slice(0, 10)}</code>
                </>
              )}
              <span>
                {item.verification && interfaceCopy('原请求：')}
                {labels[item.status]}
              </span>
              <small>
                {!item.verification?.matches && item.message
                  ? item.message
                  : new Date(item.createdAt).toLocaleString(interfaceLocale())}
              </small>
              {item.verification && <VerificationNotice submission={item} />}
              {['pending', 'unknown'].includes(item.status) &&
                item.commandKey !== submitted?.commandKey && (
                  <Button
                    type="text"
                    disabled={busy}
                    aria-label={interfaceCopy('核验 {{v0}} {{v1}}', {
                      v0: item.branch,
                      v1: item.sourceCommit.slice(0, 8)
                    })}
                    onClick={() => void verify(item.commandKey)}
                  >
                    {interfaceCopy('核验远端提交')}
                  </Button>
                )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function VerificationNotice({ submission }: { submission: RepositoryPushSubmission }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const verification = submission.verification!;
  return (
    <StatusNotice as="small" tone="info" className="repository-push-verification" role="status">
      {verification.matches
        ? interfaceCopy('核验时远端已指向目标提交。')
        : interfaceCopy('核验时远端指向 {{v0}}，与目标提交不同；原请求结果仍未确认。', {
            v0: verification.observedCommit.slice(0, 10)
          })}{' '}
      {interfaceCopy('上次核验：')}
      {new Date(verification.checkedAt).toLocaleString(interfaceLocale())}
    </StatusNotice>
  );
}

import { useEffect, useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Clock3, RefreshCw, TriangleAlert } from 'lucide-react';
import {
  Button,
  Checkbox,
  CopyableText,
  Radio,
  StatusNotice,
  SystemCard,
  TextArea
} from '@keeco/components/basic';
import { CloseButton } from '@keeco/components/basic/Controls';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useSessionApi } from './SessionAccess';
import type { PendingOperation, PendingOperationDecision } from './sessionApi';
import './SessionPendingOperations.css';

type Decision = PendingOperationDecision['decision'];

function OperationCard({
  operation,
  canResolve,
  refreshing,
  refresh,
  resolve
}: {
  operation: PendingOperation;
  canResolve: boolean;
  refreshing: boolean;
  refresh: () => Promise<boolean>;
  resolve: (input: PendingOperationDecision) => Promise<void>;
}) {
  const language = useInterfaceLanguage();
  const id = useId();
  const [decision, setDecision] = useState<Decision>();
  const [evidence, setEvidence] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const due = Date.parse(operation.reviewAt);
  const [now, setNow] = useState(Date.now);
  const expired = due <= now;
  useEffect(() => {
    if (expired) return;
    const timer = window.setTimeout(() => setNow(due), Math.max(0, due - Date.now()));
    return () => window.clearTimeout(timer);
  }, [due, expired]);
  const time = (iso: string) => (
    <time dateTime={iso}>{new Date(iso).toLocaleString(language)}</time>
  );
  const pending = operation.state === 'unknown';
  const risk = decision === 'release' || decision === 'not-applied';
  const submit = async () => {
    if (!decision || saving || failed || !evidence.trim() || (risk && !acknowledged)) return;
    setSaving(true);
    try {
      await resolve({
        operationId: operation.operationId,
        decision,
        evidence: evidence.trim(),
        ...(risk ? { acknowledgeRisk: true } : {})
      });
    } catch {
      setFailed(true);
      setAcknowledged(false);
    } finally {
      setSaving(false);
    }
  };
  return (
    <SystemCard
      className="sess-operation"
      bodyClassName="sess-operation-body"
      icon={pending ? <TriangleAlert aria-hidden size={18} /> : <Clock3 aria-hidden size={18} />}
      title={pending ? interfaceCopy('操作结果待核对') : interfaceCopy('正在等待工具回执')}
      action={
        <Button
          type="text"
          size="small"
          icon={<RefreshCw size={14} aria-hidden />}
          disabled={saving}
          loading={refreshing}
          onClick={async () => {
            if (await refresh()) setFailed(false);
          }}
        >
          {interfaceCopy('刷新状态')}
        </Button>
      }
    >
      <dl>
        <dt>{interfaceCopy('来源工具')}</dt>
        <dd>{operation.tool}</dd>
        <dt>{interfaceCopy('操作号')}</dt>
        <dd>
          <CopyableText value={operation.operationId} />
        </dd>
        <dt>{interfaceCopy('输入摘要')}</dt>
        <dd>
          <CopyableText value={operation.inputDigest} />
        </dd>
        <dt>{interfaceCopy('发送时间')}</dt>
        <dd>{time(operation.dispatchedAt)}</dd>
        <dt>{interfaceCopy('核对期限')}</dt>
        <dd>{time(operation.reviewAt)}</dd>
      </dl>
      {pending && (
        <StatusNotice tone="warning">
          {expired
            ? interfaceCopy('核对期限已到，请决定如何处理。系统不会自动重发。')
            : interfaceCopy('原操作可能已生效。请先核对目标服务的记录，避免重复提交。')}
        </StatusNotice>
      )}
      {pending && canResolve && (
        <>
          <Radio.Group
            className="sess-operation-options"
            aria-label={interfaceCopy('核对结果')}
            value={decision}
            disabled={saving}
            onChange={(event) => {
              setDecision(event.target.value);
              setAcknowledged(false);
            }}
          >
            <Radio value="applied">{interfaceCopy('确认已生效')}</Radio>
            <Radio value="not-applied">{interfaceCopy('确认未生效，且之后也不会生效')}</Radio>
            <Radio value="release">{interfaceCopy('结果仍不确定，允许另发为新操作')}</Radio>
          </Radio.Group>
          {decision && (
            <>
              <label htmlFor={id}>{interfaceCopy('核对依据')}</label>
              <TextArea
                id={id}
                maxLength={500}
                rows={2}
                placeholder={interfaceCopy('请说明查到的记录或判断依据，请勿填写密钥或敏感信息。')}
                value={evidence}
                disabled={saving}
                onChange={(event) => setEvidence(event.target.value)}
              />
              {risk && (
                <Checkbox
                  checked={acknowledged}
                  disabled={saving}
                  onChange={(event) => setAcknowledged(event.target.checked)}
                >
                  {decision === 'release'
                    ? interfaceCopy('我了解原操作可能仍会生效，再次发送可能造成重复。')
                    : interfaceCopy('我已核实原请求不会延迟生效，了解判断有误可能造成重复。')}
                </Checkbox>
              )}
              {failed && (
                <StatusNotice tone="error" role="alert">
                  {interfaceCopy('无法确认核对结果是否已保存，请先刷新状态。')}
                </StatusNotice>
              )}
              <div className="sess-operation-submit">
                <span>{interfaceCopy('保存只记录本次决定，不会发送请求。')}</span>
                <Button
                  type="primary"
                  loading={saving}
                  disabled={failed || refreshing || !evidence.trim() || (risk && !acknowledged)}
                  onClick={() => void submit()}
                >
                  {interfaceCopy('保存核对结果')}
                </Button>
              </div>
            </>
          )}
        </>
      )}
    </SystemCard>
  );
}

export function useSessionOperationReviews(
  sessionId: string | undefined,
  scope: string,
  liveRunId: string | undefined
) {
  const api = useSessionApi();
  const query = useQuery({
    queryKey: ['session-pending-operations', scope, sessionId],
    enabled: !!sessionId,
    queryFn: ({ signal }) => api.listPendingOperations(sessionId!, signal),
    gcTime: 0,
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.operations.some((entry) => entry.state === 'in-flight')
        ? 5000
        : liveRunId || query.state.data?.operations.length
          ? 15000
          : false
  });
  const { refetch } = query;
  const lastRun = useRef(liveRunId);
  useEffect(() => {
    if (lastRun.current === liveRunId) return;
    lastRun.current = liveRunId;
    if (sessionId) void refetch();
  }, [liveRunId, refetch, sessionId]);
  return query;
}

export function SessionPendingOperations({
  sessionId,
  query,
  canResolve
}: {
  sessionId: string;
  query: ReturnType<typeof useSessionOperationReviews>;
  canResolve: boolean;
}) {
  useInterfaceLanguage();
  const api = useSessionApi();
  const [notice, setNotice] = useState<Decision>();
  const { data, isFetching, isError, refetch } = query;
  const refresh = async () => (await refetch()).isSuccess;
  const resolve = async (input: PendingOperationDecision) => {
    await api.resolvePendingOperation(sessionId, input);
    setNotice(input.decision);
    await refresh();
  };
  return (
    <>
      {notice && (
        <StatusNotice
          tone="success"
          role="status"
          actions={
            <CloseButton label={interfaceCopy('关闭')} quiet onClick={() => setNotice(undefined)} />
          }
        >
          {notice === 'release'
            ? interfaceCopy('已允许另发新操作。本次没有重发。')
            : interfaceCopy('已保存核对结果。本次没有重发。')}
        </StatusNotice>
      )}
      {isError ? (
        <StatusNotice
          tone="error"
          role="alert"
          actions={
            <Button type="text" loading={isFetching} onClick={() => void refresh()}>
              {interfaceCopy('刷新状态')}
            </Button>
          }
        >
          {interfaceCopy('无法读取待核对操作，请刷新状态。')}
        </StatusNotice>
      ) : (
        data?.operations.map((operation) => (
          <OperationCard
            key={operation.operationId}
            operation={operation}
            canResolve={canResolve}
            refreshing={isFetching}
            refresh={refresh}
            resolve={resolve}
          />
        ))
      )}
    </>
  );
}

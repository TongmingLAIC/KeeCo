import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ReviewContent } from '@keeco/components/basic/ReviewContent';
import { productMeasurements } from '@keeco/shared/telemetry/product';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@keeco/components/basic/Controls';
import { apiCommand, apiGet } from '@keeco/shared/api';
import type {
  HumanDecisionPreferences,
  HumanDecisionView,
  AutomaticDecisionView
} from '@keeco/contracts';
import './HumanDecisionPanel.css';
import { decisionChoiceLabels } from './decisionPresentation';
export { decisionChoiceLabels } from './decisionPresentation';
type Snapshot = {
  automatic?: AutomaticDecisionView[];
  items: HumanDecisionView[];
  preferences: HumanDecisionPreferences;
};

/** Replies echo the server's exact identity and candidates, never free-text commands or UI IDs. */
export default function HumanDecisionPanel({
  sessionId,
  decisionId,
  active = true,
  onWaiting
}: {
  sessionId: string;
  decisionId?: string;
  active?: boolean;
  onWaiting?: (waiting: boolean) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState('');
  const [readError, setReadError] = useState('');
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const inflight = useRef(false);
  const mounted = useRef(true);
  const base = `/api/v1/sessions/${encodeURIComponent(sessionId)}/human-decisions`;
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      const next = await apiGet<Snapshot>(base, signal ? { signal } : undefined);
      if (mounted.current && !signal?.aborted) {
        // The 2s poll keeps running while a decision is open and the endpoint
        // builds a fresh body per request. Keep the previous identity when
        // nothing changed so an idle tick does not re-render the panel.
        setSnapshot((current) =>
          current && JSON.stringify(current) === JSON.stringify(next) ? current : next
        );
        setReadError('');
      }
    },
    [base]
  );
  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    let fetching = false;
    let missing = false;
    const poll = async () => {
      if (fetching || missing || document.visibilityState === 'hidden') return;
      fetching = true;
      try {
        await refresh(controller.signal);
      } catch (cause) {
        if (!controller.signal.aborted) {
          const status =
            cause && typeof cause === 'object' && 'status' in cause ? cause.status : undefined;
          if (status === 404) {
            missing = true;
            setUnavailable(true);
            setSnapshot(null);
          } else {
            if (status === 401 || status === 403) setSnapshot(null);
            setReadError(cause instanceof Error ? cause.message : '暂时无法读取待决策事项');
          }
        }
      } finally {
        fetching = false;
      }
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') void poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    void poll();
    const timer = setInterval(
      () => {
        void poll();
      },
      active ? 2000 : 30_000
    );
    return () => {
      mounted.current = false;
      controller.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh, active]);
  const pending =
    snapshot?.items.filter(
      (item) =>
        (!decisionId || item.id === decisionId) &&
        (item.status === 'pending' || item.status === 'answered')
    ) ?? [];
  useEffect(() => {
    onWaiting?.(pending.length > 0);
  }, [pending.length, onWaiting]);
  useEffect(() => {
    for (const item of pending)
      if (item.status === 'pending')
        productMeasurements.begin('decision', `${sessionId}:${item.id}:${item.digest}`, item.runId);
  }, [snapshot, decisionId, sessionId]);
  const act = async (id: string, job: () => Promise<unknown>) => {
    if (inflight.current) return;
    inflight.current = true;
    setBusy(id);
    setError('');
    try {
      await job();
      await refresh();
    } catch (cause) {
      if (mounted.current)
        setError(cause instanceof Error ? cause.message : '操作失败，请刷新后重试');
    } finally {
      inflight.current = false;
      if (mounted.current) setBusy(null);
    }
  };
  if (unavailable)
    return decisionId ? (
      <StatusNotice as="p" tone="warning" role="status">
        {interfaceCopy('此决策请求已不可用。')}
      </StatusNotice>
    ) : null;
  if (!snapshot && decisionId && !readError)
    return <ContentState busy title={interfaceCopy('正在读取…')} />;
  if (!error && !readError && !pending.length) return null;
  return (
    <section className="human-decision-panel" aria-label={interfaceCopy('任务决策')}>
      {(error || readError) && (
        <StatusNotice as="p" tone="error" role="alert">
          {error || readError}
          {readError ? (
            <Button type="text" onClick={() => void act('refresh', () => refresh())}>
              {interfaceCopy('重试')}
            </Button>
          ) : null}
        </StatusNotice>
      )}
      {pending.map((item) => (
        <article
          key={item.id}
          aria-label={
            item.point === 'agent.turn.complete'
              ? interfaceCopy('确认任务是否完成')
              : interfaceCopy('决定如何处理失败')
          }
        >
          <strong>
            {item.point === 'agent.turn.complete'
              ? interfaceCopy('任务是否已经完成？')
              : interfaceCopy('执行遇到问题，接下来怎么处理？')}
          </strong>
          {item.status === 'answered' ? (
            <StatusNotice as="p" tone="loading" role="status">
              {interfaceCopy('你的选择已保存，正在恢复任务。')}
            </StatusNotice>
          ) : null}
          {item.context && (
            <ReviewContent
              label={interfaceCopy('结果与失败信息')}
              sections={[{ content: item.context }]}
            />
          )}
          <small>
            {interfaceCopy('有效期至 ')}
            {new Date(item.expiresAt).toLocaleString(interfaceLocale())}
          </small>
          {item.status === 'pending' ? (
            <div className="human-decision-actions">
              {item.candidates.map((choice) => (
                <Button
                  variant="outlined"
                  key={choice}
                  htmlType="button"
                  disabled={busy !== null}
                  onClick={() => {
                    void act(item.id, async () => {
                      await apiCommand(`${base}/${encodeURIComponent(item.id)}/answer`, {
                        digest: item.digest,
                        choice
                      });
                      productMeasurements.handled(
                        'decision',
                        `${sessionId}:${item.id}:${item.digest}`
                      );
                    });
                  }}
                >
                  {busy === item.id
                    ? interfaceCopy('正在提交…')
                    : (decisionChoiceLabels[choice] ?? choice)}
                </Button>
              ))}
            </div>
          ) : (
            <p>
              {interfaceCopy('已选择：')}
              {decisionChoiceLabels[item.choice ?? ''] ?? item.choice}
            </p>
          )}
        </article>
      ))}
    </section>
  );
}

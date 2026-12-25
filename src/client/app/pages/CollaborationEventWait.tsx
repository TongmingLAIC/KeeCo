import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { AlertCircle, Clock3 } from 'lucide-react';
import type { CollaborationRunView } from '@keeco/shared/api';
import { CollaborationMessageTime } from './CollaborationMessageTime';
import './CollaborationEventWait.css';

export function collaborationRunIsWaitingForEvent(run?: CollaborationRunView): boolean {
  return Boolean(
    run && ['running', 'queued'].includes(run.status) && run.presentation.lifecycle === 'waiting'
  );
}

export function CollaborationEventWaitNotice({
  run,
  history = false,
  stopping = false,
  onStop
}: {
  run: CollaborationRunView;
  history?: boolean;
  stopping?: boolean;
  onStop?: (run: CollaborationRunView) => void | Promise<void>;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const wait = run.eventWaits?.at(-1);
  const legacyWaiting = !run.eventWaits && collaborationRunIsWaitingForEvent(run);
  if (!wait && !legacyWaiting) return null;
  // A control acknowledgement can precede the full wait receipt. The terminal
  // Run already establishes that this pending wait cannot continue. Keep its
  // recorded timestamps untouched while showing that known lifecycle fact.
  const stoppedBeforeReceipt =
    wait &&
    !wait.completedAt &&
    ['pending', 'paused', 'cancelling'].includes(wait.state) &&
    run.presentation.lifecycle === 'terminal';
  const stoppedState = stoppedBeforeReceipt
    ? run.status === 'cancelled'
      ? 'cancelled'
      : 'interrupted'
    : undefined;
  const label = stoppedState
    ? stoppedState === 'cancelled'
      ? '等待已停止'
      : '等待已中断'
    : (wait?.label ?? run.presentation.label);
  const detail = stoppedState
    ? '本次任务已停止，不再因此条件继续。'
    : (wait?.detail ?? run.presentation.detail);
  const pending = stopping || wait?.state === 'cancelling';
  const conditionStoppedRun = wait?.state === 'unmet' && run.presentation.lifecycle === 'terminal';
  const canStop =
    !history &&
    run.presentation.lifecycle !== 'terminal' &&
    onStop &&
    wait &&
    !wait.completedAt &&
    ['pending', 'paused', 'cancelling'].includes(wait.state) &&
    (run.presentation.allowedActions.includes('cancel') || wait.state === 'cancelling');
  return (
    <div
      className="collaboration-event-wait"
      role={history ? 'group' : 'status'}
      aria-label={interfaceCopy('条件等待')}
      data-wait-id={wait?.id}
      data-wait-state={stoppedState ?? wait?.state}
    >
      {conditionStoppedRun ? (
        <AlertCircle size={16} aria-hidden />
      ) : (
        <Clock3 size={16} aria-hidden />
      )}
      <div className="collaboration-event-wait-copy">
        <div className="collaboration-event-wait-heading">
          <strong>{label}</strong>
          <CollaborationMessageTime value={wait?.completedAt} />
        </div>
        <span>{detail}</span>
        {conditionStoppedRun ? (
          <p>{interfaceCopy('后续任务已停止。你可以调整要求后继续对话。')}</p>
        ) : null}
      </div>
      <div className="collaboration-event-wait-actions">
        {canStop ? (
          <ControlButton
            htmlType="button"
            disabled={pending}
            aria-busy={pending}
            onClick={() => void onStop(run)}
          >
            {pending ? interfaceCopy('正在停止…') : interfaceCopy('停止等待')}
          </ControlButton>
        ) : null}
      </div>
    </div>
  );
}

const formatTime = (value: string) =>
  new Date(value).toLocaleString(interfaceLocale(), {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });

export function CollaborationEventWaitTrace({ run }: { run: CollaborationRunView }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (!run.eventWaits?.length) return null;
  return (
    <section className="collaboration-wait-trace" aria-label={interfaceCopy('条件等待记录')}>
      <h3>{interfaceCopy('条件等待')}</h3>
      <ol>
        {run.eventWaits.map((wait) => (
          <li key={wait.id}>
            <Disclosure data-wait-state={wait.state}>
              <Disclosure.Summary>
                <span>{wait.label}</span>
                <time dateTime={wait.startedAt}>{formatTime(wait.startedAt)}</time>
              </Disclosure.Summary>
              <p>{wait.detail}</p>
              <dl>
                <dt>
                  {wait.objectType === 'document_version'
                    ? interfaceCopy('文档')
                    : interfaceCopy('测试对象')}
                </dt>
                <dd>{wait.objectRef}</dd>
                <dt>{interfaceCopy('等待条件')}</dt>
                <dd>
                  {wait.objectType === 'test_result'
                    ? ((
                        {
                          passed: '通过',
                          failed: '未通过',
                          inconclusive: '未得出结论',
                          completed: '测试结束'
                        } as Record<string, string>
                      )[wait.expectedCondition] ?? interfaceCopy('条件未明确'))
                    : wait.expectedCondition}
                </dd>
                {wait.deadline ? (
                  <>
                    <dt>{interfaceCopy('截止时间')}</dt>
                    <dd>
                      <time dateTime={wait.deadline}>{formatTime(wait.deadline)}</time>
                    </dd>
                  </>
                ) : null}
                {wait.completedAt ? (
                  <>
                    <dt>{interfaceCopy('结束时间')}</dt>
                    <dd>
                      <time dateTime={wait.completedAt}>{formatTime(wait.completedAt)}</time>
                    </dd>
                  </>
                ) : null}
              </dl>
            </Disclosure>
          </li>
        ))}
      </ol>
    </section>
  );
}

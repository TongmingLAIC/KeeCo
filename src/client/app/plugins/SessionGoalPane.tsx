import type { ComponentType } from 'react';
import type { SessionGoalCalendarWatch } from '@keeco/contracts';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Checkbox } from '@keeco/components/basic';
import { sessionGoalAcceptanceSchema, sessionGoalCalendarWatchSchema } from '@keeco/contracts';
import { useRemoteSession, useSessionApi } from '../session/SessionAccess';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { MultilineInput } from '@keeco/components/basic/TextFields';
import { useCallback, useEffect, useRef, useState } from 'react';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { useAuth } from '@keeco/shared/auth';
import { ApiError } from '@keeco/shared/api';
import type { CreateSessionGoalRequest } from '../session/sessionApi';
import type { SessionGoalView } from '../session/types';
import './SessionGoalPane.css';
import { GoalCompletion } from '../session/GoalCompletion';
import { goalStatusLabels as statusLabels, goalAttentionText } from './goalPresentation';

type CalendarBindings = SessionGoalCalendarWatch[number][];
interface WatchContribution {
  calendarGoalPlan(
    bindings: CalendarBindings,
    available: boolean,
    valid: number,
    interval: number
  ): {
    error?: string;
    plan?: Pick<
      CreateSessionGoalRequest,
      'objective' | 'calendarWatch' | 'quota' | 'continuationPolicy'
    >;
  };
  calendarGoalResumeLabel(reason?: string): string | undefined;
  calendarGoalSchedule(phase?: string): string | undefined;
  CalendarGoalDetails: ComponentType<{
    goal: SessionGoalView;
    sessionId: string;
    userId: string | undefined;
    paused: boolean;
    remote: boolean;
    reload: () => Promise<void>;
  }>;
  CalendarGoalFields: ComponentType<{
    sessionId: string;
    available: boolean;
    disabled: boolean;
    bindings: CalendarBindings | null;
    setBindings: (items: CalendarBindings | null) => void;
    validMinutes: number;
    intervalMinutes: number;
    setValidMinutes: (value: number) => void;
    setIntervalMinutes: (value: number) => void;
  }>;
}
const watch = optionalContribution<WatchContribution>(
  'session.goalWatch',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.goalWatch.ts',
    { eager: true, import: 'default' }
  )
);

interface GoalPaneProps {
  sessionId: string;
  role: string | null;
  revision: number;
  paused: boolean;
  heading?: boolean;
}

function validLimit(value: unknown, maximum: number, minimum = 1): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum
  );
}

function pendingGoal(value: unknown): value is CreateSessionGoalRequest {
  if (!value || typeof value !== 'object') return false;
  const body = value as Partial<CreateSessionGoalRequest>;
  const quota = body.quota;
  return (
    (!body.acceptance || sessionGoalAcceptanceSchema.safeParse(body.acceptance).success) &&
    (!body.calendarWatch || sessionGoalCalendarWatchSchema.safeParse(body.calendarWatch).success) &&
    typeof body.creationToken === 'string' &&
    body.creationToken.length >= 16 &&
    typeof body.objective === 'string' &&
    body.objective.trim().length > 0 &&
    (quota === undefined ||
      (validLimit(quota.maxWakes, 1000) &&
        (quota.maxElapsedMs === undefined ||
          validLimit(quota.maxElapsedMs, 2_592_000_000, 60_000)) &&
        (quota.maxTokens === undefined || validLimit(quota.maxTokens, 1_000_000_000)))) &&
    (quota !== undefined || body.continuationPolicy === undefined) &&
    (!body.continuationPolicy || validLimit(body.continuationPolicy.intervalMs, 86_400_000, 1000))
  );
}

/** Goal state belongs to one account/session, including in-flight retry receipts. */
export default function SessionGoalPane(props: GoalPaneProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { user } = useAuth();
  return (
    <GoalPaneContent
      key={`${user?.id ?? 'guest'}:${props.sessionId}`}
      {...props}
      userId={user?.id}
    />
  );
}

function GoalPaneContent({
  sessionId,
  role,
  revision,
  paused,
  userId,
  heading = true
}: GoalPaneProps & { userId: string | undefined }) {
  const { controlSessionGoal, createSessionDraft, createSessionGoal, listSessionGoals } =
    useSessionApi();

  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [goals, setGoals] = useState<SessionGoalView[]>([]);
  const remote = useRemoteSession();
  const [watchAvailable, setWatchAvailable] = useState(false);
  const [bindings, setBindings] = useState<CalendarBindings | null>(null);
  const [objective, setObjective] = useState('');
  const [review, setReview] = useState(false);
  const [intervalMinutes, setIntervalMinutes] = useState(10);
  const [validMinutes, setValidMinutes] = useState(60);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const lock = useRef(false);
  const pending = useRef<CreateSessionGoalRequest | null>(null);
  const storageKey = `keeco.session.goal.${userId ?? 'guest'}:${sessionId}`;
  const active = useRef<string | null>(storageKey);
  const readVersion = useRef(0);
  useEffect(() => {
    active.current = storageKey;
    return () => {
      active.current = null;
    };
  }, [storageKey]);
  const canWrite = role === 'owner' || role === 'editor';
  const reload = useCallback(
    async (clearError = false) => {
      const version = ++readVersion.current;
      const result = await listSessionGoals(sessionId);
      if (active.current !== storageKey || readVersion.current !== version) return;
      setGoals(result.goals);
      setWatchAvailable(result.calendarWatchAvailable === true);
      setLoading(false);
      if (clearError) setError(undefined);
      if (
        pending.current &&
        result.goals.some(
          (goal) =>
            goal.id === (pending.current!.draftId ?? `goal:${pending.current!.creationToken}`)
        )
      ) {
        pending.current = null;
        try {
          window.sessionStorage.removeItem(storageKey);
        } catch {
          /* memory acknowledgement remains valid */
        }
        setObjective('');
        setReview(false);
        setBindings(null);
        setError(undefined);
      }
    },
    [sessionId, storageKey]
  );
  useEffect(() => {
    let closed = false;
    const version = ++readVersion.current;
    void listSessionGoals(sessionId)
      .then((result) => {
        if (closed || readVersion.current !== version) return;
        setGoals(result.goals);
        setWatchAvailable(result.calendarWatchAvailable === true);
        setLoading(false);
        if (
          pending.current &&
          result.goals.some(
            (goal) =>
              goal.id === (pending.current!.draftId ?? `goal:${pending.current!.creationToken}`)
          )
        ) {
          pending.current = null;
          setObjective('');
          setReview(false);
          setBindings(null);
          setError(undefined);
          try {
            window.sessionStorage.removeItem(storageKey);
          } catch {
            /* best effort */
          }
        }
      })
      .catch(() => {
        if (!closed && readVersion.current === version) {
          setLoading(false);
          setError('无法读取目标，请稍后重试。');
        }
      });
    return () => {
      closed = true;
    };
  }, [sessionId, revision, storageKey]);
  useEffect(() => {
    pending.current = null;
    try {
      const raw = window.sessionStorage.getItem(storageKey);
      if (raw) {
        const body: unknown = JSON.parse(raw);
        if (pendingGoal(body)) {
          pending.current = body;
          setObjective(pending.current.objective);
          setReview(pending.current.acceptance?.semanticReview === true);
          setBindings(pending.current.calendarWatch ?? null);
          const quota = pending.current.quota;
          if (quota) {
            setValidMinutes((quota.maxElapsedMs ?? 3_600_000) / 60_000);
            setIntervalMinutes(
              (pending.current.continuationPolicy?.intervalMs ?? 600_000) / 60_000
            );
          }
          setError(
            quota
              ? '有一个目标创建结果待确认，重试会复用原配置。'
              : interfaceCopy('目标创建结果待确认，重试会复用原内容。')
          );
        }
      }
    } catch {
      /* A missing cache cannot create a target or grant. */
    }
  }, [storageKey]);

  const canWatch = !!watch && watchAvailable && !remote && role === 'owner';
  const create = async () => {
    const watching = bindings !== null;
    if (lock.current || !canWrite || paused || (!watching && !objective.trim())) return;
    if (watching && !watch) {
      setError(interfaceCopy('当前入口不可用。'));
      return;
    }
    const calendar = watching
      ? watch?.calendarGoalPlan(bindings, canWatch, validMinutes, intervalMinutes)
      : null;
    if (calendar?.error) {
      setError(calendar.error);
      return;
    }
    lock.current = true;
    setBusy(true);
    setError(undefined);
    const recovering = pending.current !== null;
    try {
      const draft = pending.current ? undefined : await createSessionDraft();
      const body = pending.current ?? {
        creationToken: draft!.submissionToken,
        draftId: draft!.draftId,
        nextWake: new Date().toISOString(),
        ...(calendar?.plan ?? { objective: objective.trim() }),
        ...(!watching && review
          ? {
              acceptance: { semanticReview: true }
            }
          : {})
      };
      if (active.current !== storageKey) return;
      pending.current = body;
      try {
        window.sessionStorage.setItem(storageKey, JSON.stringify(body));
      } catch {
        /* memory retry is still available */
      }
      await createSessionGoal(sessionId, body);
      try {
        window.sessionStorage.removeItem(storageKey);
      } catch {
        /* memory acknowledgement remains valid */
      }
      if (active.current !== storageKey) return;
      pending.current = null;
      setObjective('');
      setReview(false);
      setBindings(null);
      await reload();
    } catch (cause) {
      if (active.current === storageKey) {
        if (
          !recovering &&
          cause instanceof ApiError &&
          [400, 403, 404, 410].includes(cause.status)
        ) {
          pending.current = null;
          try {
            window.sessionStorage.removeItem(storageKey);
          } catch {
            /* best effort */
          }
        }
        setError(cause instanceof Error ? cause.message : '目标创建结果待确认，可重试原配置。');
      }
    } finally {
      lock.current = false;
      if (active.current === storageKey) setBusy(false);
    }
  };

  const control = async (
    goal: SessionGoalView,
    status: 'active' | 'paused' | 'complete' | 'stopped'
  ) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await controlSessionGoal(sessionId, goal.id, { expectedRevision: goal.revision, status });
      await reload();
    } catch (cause) {
      if (active.current === storageKey) {
        setError(cause instanceof Error ? cause.message : '操作结果待确认，请刷新目标状态。');
        await reload().catch(() => {});
      }
    } finally {
      lock.current = false;
      if (active.current === storageKey) setBusy(false);
    }
  };

  const localMobile = !remote && hostCapability('mobileRuntime');
  return (
    <section
      className="sess-goal-pane"
      data-mobile-host={localMobile || undefined}
      aria-label={interfaceCopy('目标')}
    >
      <header className="sess-goal-heading">
        <div>{heading && <h2>{interfaceCopy(localMobile ? '当前目标' : '目标')}</h2>}</div>
        <ControlButton
          htmlType="button"
          disabled={busy || loading}
          onClick={() => void reload(true).catch(() => setError('无法刷新目标状态。'))}
        >
          {interfaceCopy('刷新状态')}
        </ControlButton>
      </header>
      {loading ? <ContentState busy title={interfaceCopy('正在读取目标…')} /> : null}
      {!loading && !goals.length && !error ? (
        <StatusNotice as="p" tone="neutral" className="sess-goal-empty">
          {interfaceCopy('还没有目标。在输入框发送“/goal 要达成的结果”，或在下方写下目标。')}
        </StatusNotice>
      ) : null}
      {goals.map((goal) => (
        <article key={goal.id} className="sess-goal-card">
          <div className="sess-goal-card-heading">
            <strong>{goal.objective}</strong>
            <span className="sess-goal-status" data-status={goal.status}>
              {goal.status === 'complete' && goal.completion?.kind === 'agent_reported'
                ? interfaceCopy('智能体报告完成')
                : goal.status === 'paused' && goalAttentionText(goal.attention)
                  ? interfaceCopy('等待处理')
                  : statusLabels[goal.status]}
            </span>
          </div>
          <StatusNotice as="p" tone="loading" className="sess-goal-schedule">
            {goal.status === 'active' &&
              (watch?.calendarGoalSchedule(goal.authorization?.calendarDecision?.phase) ??
                (goal.nextWake
                  ? interfaceCopy('下次检查 {{v0}}', {
                      v0: new Date(goal.nextWake).toLocaleString(interfaceLocale())
                    })
                  : null))}
            {goal.status === 'budget_exhausted'
              ? interfaceCopy('预算限制已停止继续推进，目标尚未完成。')
              : null}
          </StatusNotice>
          {goal.status === 'paused' && goalAttentionText(goal.attention) ? (
            <StatusNotice as="p" tone="info" className="sess-goal-attention" role="status">
              {goalAttentionText(goal.attention)}
            </StatusNotice>
          ) : null}
          {watch && (
            <watch.CalendarGoalDetails
              goal={goal}
              sessionId={sessionId}
              userId={userId}
              paused={paused}
              remote={!!remote}
              reload={reload}
            />
          )}
          {goal.status === 'complete' ? <GoalCompletion completion={goal.completion} /> : null}
          {goal.quota ? (
            <dl className="sess-goal-limits">
              <div>
                <dt>
                  {goal.authorization?.calendarWatch ? '最多改期' : interfaceCopy('最多续行')}
                </dt>
                <dd>
                  {goal.quota.maxWakes ?? 1}
                  {interfaceCopy(' 次')}
                </dd>
              </div>
              {goal.quota.maxElapsedMs ? (
                <div>
                  <dt>{interfaceCopy('有效时长')}</dt>
                  <dd>
                    {Math.round(goal.quota.maxElapsedMs / 60_000)}
                    {interfaceCopy(' 分钟')}
                  </dd>
                </div>
              ) : null}
              {goal.quota.maxTokens !== undefined ? (
                <div>
                  <dt>{interfaceCopy('模型 Token 上限')}</dt>
                  <dd>{goal.quota.maxTokens.toLocaleString(interfaceLocale())}</dd>
                </div>
              ) : null}
            </dl>
          ) : null}
          {goal.quota?.maxTokens !== undefined ? (
            <div className="sess-goal-budget" aria-label={interfaceCopy('模型 Token 额度')}>
              {goal.tokenUsage?.status === 'available' ? (
                <>
                  <dl className="sess-goal-limits">
                    <div>
                      <dt>{interfaceCopy('已计入')}</dt>
                      <dd>{goal.tokenUsage.charged.toLocaleString(interfaceLocale())}</dd>
                    </div>
                    <div>
                      <dt>{interfaceCopy('待结算预留')}</dt>
                      <dd>{goal.tokenUsage.reserved.toLocaleString(interfaceLocale())}</dd>
                    </div>
                    <div>
                      <dt>{interfaceCopy('可用额度')}</dt>
                      <dd>{goal.tokenUsage.remaining.toLocaleString(interfaceLocale())}</dd>
                    </div>
                  </dl>
                  {goal.tokenUsage.reserved > 0 ? (
                    <p>{interfaceCopy('预留包含进行中或缺少用量回执的调用，不能当作实际消耗。')}</p>
                  ) : null}
                  <p>{interfaceCopy('下一次调用须有足够的输入与输出预留额度。')}</p>
                </>
              ) : (
                <StatusNotice as="p" tone="warning" role="status">
                  {interfaceCopy('用量暂不可用，请刷新重试。')}
                </StatusNotice>
              )}
            </div>
          ) : null}
          {canWrite && ['active', 'paused', 'budget_exhausted'].includes(goal.status) ? (
            <div className="sess-header-actions">
              {goal.status === 'active' ? (
                <ControlButton
                  htmlType="button"
                  disabled={busy}
                  onClick={() => void control(goal, 'paused')}
                >
                  {interfaceCopy('暂停')}
                </ControlButton>
              ) : goal.status === 'paused' ? (
                <ControlButton
                  htmlType="button"
                  disabled={busy || paused || goal.authorization?.principalId !== userId}
                  onClick={() => void control(goal, 'active')}
                >
                  {watch?.calendarGoalResumeLabel(goal.attention?.reason) ??
                    (goalAttentionText(goal.attention) && goal.quota
                      ? interfaceCopy('重试续行')
                      : interfaceCopy('继续'))}
                </ControlButton>
              ) : null}
              <ControlButton
                htmlType="button"
                disabled={busy}
                onClick={() => void control(goal, 'complete')}
              >
                {interfaceCopy('标记完成')}
              </ControlButton>
              {goal.status !== 'budget_exhausted' ? (
                <ControlButton
                  htmlType="button"
                  disabled={busy}
                  onClick={() => void control(goal, 'stopped')}
                >
                  {interfaceCopy('停止目标')}
                </ControlButton>
              ) : null}
            </div>
          ) : null}
        </article>
      ))}
      {canWrite ? (
        <form
          className="sess-goal-create"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <h2>{interfaceCopy('新目标')}</h2>
          {paused ? (
            <StatusNotice as="p" tone="info" role="status">
              {interfaceCopy('会话已暂停，继续会话后可开启目标。')}
            </StatusNotice>
          ) : null}
          {watch && (
            <watch.CalendarGoalFields
              sessionId={sessionId}
              available={canWatch}
              disabled={busy || !!pending.current}
              bindings={bindings}
              setBindings={setBindings}
              validMinutes={validMinutes}
              setValidMinutes={setValidMinutes}
              intervalMinutes={intervalMinutes}
              setIntervalMinutes={setIntervalMinutes}
            />
          )}
          {bindings === null && (
            <label>
              {interfaceCopy('目标内容')}
              <MultilineInput
                autoSize={{ minRows: 2, maxRows: 6 }}
                required
                value={objective}
                maxLength={20_000}
                disabled={busy || Boolean(pending.current)}
                onChange={(event) => setObjective(event.target.value)}
              />
            </label>
          )}
          {bindings === null && (
            <div className="sess-goal-review">
              <Checkbox
                checked={review}
                disabled={busy || !!pending.current}
                onChange={(event) => setReview(event.target.checked)}
              >
                {interfaceCopy('完成前独立复核')}
              </Checkbox>
              <p className="sess-goal-help">
                {interfaceCopy(
                  '会话模型将单独核对结果和证据。每轮最多复核两次，允许一次返工，额外消耗模型额度。'
                )}
              </p>
            </div>
          )}
          <p className="sess-goal-help">
            {interfaceCopy(
              localMobile
                ? '请保持 KeeCo 在前台运行。离开应用后，目标可能暂停。你可以随时暂停或停止目标。'
                : bindings !== null
                  ? '宿主运行时按间隔核对。出现冲突时由你选择，最多可委托一次改期，执行前须审批。'
                  : '目标会持续推进，直到结果达成并验证。需要你回答或缺少条件时会暂停，处理后自动继续；可随时暂停或停止。'
            )}
          </p>
          <ControlButton
            type="primary"
            htmlType="submit"
            disabled={
              busy || paused || (bindings === null ? !objective.trim() : bindings.length !== 2)
            }
          >
            {pending.current
              ? interfaceCopy(pending.current.quota ? '重试原配置' : '重试')
              : interfaceCopy('开启目标')}
          </ControlButton>
        </form>
      ) : null}
      {error ? (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
    </section>
  );
}

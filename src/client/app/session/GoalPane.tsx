import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ChoiceInput } from '@keeco/components/basic/SpecialFields';
import { GoalCalendarDecision } from './GoalCalendarDecision';
import { GoalCalendarBindings } from './GoalCalendarBindings';
import { sessionGoalCalendarWatchSchema, type SessionGoalCalendarWatch } from '@keeco/contracts';
import { useRemoteSession, useSessionApi } from './SessionAccess';
import { CompanionGoalCloud } from '../settings/CompanionGoalCloud';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { MultilineInput, TextInput } from '@keeco/components/basic/TextFields';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '@keeco/shared/auth';
import { ApiError } from '@keeco/shared/api';
import type { CreateSessionGoalRequest } from './sessionApi';
import type { SessionGoalView } from './types';
import './GoalPane.css';
import { GoalCompletion } from './GoalCompletion';
import { goalStatusLabels as statusLabels, goalAttentionText } from './goalPresentation';

interface GoalPaneProps {
  sessionId: string;
  role: string | null;
  revision: number;
  paused: boolean;
  companion?: boolean;
  /** The session only runs goals that carry an explicit budget, such as a companion session. */
  budgeted?: boolean;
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
export default function GoalPane(props: GoalPaneProps) {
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
  companion,
  budgeted = false,
  heading = true
}: GoalPaneProps & { userId: string | undefined }) {
  const { controlSessionGoal, createSessionDraft, createSessionGoal, listSessionGoals } =
    useSessionApi();

  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const fixedBudget = companion === true || budgeted;
  const [goals, setGoals] = useState<SessionGoalView[]>([]);
  const remote = useRemoteSession();
  const [watchAvailable, setWatchAvailable] = useState(false);
  const [bindings, setBindings] = useState<SessionGoalCalendarWatch[number][] | null>(null);
  const [objective, setObjective] = useState('');
  const [maxWakes, setMaxWakes] = useState(3);
  const [intervalMinutes, setIntervalMinutes] = useState(10);
  const [validMinutes, setValidMinutes] = useState(60);
  const [maxTokens, setMaxTokens] = useState('');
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
          setBindings(pending.current.calendarWatch ?? null);
          const quota = pending.current.quota;
          if (quota) {
            setMaxWakes(quota.maxWakes);
            setValidMinutes((quota.maxElapsedMs ?? 3_600_000) / 60_000);
            setIntervalMinutes(
              (pending.current.continuationPolicy?.intervalMs ?? 600_000) / 60_000
            );
            setMaxTokens(quota.maxTokens === undefined ? '' : String(quota.maxTokens));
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

  const create = async () => {
    const watching = bindings !== null;
    const withBudget = fixedBudget || watching;
    if (lock.current || !canWrite || paused || (!watching && !objective.trim())) return;
    const watch = sessionGoalCalendarWatchSchema.safeParse(bindings);
    if (
      watching &&
      (!watch.success || !watchAvailable || remote || fixedBudget || role !== 'owner')
    ) {
      setError('请选择两项不同的会议待办及本机日程。');
      return;
    }
    if (
      !pending.current &&
      withBudget &&
      ((!watching && !validLimit(maxWakes, 1000)) ||
        !validLimit(validMinutes, 43200) ||
        !validLimit(intervalMinutes, 1440) ||
        (!watching && maxTokens.trim() && !validLimit(Number(maxTokens), 1_000_000_000)))
    ) {
      setError('请填写范围内的整数预算；Token 上限可以留空。');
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
        objective: watching ? '跟进会议待办的日程冲突' : objective.trim(),
        ...(watch.success ? { calendarWatch: watch.data } : {}),
        nextWake: new Date().toISOString(),
        ...(withBudget
          ? {
              quota: {
                maxWakes: watching ? 1 : maxWakes,
                maxElapsedMs: validMinutes * 60_000,
                ...(!watching && maxTokens.trim() ? { maxTokens: Number(maxTokens) } : {})
              },
              continuationPolicy: {
                intervalMs: intervalMinutes * 60_000,
                ...(watching ? {} : { maxWakes })
              }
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
  useEffect(() => {
    if (!companion) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible' && !lock.current)
        void reload().catch(() => setError('无法刷新目标状态。'));
    }, 5000);
    return () => window.clearInterval(timer);
  }, [companion, reload]);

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

  const naturalForm = !fixedBudget && bindings === null;
  return (
    <section
      className="sess-goal-pane"
      aria-label={interfaceCopy(fixedBudget ? '目标续行' : '目标')}
    >
      <header className="sess-goal-heading">
        <div>{heading && <h2>{interfaceCopy(fixedBudget ? '持续目标' : '目标')}</h2>}</div>
        <ControlButton
          htmlType="button"
          disabled={busy || loading}
          onClick={() => void reload(true).catch(() => setError('无法刷新目标状态。'))}
        >
          {interfaceCopy('刷新状态')}
        </ControlButton>
      </header>
      {loading ? (
        <StatusNotice as="p" tone="loading" role="status">
          {interfaceCopy('正在读取目标…')}
        </StatusNotice>
      ) : null}
      {!loading && !goals.length && !error ? (
        <StatusNotice as="p" tone="neutral" className="sess-goal-empty">
          {interfaceCopy(
            fixedBudget
              ? '还没有持续目标。写下结果要求，再设置续行预算。'
              : '还没有目标。在输入框发送“/goal 要达成的结果”，或在下方写下目标。'
          )}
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
            {goal.status === 'active' && goal.authorization?.calendarDecision?.phase === 'admitted'
              ? '改期正在执行，等候执行回执。'
              : goal.status === 'active' &&
                  goal.authorization?.calendarDecision?.phase === 'pending'
                ? '已收到改期选择，等待执行。'
                : goal.status === 'active' && goal.nextWake
                  ? interfaceCopy('下次检查 {{v0}}', {
                      v0: new Date(goal.nextWake).toLocaleString(interfaceLocale())
                    })
                  : null}
            {goal.status === 'budget_exhausted'
              ? interfaceCopy('预算限制已停止继续推进，目标尚未完成。')
              : null}
          </StatusNotice>
          {goal.status === 'paused' && goalAttentionText(goal.attention) ? (
            <StatusNotice as="p" tone="info" className="sess-goal-attention" role="status">
              {goalAttentionText(goal.attention)}
            </StatusNotice>
          ) : null}
          {!remote &&
            goal.attention?.reason === 'calendar_conflict' &&
            goal.authorization?.calendarWatch?.map(({ eventId }, index) => (
              <a key={eventId} href={'/session/agenda?agendaEvent=' + encodeURIComponent(eventId)}>
                查看第{index + 1}项日程
              </a>
            ))}
          {!remote &&
            !paused &&
            goal.status === 'paused' &&
            goal.attention?.reason === 'calendar_conflict' &&
            goal.authorization?.principalId === userId &&
            goal.authorization?.calendarWatch && (
              <GoalCalendarDecision
                key={goal.id + ':' + goal.revision}
                sessionId={sessionId}
                goalId={goal.id}
                revision={goal.revision}
                bindings={goal.authorization.calendarWatch}
                refresh={reload}
              />
            )}
          {goal.authorization?.calendarDecision?.phase === 'applied' && (
            <StatusNotice as="p" tone="info" role="status">
              所选日程已改期。
            </StatusNotice>
          )}
          {goal.status === 'complete' ? <GoalCompletion completion={goal.completion} /> : null}
          {companion && canWrite && (
            <CompanionGoalCloud goal={goal} sessionId={sessionId} onMoved={() => reload()} />
          )}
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
                  {goal.attention?.reason === 'calendar_conflict'
                    ? '保留时段，继续观察'
                    : goal.attention?.reason === 'calendar_change_unconfirmed'
                      ? '重新核对日程'
                      : goalAttentionText(goal.attention) && goal.quota
                        ? interfaceCopy('重试续行')
                        : interfaceCopy('继续')}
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
              {interfaceCopy(
                companion
                  ? '保存并启用持续推进后可开启目标。'
                  : '会话已暂停，继续会话后可开启目标。'
              )}
            </StatusNotice>
          ) : null}
          {watchAvailable && !remote && !fixedBudget && role === 'owner' && (
            <ChoiceInput
              type="checkbox"
              checked={bindings !== null}
              disabled={busy || !!pending.current}
              onChange={(event) => setBindings(event.target.checked ? [] : null)}
            >
              跟进会议待办的日程冲突
            </ChoiceInput>
          )}
          {bindings !== null ? (
            <GoalCalendarBindings
              sessionId={sessionId}
              value={bindings}
              onChange={setBindings}
              disabled={busy || !!pending.current}
            />
          ) : (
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
          {naturalForm ? null : (
            <div className="sess-goal-fields">
              {bindings === null && (
                <label>
                  {interfaceCopy('最多续行次数')}
                  <TextInput
                    type="number"
                    required
                    step={1}
                    min={1}
                    max={1000}
                    value={maxWakes}
                    disabled={busy || Boolean(pending.current)}
                    onChange={(event) => setMaxWakes(Number(event.target.value))}
                  />
                </label>
              )}
              <label>
                {interfaceCopy('续行有效时长（分钟，含暂停）')}
                <TextInput
                  type="number"
                  required
                  step={1}
                  min={1}
                  max={43200}
                  value={validMinutes}
                  disabled={busy || Boolean(pending.current)}
                  onChange={(event) => setValidMinutes(Number(event.target.value))}
                />
              </label>
              <label>
                {interfaceCopy('间隔（分钟）')}
                <TextInput
                  type="number"
                  required
                  step={1}
                  min={1}
                  max={1440}
                  value={intervalMinutes}
                  disabled={busy || Boolean(pending.current)}
                  onChange={(event) => setIntervalMinutes(Number(event.target.value))}
                />
              </label>
              {bindings === null && (
                <label>
                  {interfaceCopy('模型 Token 上限（可选）')}
                  <TextInput
                    type="number"
                    min={1}
                    max={1_000_000_000}
                    step={1}
                    placeholder={interfaceCopy('不额外限制')}
                    value={maxTokens}
                    disabled={busy || Boolean(pending.current)}
                    onChange={(event) => setMaxTokens(event.target.value)}
                  />
                </label>
              )}
            </div>
          )}
          <p className="sess-goal-help">
            {interfaceCopy(
              bindings !== null
                ? '宿主运行时按间隔核对。出现冲突时由你选择，最多可委托一次改期，执行前须审批。'
                : naturalForm
                  ? '目标会持续推进，直到结果达成并验证。需要你回答或缺少条件时会暂停，处理后自动继续；可随时暂停或停止。'
                  : '时长包含暂停，到期后不再发起续行；已开始的任务仍可结束。Token 上限用于 KeeCo 管理的模型调用，不包含外部智能体的自有调用。'
            )}
          </p>
          <ControlButton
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

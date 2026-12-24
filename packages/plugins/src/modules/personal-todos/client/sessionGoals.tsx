import {
  sessionGoalCalendarWatchSchema,
  type SessionGoalAttention,
  type SessionGoalCalendarWatch
} from '@keeco/contracts';
import { ChoiceInput } from '@keeco/components/basic/SpecialFields';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { TextInput } from '@keeco/components/basic/TextFields';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { GoalCalendarDecision } from './GoalCalendarDecision';
import { GoalCalendarBindings } from './GoalCalendarBindings';

export const calendarGoalAttention = {
  calendar_watch_authority_changed: '会话授权已变更。请核对日程后重新启用观察。',
  calendar_change_unconfirmed: '这次改期尚无成功回执。请查看原日程，再决定是否继续跟进。',
  calendar_conflict: '两项待办关联的日程时间重叠。请查看日程，处理后可继续跟进。',
  calendar_watch_unavailable: '无法读取所选待办或日程。请检查关联和读取权限后再继续。'
};

export function calendarGoalResumeLabel(reason: SessionGoalAttention['reason'] | undefined) {
  if (reason === 'calendar_conflict') return '保留时段，继续观察';
  if (reason === 'calendar_change_unconfirmed') return '重新核对日程';
}

export function calendarGoalSchedule(phase?: string) {
  if (phase === 'admitted') return '改期正在执行，等候执行回执。';
  if (phase === 'pending') return '已收到改期选择，等待执行。';
}

export function CalendarGoalDetails({
  goal,
  userId,
  sessionId,
  remote,
  paused,
  reload
}: {
  goal: {
    id: string;
    status: string;
    revision: number;
    attention?: SessionGoalAttention | null;
    authorization?: {
      principalId: string;
      calendarWatch?: SessionGoalCalendarWatch;
      calendarDecision?: { phase: string };
    } | null;
  };
  sessionId: string;
  userId: string | undefined;
  paused: boolean;
  remote: boolean;
  reload(): Promise<void>;
}) {
  return (
    <>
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
    </>
  );
}

export type CalendarBindings = SessionGoalCalendarWatch[number][];
const objective = '跟进会议待办的日程冲突';

export function calendarGoalPlan(
  bindings: CalendarBindings,
  available: boolean,
  validMinutes: number,
  intervalMinutes: number
) {
  const watch = sessionGoalCalendarWatchSchema.safeParse(bindings);
  if (!available || !watch.success) return { error: '请选择两项不同的会议待办及本机日程。' };
  if (
    !Number.isSafeInteger(validMinutes) ||
    validMinutes < 1 ||
    validMinutes > 43200 ||
    !Number.isSafeInteger(intervalMinutes) ||
    intervalMinutes < 1 ||
    intervalMinutes > 1440
  ) {
    return { error: '请填写范围内的整数预算；Token 上限可以留空。' };
  }
  return {
    plan: {
      objective,
      calendarWatch: watch.data,
      quota: { maxWakes: 1, maxElapsedMs: validMinutes * 60_000 },
      continuationPolicy: { intervalMs: intervalMinutes * 60_000 }
    }
  };
}

export function CalendarGoalFields({
  sessionId,
  available,
  disabled,
  bindings,
  setBindings,
  validMinutes,
  setValidMinutes,
  intervalMinutes,
  setIntervalMinutes
}: {
  sessionId: string;
  available: boolean;
  disabled: boolean;
  bindings: CalendarBindings | null;
  setBindings(value: CalendarBindings | null): void;
  validMinutes: number;
  setValidMinutes(value: number): void;
  intervalMinutes: number;
  setIntervalMinutes(value: number): void;
}) {
  return (
    <>
      {available && (
        <ChoiceInput
          type="checkbox"
          checked={bindings !== null}
          disabled={disabled}
          onChange={(event) => setBindings(event.target.checked ? [] : null)}
        >
          {objective}
        </ChoiceInput>
      )}
      {bindings !== null && (
        <GoalCalendarBindings
          sessionId={sessionId}
          value={bindings}
          onChange={setBindings}
          disabled={disabled}
        />
      )}
      {bindings !== null && (
        <div className="sess-goal-fields">
          <label>
            {interfaceCopy('续行有效时长（分钟，含暂停）')}
            <TextInput
              type="number"
              required
              step={1}
              min={1}
              max={43200}
              value={validMinutes}
              disabled={disabled}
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
              disabled={disabled}
              onChange={(event) => setIntervalMinutes(Number(event.target.value))}
            />
          </label>
        </div>
      )}
    </>
  );
}

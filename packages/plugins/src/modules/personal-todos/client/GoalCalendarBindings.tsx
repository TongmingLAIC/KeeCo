import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ChoiceInput } from '@keeco/components/basic/SpecialFields';
import { useEffect, useState } from 'react';
import { Button } from '@keeco/components/basic/Controls';
import { listLinkedPersonalTodos } from './api/personalTodoLinks';
import type { SessionGoalCalendarWatch } from '@keeco/contracts';

type Binding = SessionGoalCalendarWatch[number];

export function GoalCalendarBindings({
  sessionId,
  value,
  onChange,
  disabled
}: {
  sessionId: string;
  value: Binding[];
  onChange(value: Binding[]): void;
  disabled: boolean;
}) {
  const [choices, setChoices] = useState<(Binding & { label: string })[]>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    setChoices(undefined);
    void listLinkedPersonalTodos('session', sessionId, controller.signal).then(
      ({ todos }) => {
        if (!controller.signal.aborted)
          setChoices(
            todos
              .filter(
                (todo) =>
                  todo.meetingAction?.sessionId === sessionId &&
                  !todo.completed &&
                  todo.details?.status !== 'cancelled'
              )
              .flatMap((todo) =>
                (todo.details?.links ?? [])
                  .filter((link) => link.kind === 'calendar')
                  .map((link) => ({
                    todoId: todo.id,
                    eventId: link.target,
                    label: todo.title + ' · ' + link.label
                  }))
              )
          );
      },
      () => {
        if (!controller.signal.aborted) setFailed(true);
      }
    );
    return () => controller.abort();
  }, [sessionId, attempt]);
  if (failed)
    return (
      <StatusNotice as="p" tone="warning" role="alert">
        暂时无法读取会议待办。
        <Button htmlType="button" onClick={() => setAttempt((n) => n + 1)}>
          重试
        </Button>
      </StatusNotice>
    );
  if (!choices) return <ContentState busy title={'正在读取关联日程'} />;
  if (!choices.length) return <p>这次会议还没有已关联日程的待办。</p>;
  return (
    <fieldset disabled={disabled}>
      <legend>选择两项待办及各自的本机日程</legend>
      {choices.map(({ label, todoId, eventId }) => {
        const checked = value.some((v) => v.todoId === todoId && v.eventId === eventId);
        return (
          <ChoiceInput
            key={todoId + ':' + eventId}
            type="checkbox"
            checked={checked}
            disabled={
              !checked &&
              (value.length >= 2 || value.some((v) => v.todoId === todoId || v.eventId === eventId))
            }
            onChange={() =>
              onChange(
                checked ? value.filter((v) => v.todoId !== todoId) : [...value, { todoId, eventId }]
              )
            }
          >
            {label}
          </ChoiceInput>
        );
      })}
    </fieldset>
  );
}

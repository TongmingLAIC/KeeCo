import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@keeco/components/basic/Controls';
import { listLinkedPersonalTodos } from '@keeco/plugins/todos/client/api/personalTodoLinks';
import { apiCommand } from '@keeco/shared/api';
import { todoDate } from '@keeco/contracts';
import type { PersonalTodo, SessionMeeting } from '@keeco/contracts';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';

/** One authorized backlink read per visible meeting, shared by all its action rows. */
export function useMeetingTodos(sessionId?: string) {
  const [result, setResult] = useState<{ sessionId: string; todos: PersonalTodo[] | null }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    void listLinkedPersonalTodos('session', sessionId, controller.signal).then(
      ({ todos }) => {
        if (!controller.signal.aborted) setResult({ sessionId, todos });
      },
      () => {
        if (!controller.signal.aborted) setResult({ sessionId, todos: null });
      }
    );
    const onFocus = () => setAttempt((previous) => previous + 1);
    window.addEventListener('focus', onFocus);
    return () => {
      controller.abort();
      window.removeEventListener('focus', onFocus);
    };
  }, [sessionId, attempt]);
  return {
    todos: result?.sessionId === sessionId ? (result?.todos ?? undefined) : undefined,
    failed: !!sessionId && result?.sessionId === sessionId && result.todos === null,
    refresh: () => setAttempt((previous) => previous + 1),
    confirmed: (todo: PersonalTodo) => {
      if (!sessionId) return;
      setResult((current) => ({
        sessionId,
        todos: [
          ...(current?.sessionId === sessionId ? (current.todos ?? []) : []).filter(
            (entry) => entry.id !== todo.id
          ),
          todo
        ]
      }));
      setAttempt((previous) => previous + 1);
    }
  };
}

export function MeetingActionTodo({
  meeting,
  index,
  linked,
  confirmed,
  refresh
}: {
  meeting: SessionMeeting;
  index: number;
  linked?: PersonalTodo[];
  confirmed: (todo: PersonalTodo) => void;
  refresh: () => void;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const origins = meeting.actionOrigins?.[index] ?? [{ revision: meeting.revision, index }];
  const todos = (linked ?? []).filter((todo) => {
    const source = todo.meetingAction;
    return (
      source?.meetingId === meeting.id &&
      source.sessionId === meeting.sessionId &&
      origins.some(
        (origin) => origin.revision === source.originRevision && origin.index === source.originIndex
      )
    );
  });
  if (todos.length)
    return (
      <div>
        {todos.map((todo) => (
          <p key={todo.id}>
            <a
              aria-label={`查看待办 ${todo.title}`}
              href={'/?homeView=todos&todoId=' + encodeURIComponent(todo.id)}
            >
              {todos.length > 1 || todo.title !== meeting.digest?.actions[index]?.text
                ? todo.title
                : '查看待办'}{' '}
              ·{' '}
              {todo.completed
                ? '已完成'
                : todo.details?.status === 'cancelled'
                  ? '已取消'
                  : todo.details?.status === 'in-progress'
                    ? '进行中'
                    : '未开始'}
            </a>
            {todo.details?.due && (
              <span> · 截止 {todoDate(todo.details.due, todo.details.timeZone)}</span>
            )}
          </p>
        ))}
      </div>
    );
  // The current native todo.create bridge only accepts a personalTodoCreateSchema payload.
  if (!hostCapability('meetingTodos')) return null;
  if (origins.length > 1) return <span>已合并多项承诺，请核对原待办</span>;
  async function create() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const { todo } = await apiCommand<{ todo: PersonalTodo }>('/api/v1/personal-todos', {
        fromMeeting: {
          sessionId: meeting.sessionId,
          meetingId: meeting.id,
          revision: meeting.revision,
          index
        }
      });
      confirmed(todo);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '创建失败，请重试。');
      refresh();
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <div>
      <Button type="text" disabled={busy} onClick={() => void create()}>
        {busy ? '正在创建' : '加入我的待办'}
      </Button>
      {error && (
        <StatusNotice as="span" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
    </div>
  );
}

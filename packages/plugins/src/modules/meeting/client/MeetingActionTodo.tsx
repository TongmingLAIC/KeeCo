import { useEffect, useRef, useState } from 'react';
import { Button, DateTimePicker, Input, Modal, StatusNotice } from '@keeco/components/basic';
import { listLinkedPersonalTodos } from '@keeco/shared/pluginUI/todoLinks';
import { apiCommand } from '@keeco/shared/api';
import { todoDate } from '@keeco/contracts';
import type {
  MeetingActionSelection,
  MeetingDigest,
  PersonalTodo,
  SessionMeeting
} from '@keeco/contracts';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import './MeetingActionTodo.css';

/** One authorized backlink read per visible meeting, shared by all its action rows. */
export function useMeetingTodos(sessionId?: string) {
  const [result, setResult] = useState<{ sessionId: string; todos: PersonalTodo[] | null }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!sessionId || !listLinkedPersonalTodos) return;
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
  useInterfaceLanguage();
  const [preview, setPreview] = useState(false);
  if (!listLinkedPersonalTodos) return null;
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
  const point = meeting.digest?.actions[index];
  if (!point) return null;
  return (
    <div>
      <Button type="text" onClick={() => setPreview(true)}>
        {interfaceCopy('加入我的待办')}
      </Button>
      {preview && (
        <MeetingTodoPreview
          point={point}
          fromMeeting={{
            sessionId: meeting.sessionId,
            meetingId: meeting.id,
            revision: meeting.revision,
            index
          }}
          confirmed={confirmed}
          refresh={refresh}
          close={() => setPreview(false)}
        />
      )}
    </div>
  );
}

function MeetingTodoPreview({
  point,
  fromMeeting,
  confirmed,
  refresh,
  close
}: {
  point: MeetingDigest['actions'][number];
  fromMeeting: MeetingActionSelection;
  confirmed: (todo: PersonalTodo) => void;
  refresh: () => void;
  close: () => void;
}) {
  const initialTitle = point.text
    .trim()
    .slice(0, 500)
    .replace(/[\uD800-\uDBFF]$/, '');
  const [title, setTitle] = useState(initialTitle);
  const [acceptance, setAcceptance] = useState('');
  const [date, setDate] = useState('');
  const [validDate, setValidDate] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const ready = !!title.trim() && validDate;
  async function create() {
    if (!ready || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const { todo } = await apiCommand<{ todo: PersonalTodo }>('/api/v1/personal-todos', {
        fromMeeting,
        ...(title.trim() !== initialTitle && { title: title.trim() }),
        ...(acceptance.trim() && { acceptance: acceptance.trim() }),
        ...(date && {
          confirmedDue: { date, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
        })
      });
      confirmed(todo);
      close();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : interfaceCopy('创建失败，请重试。'));
      refresh();
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <Modal
      open
      title={interfaceCopy('加入我的待办')}
      overlaySize="form"
      mask={{ closable: false }}
      onCancel={() => !busy && close()}
      onOk={() => void create()}
      confirmLoading={busy}
      okText={interfaceCopy('确认加入')}
      okButtonProps={{ disabled: !ready || busy }}
      cancelButtonProps={{ disabled: busy }}
    >
      <div className="meeting-todo-preview">
        <section>
          <strong>
            {interfaceCopy('会议行动项 · 转写 {{sources}}', { sources: point.sources.join('、') })}
          </strong>
          <p>{point.text}</p>
          <div>
            <span>
              {interfaceCopy('负责人')} · {point.owner || interfaceCopy('待确认')}
            </span>
            <span>
              {interfaceCopy('会议期限')} · {point.due || interfaceCopy('待确认')}
            </span>
          </div>
        </section>
        <label>
          {interfaceCopy('待办名称')}
          <Input
            autoFocus
            required
            maxLength={500}
            value={title}
            disabled={busy}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <label>
          {interfaceCopy('我的截止日期（可选）')}
          <DateTimePicker
            aria-label={interfaceCopy('我的截止日期（可选）')}
            dateOnly
            value={date}
            onValidityChange={setValidDate}
            onChange={setDate}
            disabled={busy}
          />
        </label>
        <label>
          {interfaceCopy('验收目标（可选）')}
          <Input.TextArea
            rows={2}
            maxLength={500}
            value={acceptance}
            onChange={(e) => setAcceptance(e.target.value)}
            disabled={busy}
            placeholder={interfaceCopy('填写后将作为一条可勾选的子待办保存。')}
          />
        </label>
        <p>
          {interfaceCopy(
            '会议记录的负责人和期限仅供参考。加入后仅自己可见，不会通知他人或替他人承诺。'
          )}
        </p>
        {error && (
          <StatusNotice as="div" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
      </div>
    </Modal>
  );
}

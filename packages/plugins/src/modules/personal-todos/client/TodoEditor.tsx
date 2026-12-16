import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import type { ReactNode } from 'react';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { TodoMemberPicker, type TodoMember } from './TodoSharing';
import { useTodoApi, type TodoItemFailure } from './TodoApi';
import { useEffect, useRef, useState } from 'react';
import { useQueryClient, useQuery } from '@tanstack/react-query';
import {
  emptyTodoDetails,
  personalTodoCreateSchema,
  todoWallTime,
  todoWallToInstant,
  type PersonalTodo,
  type TodoDetails,
  type TodoTime
} from '@keeco/contracts';
import {
  Button,
  Checkbox,
  Input,
  Select,
  Modal,
  InputNumber,
  DateTimePicker
} from '@keeco/components/basic';
import { createClientIdempotencyKey, ApiError } from '@keeco/shared/api';
import { TodoLinksEditor, TodoPeople, TodoProject } from './TodoLinks';
import { detailsOf, todoPriorities, todoStates } from './model';
import { mergeTodoEdits, todoFieldLabels, type TodoEditValue, type TodoMergeField } from './merge';

function EditorSection({
  mobile,
  title,
  summary,
  children
}: {
  mobile: boolean;
  title: string;
  summary: string;
  children: ReactNode;
}) {
  if (!mobile) return children;
  return (
    <Disclosure className="mobile-todo-disclosure">
      <Disclosure.Summary>
        <span className="mobile-todo-disclosure-label">
          <span>{interfaceCopy(title)}</span>
          <strong>{summary}</strong>
        </span>
      </Disclosure.Summary>
      <div>{children}</div>
    </Disclosure>
  );
}

type Draft = {
  title: string;
  members?: TodoMember[];
  details: TodoDetails;
  revision?: number;
  base?: TodoEditValue;
  review?: { latest: PersonalTodo; fields: TodoMergeField[] };
  creation?: {
    title: string;
    details: TodoDetails;
    commandKey: string;
    members?: { accountId: string; role: string; organizationId: string | null }[];
  };
};
export function TodoEditor({
  identity,
  todo,
  initialTitle = '',
  onClose,
  onFailure,
  onSaved
}: {
  identity: string;
  todo?: PersonalTodo;
  initialTitle?: string;
  onClose: () => void;
  onFailure: TodoItemFailure;
  onSaved: (todo: PersonalTodo) => void;
}) {
  const mobile = useMobileForm();
  const { get: apiGet, command: apiCommand, remote } = useTodoApi();
  const capability = useQuery({
    queryKey: ['todo-capabilities', identity],
    queryFn: () =>
      apiGet<{
        reminders: 'in-app' | 'unavailable';
        assignment: boolean;
        systemReminderStatus?: string;
        systemReminderPrecision?: string;
        systemReminderDelivery?: { status: string; remaining?: number };
      }>('/api/v1/personal-todos/capabilities'),
    retry: false
  });
  const client = useQueryClient(),
    key = ['todo-editor-draft', identity, todo?.id ?? 'new'];
  const initial = useRef<Draft>(
    client.getQueryData<Draft>(key) ?? {
      title: todo?.title ?? initialTitle,
      details: todo
        ? detailsOf(todo)
        : emptyTodoDetails(Intl.DateTimeFormat().resolvedOptions().timeZone),
      revision: todo?.revision,
      base: todo ? { title: todo.title, details: detailsOf(todo) } : undefined
    }
  );
  const [draft, setDraft] = useState(initial.current),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [conflict, setConflict] = useState(false),
    [confirmClose, setConfirmClose] = useState(false);
  const errorMessage = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (error) errorMessage.current?.scrollIntoView?.({ block: 'center' });
  }, [error]);
  const [mergeReview, setMergeReview] = useState(initial.current.review);
  const pending = useRef(false),
    [repeatScope, setRepeatScope] = useState<'this' | 'future'>('future');
  useEffect(() => {
    client.setQueryData(key, { ...draft, review: mergeReview });
  }, [draft, mergeReview, client, identity, todo?.id]);
  const details = draft.details,
    disabled = busy || !!draft.creation || !!mergeReview?.fields.length;
  const patch = (changes: Partial<TodoDetails>) =>
    setDraft((d) => ({ ...d, details: { ...d.details, ...changes } }));
  function timeValue(value: TodoTime | null) {
    return !value
      ? ''
      : value.kind === 'date'
        ? value.value
        : todoWallTime(value.value, details.timeZone);
  }
  const allDay = details.due?.kind === 'date' || details.start?.kind === 'date';
  const [dateOnly, setDateOnly] = useState(allDay);
  const [invalidTimes, setInvalidTimes] = useState<
    Partial<Record<'start' | 'due' | 'until', boolean>>
  >({});
  function changeTime(field: 'start' | 'due', value: string) {
    if (!value) {
      patch({ [field]: null });
      return;
    }
    const instant = dateOnly ? null : todoWallToInstant(value, details.timeZone);
    if (!dateOnly && !instant) {
      setError('此时间在所选时区不存在，请调整时间。');
      return;
    }
    setError('');
    patch({ [field]: dateOnly ? { kind: 'date', value } : { kind: 'instant', value: instant! } });
  }
  async function save() {
    if (pending.current || conflict || mergeReview?.fields.length) return;
    setError('');
    setConflict(false);
    if (invalidTimes.start || invalidTimes.due || (details.recurrence && invalidTimes.until)) {
      setError(interfaceCopy('请先修正标记的日期或时间。'));
      return;
    }
    const parsed = personalTodoCreateSchema.safeParse({
      title: draft.title,
      details,
      commandKey: draft.creation?.commandKey ?? 'validation'
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      setError(
        issue?.code === 'custom'
          ? issue.message
          : !draft.title.trim()
            ? '请填写待办名称。'
            : '请检查字段长度、日期和子待办名称。'
      );
      return;
    }
    pending.current = true;
    setBusy(true);
    try {
      const payload = todo
        ? {
            title: draft.title.trim(),
            details,
            completed: details.status === 'completed',
            expectedRevision: draft.revision!,
            repeatScope
          }
        : (draft.creation ?? {
            title: draft.title.trim(),
            details,
            commandKey: createClientIdempotencyKey('todo'),
            ...(capability.data?.assignment && draft.members?.length
              ? {
                  members: draft.members.map(({ accountId, role, organizationId }) => ({
                    accountId,
                    role,
                    organizationId
                  }))
                }
              : {})
          });
      if (!todo) setDraft((d) => ({ ...d, creation: payload as Draft['creation'] }));
      const { todo: saved } = await apiCommand<{ todo: PersonalTodo }>(
        '/api/v1/personal-todos' + (todo ? '/' + todo.id : ''),
        payload
      );
      client.removeQueries({ queryKey: key, exact: true });
      onSaved(saved);
    } catch (e) {
      if (todo) await onFailure(todo.id, e);
      setError(e instanceof Error ? e.message : '保存失败，已保留输入。');
      setConflict(e instanceof ApiError && e.status === 409);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  function close() {
    if (busy) return;
    if (
      JSON.stringify({ title: draft.title, details: draft.details }) !==
        JSON.stringify({
          title: todo?.title ?? initialTitle,
          details: todo ? detailsOf(todo) : initial.current.details
        }) ||
      draft.creation ||
      draft.members?.length
    )
      setConfirmClose(true);
    else onClose();
  }
  const title = interfaceCopy(todo ? '编辑待办' : '新增待办');
  const actions = (
    <>
      <Button disabled={busy} onClick={close}>
        取消
      </Button>
      <Button
        type="primary"
        loading={busy}
        disabled={conflict || !!mergeReview?.fields.length}
        onClick={() => void save()}
      >
        {draft.creation ? '重试原内容' : todo ? '保存' : '创建待办'}
      </Button>
    </>
  );
  const startField = (
    <label>
      开始时间
      <DateTimePicker
        aria-label="开始时间"
        dateOnly={dateOnly}
        onValidityChange={(valid) => setInvalidTimes((current) => ({ ...current, start: !valid }))}
        value={timeValue(details.start)}
        disabled={disabled}
        onChange={(value) => changeTime('start', value)}
      />
    </label>
  );
  const peopleFields = (
    <>
      {' '}
      <div className="keeco-todo-meta-row">
        <Checkbox
          checked={dateOnly}
          disabled={disabled}
          onChange={(e) => {
            const next = e.target.checked;
            setDateOnly(next);
            const convert = (t: TodoTime | null): TodoTime | null =>
              !t
                ? null
                : next
                  ? { kind: 'date', value: timeValue(t).slice(0, 10) }
                  : {
                      kind: 'instant',
                      value: todoWallToInstant(t.value + 'T09:00', details.timeZone)!
                    };
            patch({ start: convert(details.start), due: convert(details.due) });
          }}
        >
          全天
        </Checkbox>
        <div className="keeco-todo-tz">
          <Select
            aria-label="时区"
            showSearch
            value={details.timeZone}
            disabled={disabled}
            options={[...new Set([details.timeZone, ...Intl.supportedValuesOf('timeZone')])].map(
              (value) => ({ value, label: value })
            )}
            onChange={(timeZone) => patch({ timeZone })}
          />
        </div>
      </div>
      {!todo && capability.data?.assignment ? (
        <TodoMemberPicker
          identity={identity}
          value={draft.members ?? []}
          onChange={(members) => setDraft((d) => ({ ...d, members }))}
          disabled={disabled}
          assigneePlaceholder="我"
          rightField={
            <TodoPeople
              identity={identity}
              value={details.people}
              onChange={(people) => patch({ people })}
              disabled={disabled || remote}
            />
          }
        />
      ) : (
        <div className="keeco-todo-columns">
          <label>
            负责人
            <Input
              readOnly
              value={
                todo?.sharing?.members.find((m) => m.role === 'assignee')?.name ??
                todo?.sharing?.ownerName ??
                '我'
              }
            />
          </label>
          <TodoPeople
            identity={identity}
            value={details.people}
            onChange={(people) => patch({ people })}
            disabled={disabled || remote}
          />
        </div>
      )}
    </>
  );
  const statusField = (
    <label>
      状态
      <Select
        value={details.status}
        disabled={disabled}
        options={Object.entries(todoStates).map(([value, label]) => ({ value, label }))}
        onChange={(status) => patch({ status })}
      />
    </label>
  );
  const projectFields = (
    <div className="keeco-todo-section" aria-label="归属与标签">
      <div className="keeco-todo-columns">
        <TodoProject
          identity={identity}
          value={details.projectId}
          onChange={(projectId) => patch({ projectId })}
          disabled={disabled || remote}
        />
        <label>
          清单
          <Input
            value={details.list}
            maxLength={100}
            disabled={disabled}
            onChange={(e) => patch({ list: e.target.value })}
          />
        </label>
        <label>
          标签
          <Select
            mode="tags"
            value={details.tags}
            disabled={disabled}
            tokenSeparators={[',', '，']}
            onChange={(tags) => patch({ tags })}
          />
        </label>
      </div>
    </div>
  );
  const form = (
    <form
      className="keeco-todo-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <label>
        名称 *
        <Input
          autoFocus={!mobile}
          aria-label="待办名称"
          required
          maxLength={500}
          value={draft.title}
          disabled={disabled}
          onChange={(e) => setDraft({ ...draft, title: e.target.value })}
        />
      </label>
      <label>
        描述
        <Input.TextArea
          aria-label="待办描述"
          rows={mobile ? 3 : 2}
          maxLength={20000}
          value={details.description}
          disabled={disabled}
          onChange={(e) => patch({ description: e.target.value })}
        />
      </label>
      <div className="keeco-todo-columns">
        {!mobile && startField}
        <label>
          截止时间
          <DateTimePicker
            aria-label="截止时间"
            className="mobile-todo-due"
            dateOnly={dateOnly}
            onValidityChange={(valid) =>
              setInvalidTimes((current) => ({ ...current, due: !valid }))
            }
            value={timeValue(details.due)}
            disabled={disabled}
            onChange={(value) => changeTime('due', value)}
          />
        </label>
      </div>
      {!mobile && peopleFields}
      <div className="keeco-todo-columns">
        <label>
          优先级
          <Select
            value={details.priority}
            disabled={disabled}
            options={Object.entries(todoPriorities).map(([value, label]) => ({ value, label }))}
            onChange={(priority) => patch({ priority })}
          />
        </label>
        {!mobile && statusField}
      </div>
      <EditorSection
        mobile={mobile}
        title="提醒与重复"
        summary={
          details.reminders.length
            ? interfaceCopy('{{count}} 个提醒', { count: details.reminders.length })
            : details.recurrence
              ? interfaceCopy('已设置重复')
              : interfaceCopy('设置提醒')
        }
      >
        <div className="keeco-todo-section" aria-label="提醒与重复">
          {capability.data?.systemReminderStatus &&
            capability.data.systemReminderStatus !== 'unavailable' &&
            capability.data.systemReminderStatus !== 'granted' && (
              <div className="keeco-todo-actions">
                <span>
                  {capability.data.systemReminderStatus === 'denied'
                    ? '请在系统设置中允许 KeeCo 发送通知。'
                    : '系统提醒未开启'}
                </span>
                {capability.data.systemReminderStatus !== 'denied' && (
                  <Button
                    disabled={busy}
                    onClick={async () => {
                      try {
                        await apiCommand('/api/v1/personal-todos/reminders/request', {});
                        await capability.refetch();
                      } catch (e) {
                        setError(e instanceof Error ? e.message : '系统提醒授权失败。');
                      }
                    }}
                  >
                    开启系统提醒
                  </Button>
                )}
              </div>
            )}
          {capability.data?.systemReminderPrecision === 'approximate' &&
            details.reminders.length > 0 && (
              <p className="keeco-todo-meta">系统省电限制可能推迟提醒。</p>
            )}
          {capability.data?.systemReminderDelivery?.status === 'failed' && (
            <StatusNotice as="p" tone="error" role="alert">
              系统提醒尚未安排成功，请重新打开应用后重试。
            </StatusNotice>
          )}
          {!!capability.data?.systemReminderDelivery?.remaining && (
            <StatusNotice as="p" tone="info" role="status">
              还有 {capability.data.systemReminderDelivery.remaining}{' '}
              条系统提醒待安排，请保持应用运行或稍后再次打开。
            </StatusNotice>
          )}
          <div className="keeco-todo-columns">
            <label>
              提醒
              <Select
                mode="multiple"
                value={details.reminders}
                disabled={disabled || capability.data?.reminders !== 'in-app'}
                options={[0, 5, 15, 30, 60, 1440, 10080].map((value) => ({
                  value,
                  label:
                    value === 0
                      ? '到期时'
                      : value < 60
                        ? `提前 ${value} 分钟`
                        : value < 1440
                          ? `提前 ${value / 60} 小时`
                          : `提前 ${value / 1440} 天`
                }))}
                onChange={(reminders) => patch({ reminders })}
              />
            </label>
            <label>
              重复
              <Select
                value={details.recurrence?.frequency ?? 'none'}
                disabled={disabled}
                options={[
                  { value: 'none', label: '不重复' },
                  { value: 'daily', label: '每天' },
                  { value: 'workdays', label: '周一至周五' },
                  { value: 'weekly', label: '每周' },
                  { value: 'monthly', label: '每月' }
                ]}
                onChange={(frequency) => {
                  setInvalidTimes((current) => ({ ...current, until: false }));
                  patch({
                    recurrence:
                      frequency === 'none'
                        ? null
                        : ({
                            frequency,
                            interval: 1,
                            weekdays: [],
                            until: null,
                            count: null
                          } as TodoDetails['recurrence'])
                  });
                }}
              />
            </label>
          </div>
          {capability.isError && (
            <StatusNotice as="p" tone="error" role="alert" className="keeco-todo-error">
              提醒能力读取失败。<Button onClick={() => void capability.refetch()}>重试</Button>
            </StatusNotice>
          )}
          {(!!details.reminders.length || capability.data?.reminders === 'unavailable') && (
            <StatusNotice
              as="p"
              tone={capability.data?.reminders === 'in-app' ? 'info' : 'warning'}
              className="keeco-todo-meta"
            >
              {capability.data?.reminders === 'in-app'
                ? '提醒发送到 KeeCo 通知，宿主运行时生效；当前未接入系统通知。'
                : '此设备暂不支持待办提醒。' +
                  (details.reminders.length ? '已保存的提醒设置保留。' : '')}
            </StatusNotice>
          )}
          {details.recurrence && (
            <div className="keeco-todo-columns">
              <label>
                间隔
                <InputNumber
                  min={1}
                  max={365}
                  value={details.recurrence.interval}
                  disabled={disabled}
                  onChange={(interval) =>
                    patch({ recurrence: { ...details.recurrence!, interval: interval ?? 1 } })
                  }
                />
              </label>
              {details.recurrence.frequency === 'weekly' && (
                <label>
                  星期
                  <Select
                    mode="multiple"
                    disabled={disabled}
                    value={details.recurrence.weekdays}
                    options={['日', '一', '二', '三', '四', '五', '六'].map((label, value) => ({
                      value,
                      label: '周' + label
                    }))}
                    onChange={(weekdays) =>
                      patch({ recurrence: { ...details.recurrence!, weekdays } })
                    }
                  />
                </label>
              )}
              <label>
                结束日期
                {/* A new recurrence also clears the picker's uncommitted end-date text. */}
                <DateTimePicker
                  key={details.recurrence.frequency}
                  aria-label="结束日期"
                  dateOnly
                  disabled={disabled}
                  onValidityChange={(valid) =>
                    setInvalidTimes((current) => ({ ...current, until: !valid }))
                  }
                  value={details.recurrence.until ?? ''}
                  onChange={(value) =>
                    patch({ recurrence: { ...details.recurrence!, until: value || null } })
                  }
                />
              </label>
              <label>
                最多次数
                <InputNumber
                  min={1}
                  max={10000}
                  disabled={disabled}
                  placeholder="不限"
                  value={details.recurrence.count}
                  onChange={(count) => patch({ recurrence: { ...details.recurrence!, count } })}
                />
              </label>
              {todo && (
                <label>
                  修改范围
                  <Select
                    value={repeatScope}
                    disabled={disabled}
                    options={[
                      { value: 'this', label: '仅本次' },
                      { value: 'future', label: '本次及后续' }
                    ]}
                    onChange={setRepeatScope}
                  />
                </label>
              )}
            </div>
          )}
        </div>
      </EditorSection>
      {!mobile && projectFields}
      <EditorSection
        mobile={mobile}
        title="子待办"
        summary={
          details.subtasks.length
            ? interfaceCopy('{{count}} 项', { count: details.subtasks.length })
            : interfaceCopy('编辑子待办')
        }
      >
        <section className="keeco-todo-section" aria-label="子待办">
          <header>
            <h3>子待办</h3>
            <span className="keeco-todo-meta">
              {details.subtasks.filter((s) => s.completed).length} / {details.subtasks.length}
            </span>
          </header>
          {details.subtasks.map((sub, i) => (
            <div className="keeco-todo-inline" key={sub.id ?? i}>
              <Checkbox
                aria-label={`完成子待办 ${i + 1}`}
                checked={sub.completed}
                disabled={disabled}
                onChange={(e) =>
                  patch({
                    subtasks: details.subtasks.map((s, n) =>
                      n === i ? { ...s, completed: e.target.checked } : s
                    )
                  })
                }
              />
              <Input
                aria-label={`子待办 ${i + 1}`}
                value={sub.title}
                disabled={disabled}
                maxLength={500}
                onChange={(e) =>
                  patch({
                    subtasks: details.subtasks.map((s, n) =>
                      n === i ? { ...s, title: e.target.value } : s
                    )
                  })
                }
              />
              <Button
                aria-label={`上移子待办 ${i + 1}`}
                disabled={disabled || i === 0}
                onClick={() => {
                  const subs = [...details.subtasks];
                  [subs[i - 1], subs[i]] = [subs[i]!, subs[i - 1]!];
                  patch({ subtasks: subs });
                }}
              >
                ↑
              </Button>
              <Button
                aria-label={`删除子待办 ${i + 1}`}
                disabled={disabled}
                onClick={() => patch({ subtasks: details.subtasks.filter((_, n) => n !== i) })}
              >
                移除
              </Button>
            </div>
          ))}
          <div className="keeco-todo-subtasks-add">
            <Button
              disabled={disabled || details.subtasks.length >= 200}
              onClick={() =>
                patch({ subtasks: [...details.subtasks, { title: '', completed: false }] })
              }
            >
              ＋ 添加子待办
            </Button>
          </div>
        </section>
      </EditorSection>
      <EditorSection
        mobile={mobile}
        title="更多选项"
        summary={interfaceCopy('时间、人员与关联内容')}
      >
        {mobile && (
          <>
            {startField}
            {statusField}
            {peopleFields}
            {projectFields}
          </>
        )}
        {remote && (
          <p className="keeco-todo-meta">
            账号待办不会上传本机联系人、日程或资料。已有远端关联请在原账号查看。
          </p>
        )}
        <TodoLinksEditor
          draftKey={identity + ':' + (todo?.id ?? 'new')}
          value={details.links}
          onChange={(links) => patch({ links })}
          disabled={disabled || remote}
          title={draft.title}
        />
      </EditorSection>
      {!draft.members?.length && !todo?.sharing?.members?.length && (
        <p className="keeco-todo-meta">{interfaceCopy('仅自己可见')}</p>
      )}
      {error && (
        <StatusNotice as="p" tone="error" role="alert" className="keeco-todo-error">
          <span ref={errorMessage}>{error}</span>
        </StatusNotice>
      )}
      {conflict && todo && (
        <Button
          onClick={async () => {
            try {
              const { todo: latest } = await apiGet<{ todo: PersonalTodo }>(
                '/api/v1/personal-todos/' + todo.id
              );
              const latestValue = { title: latest.title, details: detailsOf(latest) };
              const result = mergeTodoEdits(
                draft.base ?? { title: todo.title, details: detailsOf(todo) },
                draft,
                latestValue
              );
              setDraft({
                ...draft,
                ...result.merged,
                revision: latest.revision,
                base: latestValue
              });
              setMergeReview({ latest, fields: result.conflicts });
              setConflict(false);
              setError(
                result.conflicts.length
                  ? '以下字段同时被修改，请逐项选择保留的内容。'
                  : '已合并最新版本中的其他修改，请核对后保存。'
              );
            } catch (e) {
              await onFailure(todo.id, e, true);
              setError(e instanceof Error ? e.message : '读取失败。');
            }
          }}
        >
          读取最新版本，保留本次输入
        </Button>
      )}
      {mergeReview?.fields.map((field) => {
        const mine = field === 'title' ? draft.title : draft.details[field];
        const latest =
          field === 'title' ? mergeReview.latest.title : detailsOf(mergeReview.latest)[field];
        const display = (value: unknown, zone: string) => {
          if (field === 'start' || field === 'due') {
            const time = value as TodoTime | null;
            if (!time) return '';
            if (time.kind === 'date') return time.value;
            return [todoWallTime(time.value, zone).replace('T', ' '), zone].join(' · ');
          }
          return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
        };
        const choose = (useLatest: boolean) => {
          if (useLatest)
            setDraft((d) =>
              field === 'title'
                ? { ...d, title: latest as string }
                : { ...d, details: { ...d.details, [field]: latest } }
            );
          setMergeReview((r) => r && { ...r, fields: r.fields.filter((f) => f !== field) });
        };
        return (
          <section
            key={field}
            className="keeco-todo-section"
            aria-label={`${todoFieldLabels[field]}冲突`}
          >
            <h3>{todoFieldLabels[field]}</h3>
            <div className="keeco-todo-columns">
              <div>
                <p className="keeco-todo-description">
                  {display(mine, draft.details.timeZone) || '（空）'}
                </p>
                <Button onClick={() => choose(false)}>保留我的修改</Button>
              </div>
              <div>
                <p className="keeco-todo-description">
                  {display(latest, detailsOf(mergeReview.latest).timeZone) || '（空）'}
                </p>
                <Button onClick={() => choose(true)}>使用最新内容</Button>
              </div>
            </div>
          </section>
        );
      })}
      {draft.creation && !busy && (
        <Button
          onClick={() => {
            setDraft({ ...draft, creation: undefined });
            setConflict(false);
            setError('上次提交可能已经保存；再次创建会新增另一条待办。');
          }}
        >
          保留内容，另建待办
        </Button>
      )}
    </form>
  );
  return (
    <>
      {mobile ? (
        <BottomSheet
          open
          title={title}
          className="keeco-sheet-actions keeco-sheet-form mobile-todo-sheet"
          onClose={close}
          footer={actions}
        >
          {form}
        </BottomSheet>
      ) : (
        <Modal
          open
          title={title}
          overlaySize="form"
          footer={<div className="keeco-todo-actions">{actions}</div>}
          onCancel={close}
          mask={{ closable: false }}
        >
          {form}
        </Modal>
      )}
      <Modal
        open={confirmClose}
        title="保留未保存的内容？"
        onCancel={() => setConfirmClose(false)}
        footer={
          <div className="keeco-todo-actions">
            <Button
              onClick={() => {
                client.removeQueries({ queryKey: key, exact: true });
                setConfirmClose(false);
                onClose();
              }}
            >
              放弃修改
            </Button>
            <Button
              type="primary"
              onClick={() => {
                setConfirmClose(false);
                onClose();
              }}
            >
              保留草稿并关闭
            </Button>
          </div>
        }
      >
        重新打开此待办可继续编辑。{draft.creation && '上次新增结果尚未确认，重试会沿用同一请求。'}
      </Modal>
    </>
  );
}

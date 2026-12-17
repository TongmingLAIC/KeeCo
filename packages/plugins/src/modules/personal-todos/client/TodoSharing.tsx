import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { PersonalTodo, TodoSharing as Sharing } from '@keeco/contracts';
import { Button, UnifiedSearchInput, Select, Modal } from '@keeco/components/basic';
import { createClientIdempotencyKey, ApiError } from '@keeco/shared/api';
import { useTodoApi, type TodoItemFailure } from './TodoApi';
export type TodoMember = Sharing['members'][number];
export function TodoMemberPicker({
  value,
  onChange,
  disabled = false,
  identity,
  rightField,
  assigneePlaceholder
}: {
  value: TodoMember[];
  onChange: (members: TodoMember[]) => void;
  disabled?: boolean;
  identity: string;
  /** Renders in the grid cell right of 负责人 (e.g. 关联人员), 参与人 wraps below. */
  rightField?: ReactNode;
  assigneePlaceholder?: string;
}) {
  const api = useTodoApi();
  const [search, setSearch] = useState(''),
    [lookup, setLookup] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setLookup(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);
  const people = useQuery({
    queryKey: ['todo-recipients', identity, lookup],
    queryFn: ({ signal }) =>
      api.get<{ people: Omit<TodoMember, 'role'>[] }>('/api/v1/personal-todos/people', {
        signal,
        query: /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f-]{21}$/.test(lookup)
          ? { accountId: lookup }
          : { query: lookup }
      }),
    retry: false
  });
  const choices = [...value, ...(people.data?.people ?? [])].filter(
    (p, i, all) => all.findIndex((x) => x.accountId === p.accountId) === i
  );
  const select = (ids: string[], role: TodoMember['role']) =>
    onChange([
      ...value.filter((m) => m.role !== role && !ids.includes(m.accountId)),
      ...ids.map((id) => ({ ...choices.find((p) => p.accountId === id)!, role }))
    ]);
  const searchField = (
    <label>
      查找人员
      <UnifiedSearchInput
        aria-label="查找人员"
        value={search}
        disabled={disabled}
        placeholder="姓名或完整账号 ID"
        onChange={setSearch}
      />
    </label>
  );
  const memberFields = (
    <div className="keeco-todo-columns">
      <label>
        负责人
        <Select
          aria-label="负责人"
          allowClear
          showSearch={false}
          value={value.find((m) => m.role === 'assignee')?.accountId}
          placeholder={assigneePlaceholder ?? '创建人负责'}
          disabled={disabled}
          loading={people.isFetching}
          options={choices.map((p) => ({ value: p.accountId, label: p.name }))}
          onChange={(id) => select(id ? [id] : [], 'assignee')}
        />
      </label>
      {rightField}
      <label>
        参与人
        <Select
          aria-label="参与人"
          mode="multiple"
          value={value.filter((m) => m.role === 'participant').map((m) => m.accountId)}
          disabled={disabled}
          options={choices.map((p) => ({ value: p.accountId, label: p.name }))}
          onChange={(ids) => select(ids, 'participant')}
        />
      </label>
    </div>
  );
  return (
    <div className="keeco-todo-section">
      {rightField ? (
        <>
          {memberFields}
          {searchField}
        </>
      ) : (
        <>
          {searchField}
          {memberFields}
        </>
      )}
      {people.isError && (
        <StatusNotice as="p" tone="error" role="alert">
          {people.error.message}
          <Button onClick={() => void people.refetch()}>重试</Button>
        </StatusNotice>
      )}
      {value.length > 0 && (
        <p className="keeco-todo-meta">
          将共享待办正文、子待办、关联信息和评论。负责人可修改，参与人可评论；关联资料仍需原访问权限。
        </p>
      )}
    </div>
  );
}
export function TodoSharingDialog({
  todo,
  onClose,
  onFailure,
  onSaved
}: {
  todo: PersonalTodo;
  onClose: () => void;
  onFailure: TodoItemFailure;
  onSaved: (todo: PersonalTodo) => void;
}) {
  const api = useTodoApi(),
    [members, setMembers] = useState(todo.sharing?.members ?? []),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [conflict, setConflict] = useState(false),
    [revision, setRevision] = useState(todo.revision),
    [command, setCommand] = useState<{
      members: TodoMember[];
      expectedRevision: number;
      commandKey: string;
    }>();
  return (
    <Modal
      open
      title="负责人和参与人"
      overlaySize="form"
      okText={command ? '重试原请求' : '保存'}
      confirmLoading={busy}
      okButtonProps={{ disabled: conflict }}
      onCancel={() => !busy && onClose()}
      onOk={async () => {
        const body = command ?? {
          members,
          expectedRevision: revision,
          commandKey: createClientIdempotencyKey('todo-share')
        };
        setCommand(body);
        setBusy(true);
        setError('');
        try {
          const result = await api.command<{ todo: PersonalTodo }>(
            '/api/v1/personal-todos/' + todo.id + '/share',
            {
              ...body,
              members: body.members.map(({ accountId, role, organizationId }) => ({
                accountId,
                role,
                organizationId
              }))
            }
          );
          onSaved(result.todo);
          onClose();
        } catch (e) {
          await onFailure(todo.id, e);
          setError(e instanceof Error ? e.message : '保存失败。');
          setConflict(e instanceof ApiError && e.status === 409);
        } finally {
          setBusy(false);
        }
      }}
    >
      <TodoMemberPicker
        value={members}
        onChange={setMembers}
        disabled={busy || !!command}
        identity={todo.sharing?.ownerAccountId ?? todo.id}
      />
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
      {conflict && (
        <Button
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              const current = await api.get<{ todo: PersonalTodo }>(
                '/api/v1/personal-todos/' + todo.id
              );
              if (!current.todo.sharing?.canShare) throw new Error('已无权管理这项待办。');
              setMembers(current.todo.sharing.members);
              setRevision(current.todo.revision);
              setCommand(undefined);
              setConflict(false);
              setError('已载入最新人员，请重新确认。');
            } catch (e) {
              await onFailure(todo.id, e, true);
              setError(e instanceof Error ? e.message : '读取失败。');
            } finally {
              setBusy(false);
            }
          }}
        >
          载入最新人员
        </Button>
      )}
    </Modal>
  );
}

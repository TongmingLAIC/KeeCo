import { ContentState } from '@keeco/components/basic/ContentState';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { canRetainQueryData } from '@keeco/components/basic/QueryState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { TodoApiProvider, useTodoApi } from './TodoApi';
import { Dropdown, Select } from '@keeco/components/basic';
import type { PersonalTodo, PersonalTodoPage, ProjectCatalogView } from '@keeco/contracts';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useSearchParams, Link } from 'react-router-dom';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, Layers, MoreHorizontal } from 'lucide-react';
import { Button } from '@keeco/components/basic/Controls';
import { Checkbox, ListItemButton } from '@keeco/components/basic';
import { apiGet } from '@keeco/shared/api';
import { ApiError } from '@keeco/shared/api/errors';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { MobileTodos } from './MobileTodos';
import { TodoEditor } from './TodoEditor';
import { TodoDetail } from './TodoDetail';
import { TodoFilters, filterTodos, emptyTodoFilter, type TodoFilter } from './TodoFilters';
import { detailsOf, todoGroup, todoGroupHeading, todoListMeta } from './model';
import './todos.css';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';

type TodoPages = { pages: PersonalTodoPage[]; pageParams: unknown[] };
function accessRefused(error: unknown): error is ApiError {
  return error instanceof ApiError && [401, 403, 404, 410].includes(error.status);
}
function missingTodo(data: TodoPages | undefined, id: string) {
  if (!data) return false;
  return (
    !data.pages.at(-1)?.nextCursor &&
    !data.pages.some((page) => page.todos.some((item) => item.id === id))
  );
}
export function writeHomeTodo(
  client: ReturnType<typeof useQueryClient>,
  key: readonly unknown[],
  saved: PersonalTodo
) {
  client.setQueryData<TodoPages>(key, (old) => {
    if (!old?.pages.length) return { pages: [{ todos: [saved] }], pageParams: [undefined] };
    let found = false;
    const pages = old.pages.map((page) => ({
      ...page,
      todos: page.todos.map((item) => {
        if (item.id !== saved.id) return item;
        found = true;
        return saved;
      })
    }));
    if (!found) pages[0] = { ...pages[0]!, todos: [saved, ...pages[0]!.todos] };
    return { ...old, pages };
  });
  window.dispatchEvent(new Event('keeco-personal-todos-changed'));
}
export function useHomeTodos(identity: string, enabled: boolean) {
  const { get: apiGet } = useTodoApi();
  const key = ['home-dashboard', identity, 'personal-todos'];
  return useInfiniteQuery({
    queryKey: key,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal, client, queryKey }) => {
      try {
        return await apiGet<PersonalTodoPage>('/api/v1/personal-todos', {
          signal,
          query: pageParam ? { cursor: pageParam } : {}
        });
      } catch (error) {
        if (!signal.aborted && (!(error instanceof ApiError) || !canRetainQueryData(error)))
          client.setQueryData(queryKey, { pages: [], pageParams: [] });
        throw error;
      }
    },
    getNextPageParam: (page) => page.nextCursor,
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    staleTime: 30_000
  });
}
function HomeTodosInner({
  identity,
  enabled,
  adding,
  onClose,
  onBack,
  showCompleted = true,
  sourceName,
  hasSources,
  source
}: {
  identity: string;
  enabled: boolean;
  adding: boolean;
  onClose: () => void;
  onBack?: () => void;
  showCompleted?: boolean;
  sourceName: string;
  hasSources: boolean;
  source?: ReactNode;
}) {
  const { get: apiGet, command: apiCommand, remote } = useTodoApi();
  useInterfaceLanguage();
  const { state } = useLocation();
  const [params, setParams] = useSearchParams();
  const client = useQueryClient();
  const key = ['home-dashboard', identity, 'personal-todos'];
  const query = useHomeTodos(identity, enabled);
  const [selected, setSelected] = useState<PersonalTodo>();
  const [unlisted, setUnlisted] = useState<string>();
  const [fullEditor, setFullEditor] = useState<PersonalTodo | 'new'>();
  const editor = fullEditor ?? (adding && enabled ? 'new' : undefined);
  function closeEditor() {
    setFullEditor(undefined);
    onClose();
  }
  const filterKey = ['todo-list-filter', identity];
  const [filter, setFilter] = useState<TodoFilter>(
    () => client.getQueryData<TodoFilter>(filterKey) ?? emptyTodoFilter
  );
  const [undo, setUndo] = useState<PersonalTodo>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string>();
  const pending = useRef(false);
  const lostList = query.data?.pages.length === 0 || accessRefused(query.error);
  const requestedId = params.get('todoId');
  const existingEditor = typeof fullEditor === 'object' ? fullEditor : undefined;
  const openId = existingEditor?.id ?? selected?.id;
  const removed = openId && (lostList || (openId !== unlisted && missingTodo(query.data, openId)));
  const todos = query.data?.pages.flatMap((page) => page.todos) ?? [];
  const current = todos.find((todo) => todo.id === openId);
  const changedToViewer = !!existingEditor && current?.sharing?.canEdit === false;
  const canUndo =
    undo &&
    !lostList &&
    !missingTodo(query.data, undo.id) &&
    !todos.some((item) => item.id === undo.id && item.sharing?.canEdit === false);
  const canApply = (id: string) => {
    const state = client.getQueryState<TodoPages>(key);
    if (!state || accessRefused(state.error)) return false;
    if (!state.data) return !state.error && unlisted === id;
    return state.data.pages.length > 0 && (id === unlisted || !missingTodo(state.data, id));
  };
  useEffect(() => {
    if (undo && !canUndo) setUndo(undefined);
    if (unlisted && current?.id === unlisted && !query.isFetching) setUnlisted(undefined);
    if (changedToViewer) setFullEditor(undefined);
    if (removed || (lostList && requestedId)) {
      if (openId)
        client.removeQueries({ queryKey: ['todo-editor-draft', identity, openId], exact: true });
      setFullEditor(undefined);
      closeDetail();
      if (!lostList) setError(interfaceCopy('内容已移除或不存在'));
    }
  }, [
    canUndo,
    undo,
    removed,
    changedToViewer,
    lostList,
    requestedId,
    openId,
    identity,
    client,
    unlisted,
    current,
    query.isFetching
  ]);
  useEffect(() => {
    const id = requestedId;
    if (!showCompleted || !id || !enabled || lostList) return;
    let current = true;
    void apiGet<{ todo: PersonalTodo }>('/api/v1/personal-todos/' + encodeURIComponent(id))
      .then((result) => {
        if (current && !accessRefused(client.getQueryState(key)?.error)) {
          setUnlisted(id);
          setSelected(result.todo);
        }
      })
      .catch((e) => {
        if (!current) return;
        if (accessRefused(e)) void itemFailure(id, e, true);
        else setError(e instanceof Error ? e.message : interfaceCopy('待办读取失败。'));
      });
    return () => {
      current = false;
    };
  }, [requestedId, showCompleted, enabled, lostList]);

  const mobile = useMobileForm() && showCompleted;
  const readable = !!query.data?.pages.length;
  const projects = useQuery({
    queryKey: ['todo-projects', identity],
    queryFn: () => apiGet<ProjectCatalogView>('/api/v1/projects'),
    enabled: enabled && !remote && todos.some((todo) => detailsOf(todo).projectId),
    retry: false
  });
  useEffect(() => {
    if (enabled && showCompleted && query.hasNextPage && !query.isFetching && !query.isError)
      void query.fetchNextPage();
  }, [enabled, showCompleted, query.hasNextPage, query.isFetching, query.isError, query.data]);
  function remember(saved: PersonalTodo) {
    writeHomeTodo(client, key, saved);
    if (selected?.id === saved.id) setSelected(saved);
    if (saved.series?.nextId) void client.invalidateQueries({ queryKey: key });
  }
  function savedFull(saved: PersonalTodo) {
    if (existingEditor && !canApply(saved.id)) return;
    if (!existingEditor) setUnlisted(saved.id);
    setFullEditor(undefined);
    setSelected(saved);
    onClose();
    remember(saved);
    void client.invalidateQueries({ queryKey: key });
  }
  async function save(todo: PersonalTodo, completed: boolean) {
    if (pending.current) return;
    pending.current = true;
    setBusy(todo.id);
    setError('');
    try {
      const { todo: saved } = await apiCommand<{ todo: PersonalTodo }>(
        '/api/v1/personal-todos/' + encodeURIComponent(todo.id),
        { title: todo.title, completed, expectedRevision: todo.revision }
      );
      if (!canApply(saved.id)) return;
      remember(saved);
      setUndo(saved);
    } catch (cause) {
      await itemFailure(todo.id, cause);
      setError(cause instanceof Error ? cause.message : interfaceCopy('待办保存失败，请重试。'));
    } finally {
      pending.current = false;
      setBusy(undefined);
    }
  }
  const visible = filterTodos(
    todos.filter(
      (todo) => showCompleted || (!todo.completed && detailsOf(todo).status !== 'cancelled')
    ),
    showCompleted ? filter : emptyTodoFilter
  );
  const grouped = !mobile && showCompleted && filter.sort === 'due';
  const groups = new Map<string, PersonalTodo[]>();
  if (grouped) {
    for (const todo of visible) {
      const label = todoGroup(todo);
      const items = groups.get(label);
      if (items) items.push(todo);
      else groups.set(label, [todo]);
    }
  }
  const sections = grouped
    ? (['已逾期', '今天', '即将到期', '未设时间', '已完成', '已取消'] as const)
        .map((label) => ({ label, items: groups.get(label) ?? [] }))
        .filter(({ items }) => items.length > 0)
    : [{ label: '', items: visible }];
  const selectedTodo =
    selected && !removed && (current && current.revision >= selected.revision ? current : selected);
  function closeDetail() {
    setSelected(undefined);
    setUnlisted(undefined);
    if (params.has('todoId'))
      setParams(
        (previous) => {
          const next = new URLSearchParams(previous);
          next.delete('todoId');
          return next;
        },
        { replace: true, state }
      );
  }
  async function itemFailure(id: string, cause: unknown, read = false) {
    if (!accessRefused(cause)) return;
    let denial = cause;
    // A series edit can be refused for a later occurrence while this one remains editable.
    let clearDraft = true;
    if (!read && cause.status === 403) {
      try {
        const { todo } = await apiGet<{ todo: PersonalTodo }>(
          '/api/v1/personal-todos/' + encodeURIComponent(id)
        );
        if (todo.id !== id || !canApply(id)) return;
        client.setQueryData<TodoPages>(
          key,
          (data) =>
            data && {
              ...data,
              pages: data.pages.map((page) => ({
                ...page,
                todos: page.todos.map((item) => (item.id === id ? todo : item))
              }))
            }
        );
        setSelected((current) => (current?.id === id ? todo : current));
        if (todo.sharing?.canEdit === false) setError(cause.message);
        return;
      } catch (error) {
        if (accessRefused(error)) denial = error;
        else clearDraft = false;
      }
    }
    void client.cancelQueries({ queryKey: key, exact: true });
    client.setQueryData<TodoPages>(
      key,
      (data) =>
        data && {
          ...data,
          pages: data.pages.map((page) => ({
            ...page,
            todos: page.todos.filter((todo) => todo.id !== id)
          }))
        }
    );
    if (clearDraft)
      client.removeQueries({ queryKey: ['todo-editor-draft', identity, id], exact: true });
    if (undo?.id === id) setUndo(undefined);
    if (existingEditor?.id === id) setFullEditor(undefined);
    if (selected?.id === id || requestedId === id) closeDetail();
    setError(denial.message);
  }
  const row = (todo: PersonalTodo) => {
    const details = detailsOf(todo);
    const meta = todoListMeta(todo, {
      projectName: details.projectId
        ? (projects.data?.projects?.find((project) => project.id === details.projectId)?.name ?? '')
        : '',
      omitUndated: showCompleted && filter.sort === 'due' && todoGroup(todo) === '未设时间'
    });
    return (
      <li className="keeco-todo-row" key={todo.id}>
        <Checkbox
          aria-label={todo.title}
          checked={todo.completed}
          disabled={!!busy || todo.sharing?.canEdit === false}
          onChange={() => void save(todo, !todo.completed)}
        />
        <ListItemButton className="keeco-todo-row-content" onClick={() => setSelected(todo)}>
          <span className={todo.completed ? 'home-todo-completed' : undefined}>{todo.title}</span>
          {meta.text && (
            <StatusNotice
              as="span"
              tone="info"
              className={meta.alert ? 'keeco-todo-meta keeco-todo-error' : 'keeco-todo-meta'}
            >
              {meta.text}
            </StatusNotice>
          )}
        </ListItemButton>
        <Dropdown
          autoFocus
          trigger={['click']}
          menu={{
            items: [
              {
                key: 'edit',
                label: interfaceCopy('编辑'),
                disabled: !!busy || todo.sharing?.canEdit === false
              },
              {
                key: 'done',
                label: interfaceCopy(todo.completed ? '重新打开' : '标记完成'),
                disabled: !!busy || todo.sharing?.canEdit === false
              }
            ],
            onClick: ({ key: action }) => {
              if (action === 'edit') setFullEditor(todo);
              if (action === 'done') void save(todo, !todo.completed);
            }
          }}
        >
          <Button
            type="text"
            className="keeco-todo-more"
            icon={<MoreHorizontal size={18} aria-hidden />}
            aria-haspopup="menu"
            aria-label={interfaceCopy('更多操作：{{title}}', { title: todo.title })}
            onClick={(event) => event.stopPropagation()}
          />
        </Dropdown>
      </li>
    );
  };

  function changeFilter(value: TodoFilter) {
    setFilter(value);
    client.setQueryData(filterKey, value);
  }
  const overlays = (
    <>
      {enabled && !removed && !changedToViewer && editor && (
        <TodoEditor
          key={typeof editor === 'string' ? 'new' : editor.id}
          identity={identity}
          todo={typeof editor === 'string' ? undefined : editor}
          onClose={closeEditor}
          onFailure={itemFailure}
          onSaved={savedFull}
        />
      )}
      {enabled && selectedTodo && !editor && (
        <TodoDetail
          key={selectedTodo.id}
          identity={identity}
          todo={selectedTodo}
          onClose={closeDetail}
          onEdit={() => setFullEditor(selectedTodo)}
          onFailure={itemFailure}
          onSaved={(saved) => {
            if (!canApply(saved.id)) return;
            setSelected(saved);
            remember(saved);
            void client.invalidateQueries({ queryKey: key });
          }}
          onRemoved={() => {
            closeDetail();
            void client.invalidateQueries({ queryKey: key });
            window.dispatchEvent(new Event('keeco-personal-todos-changed'));
          }}
        />
      )}
    </>
  );
  const feedback = (
    <>
      {canUndo && (
        <StatusNotice as="p" tone="success" role="status" className="keeco-todo-meta">
          {interfaceCopy(undo.completed ? '已完成' : '已重新打开')}
          <Button
            disabled={!!busy}
            onClick={() => {
              void save(undo, !undo.completed);
              setUndo(undefined);
            }}
          >
            {interfaceCopy('撤销')}
          </Button>
        </StatusNotice>
      )}
      {error && (
        <StatusNotice as="p" tone="error" className="home-section-status" role="alert">
          {error}
        </StatusNotice>
      )}
      {!enabled ? (
        <GuestAccessEmpty variant="rail" description={interfaceCopy('登录后查看待办')} />
      ) : mobile && query.isError ? (
        <LoadFailure
          title={query.error.message || interfaceCopy('待办读取失败')}
          onRetry={readable && query.isFetchNextPageError ? query.fetchNextPage : query.refetch}
          isFetching={query.isFetching}
        />
      ) : query.isError ? (
        <StatusNotice as="p" tone="error" className="home-section-status" role="alert">
          {query.error instanceof Error ? query.error.message : interfaceCopy('待办读取失败')}
          <Button onClick={() => void query.refetch()} disabled={query.isFetching}>
            {interfaceCopy('重试')}
          </Button>
        </StatusNotice>
      ) : query.isPending || (mobile && query.hasNextPage && !visible.length) ? (
        <ContentState busy title={interfaceCopy('正在读取待办…')} className="home-section-status" />
      ) : (
        <>
          {!todos.length && (
            <StatusNotice as="p" tone="neutral" className="home-section-status">
              {interfaceCopy('暂无待办')}
            </StatusNotice>
          )}
          {showCompleted && !query.hasNextPage && todos.length > 0 && !visible.length && (
            <p className="home-section-status">{interfaceCopy('没有符合条件的待办')}</p>
          )}
        </>
      )}
    </>
  );
  if (mobile)
    return (
      <>
        <MobileTodos
          todos={todos}
          visible={visible}
          projects={projects.data}
          enabled={enabled}
          ready={enabled && readable}
          summary={query.hasNextPage ? (query.isError ? 'unavailable' : 'pending') : 'ready'}
          busy={!!busy}
          filter={filter}
          source={hasSources ? source : undefined}
          onChange={changeFilter}
          onBack={onBack}
          onAdd={() => setFullEditor('new')}
          onSelect={setSelected}
          onToggle={(todo) => void save(todo, !todo.completed)}
        >
          {feedback}
        </MobileTodos>
        {overlays}
      </>
    );
  return (
    <div className="home-personal-todos">
      {showCompleted && (
        <header className="keeco-todo-page-heading">
          <div className="keeco-todo-page-title">
            {onBack && (
              <Button
                aria-label={interfaceCopy('返回首页')}
                icon={<ArrowLeft size={18} aria-hidden />}
                onClick={onBack}
              />
            )}
            <h1>{interfaceCopy('我的待办')}</h1>
          </div>
          <Button type="primary" disabled={!enabled} onClick={() => setFullEditor('new')}>
            {interfaceCopy('新增待办')}
          </Button>
        </header>
      )}
      {showCompleted && (
        <h2 className="keeco-todo-collection">
          <Layers className="keeco-list-glyph" size={20} aria-hidden />
          {sourceName}
        </h2>
      )}
      {showCompleted && (
        <TodoFilters
          projects={projects.data}
          value={filter}
          todos={todos}
          source={source}
          count={enabled && query.isSuccess && !query.hasNextPage ? visible.length : undefined}
          onChange={changeFilter}
        />
      )}
      {overlays}
      {feedback}
      {enabled && query.isSuccess && !!visible.length && (
        <ul className="home-list" aria-label={interfaceCopy('手动待办')}>
          {sections.map(({ label, items }) => (
            <Fragment key={label}>
              {label && (
                <li
                  className={
                    'keeco-todo-group-label' + (label === '已逾期' ? ' keeco-todo-error' : '')
                  }
                >
                  <span className="keeco-todo-group-wide">{todoGroupHeading(label)}</span>
                  <span className="keeco-todo-group-narrow">{label}</span>
                  <span className="keeco-todo-group-count"> · {items.length}</span>
                </li>
              )}
              {items.map(row)}
            </Fragment>
          ))}
        </ul>
      )}
      {enabled && query.isSuccess && query.hasNextPage && (
        <Button disabled={query.isFetching} onClick={() => void query.fetchNextPage()}>
          {interfaceCopy('更多待办')}
        </Button>
      )}
    </div>
  );
}

export function HomeTodos(
  props: Omit<Parameters<typeof HomeTodosInner>[0], 'source' | 'sourceName' | 'hasSources'>
) {
  const { state } = useLocation();
  const [params, setParams] = useSearchParams();
  const connectionId =
    props.showCompleted !== false ? (params.get('todoConnectionId') ?? undefined) : undefined;
  const connections = useQuery({
    queryKey: ['todo-account-links', props.identity],
    queryFn: () =>
      apiGet<{
        mode: string;
        connections: { id: string; state: string; baseUrl: string; availability: string }[];
      }>('/api/v1/account/connection'),
    enabled: props.enabled && props.showCompleted !== false,
    retry: false
  });
  const links = connections.data?.connections?.filter((c) => c.state === 'connected') ?? [];
  const localSourceName =
    connections.data?.mode === 'cloud'
      ? interfaceCopy('账号待办')
      : connections.data?.mode === 'local'
        ? interfaceCopy('本机待办')
        : interfaceCopy('当前待办');
  const source =
    props.showCompleted === false ? undefined : (
      <>
        <Select
          aria-label={interfaceCopy('待办来源')}
          value={connectionId ?? ''}
          popupMatchSelectWidth={false}
          options={[
            {
              value: '',
              label: localSourceName
            },
            ...links.map((c) => ({
              value: c.id,
              label: interfaceCopy('账号待办') + ' · ' + new URL(c.baseUrl).host
            }))
          ]}
          onChange={(value) =>
            setParams(
              (old) => {
                const next = new URLSearchParams(old);
                next.delete('todoId');
                if (value) next.set('todoConnectionId', value);
                else next.delete('todoConnectionId');
                return next;
              },
              { state }
            )
          }
        />
        {connectionId && (
          <Link to={'/notifications?todoConnectionId=' + encodeURIComponent(connectionId)}>
            {interfaceCopy('待办通知')}
          </Link>
        )}
      </>
    );
  return (
    <TodoApiProvider connectionId={connectionId}>
      <HomeTodosInner
        key={JSON.stringify([props.identity, connectionId])}
        {...props}
        source={source}
        hasSources={!!connectionId || links.length > 0}
        sourceName={connectionId ? interfaceCopy('账号待办') : localSourceName}
        identity={props.identity + (connectionId ? ':' + connectionId : '')}
      />
    </TodoApiProvider>
  );
}

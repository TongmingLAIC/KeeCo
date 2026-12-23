import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { Button } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { DashboardScope } from '@keeco/shared/pluginUI/homeDashboard';
import { HomeTodos, useHomeTodos } from './HomeTodos';
import './HomeTodoPanel.css';

const isOpen = (params: URLSearchParams) => params.get('homeView') === 'todos';
const legacy = (params: URLSearchParams) => params.get('homeTab') === 'todos';

function usePage() {
  const [params, setParams] = useSearchParams();
  useEffect(() => {
    if (!legacy(params)) return;
    const next = new URLSearchParams(params);
    next.delete('homeTab');
    if (!next.has('homeView')) next.set('homeView', 'todos');
    setParams(next, { replace: true });
  }, [params, setParams]);
  return isOpen(params);
}

function useNavigation(replaceOnClose: boolean) {
  const [params, setParams] = useSearchParams();
  const toggle = (open: boolean) =>
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (open) next.set('homeView', 'todos');
        else {
          next.delete('homeView');
          next.delete('todoId');
        }
        return next;
      },
      { replace: replaceOnClose && !open }
    );
  return { open: isOpen(params), toggle };
}

function usePanel({ identity, enabled }: DashboardScope) {
  const { open, toggle: setTodosOpen } = useNavigation(true);
  const manual = useHomeTodos(identity, enabled);
  const [adding, setAdding] = useState(false);
  const createTrigger = useRef<HTMLButtonElement>(null);
  const todosTrigger = useRef<HTMLButtonElement>(null);
  const closeAdding = () => {
    setAdding(false);
    requestAnimationFrame(() => createTrigger.current?.focus());
  };

  const back = () => {
    setTodosOpen(false);
    requestAnimationFrame(() => todosTrigger.current?.focus());
  };
  const complete = manual.isSuccess && !manual.hasNextPage;
  return {
    open,
    empty:
      complete &&
      !adding &&
      !manual.data.pages.some((page) =>
        page.todos.some((todo) => !todo.completed && todo.details?.status !== 'cancelled')
      ),
    action: (
      <Button ref={todosTrigger} onClick={() => setTodosOpen(true)} disabled={!enabled}>
        {interfaceCopy('全部待办')}
      </Button>
    ),
    create: (
      <div className="home-add-todo">
        <Button
          ref={createTrigger}
          disabled={!enabled}
          icon={<Plus size={16} aria-hidden />}
          onClick={() => setAdding(true)}
        >
          {interfaceCopy('新增待办')}
        </Button>
      </div>
    ),
    preview: (
      <HomeTodos
        identity={identity}
        enabled={enabled}
        adding={adding}
        onClose={closeAdding}
        showCompleted={false}
      />
    ),
    page: (children: ReactNode, pendingEmpty: boolean) => (
      <section
        className="keeco-todo-page"
        aria-label={interfaceCopy('全部待办')}
        onKeyDown={(event) => {
          if (
            event.key === 'Escape' &&
            !event.defaultPrevented &&
            !event.nativeEvent.isComposing &&
            event.target instanceof Element &&
            event.currentTarget.contains(event.target) &&
            !event.target.closest('[aria-haspopup], [aria-expanded="true"], input, textarea')
          ) {
            event.stopPropagation();
            back();
          }
        }}
      >
        <HomeTodos
          identity={identity}
          enabled={enabled}
          adding={false}
          onClose={() => {}}
          onBack={back}
        />
        {children}
        {complete && pendingEmpty && !manual.data.pages.some((page) => page.todos.length) && (
          <StatusNotice as="p" tone="neutral">
            {interfaceCopy('暂无待办')}
          </StatusNotice>
        )}
      </section>
    )
  };
}

function Summary({ identity, enabled, children }: DashboardScope & { children?: ReactNode }) {
  const query = useHomeTodos(identity, enabled);
  const [adding, setAdding] = useState(false);
  const { open, toggle } = useNavigation(false);
  if (open)
    return (
      <section className="keeco-todo-page" aria-label="全部待办">
        <HomeTodos
          identity={identity}
          enabled={enabled}
          adding={false}
          onClose={() => {}}
          onBack={() => toggle(false)}
        />
      </section>
    );
  return (
    <>
      <section className="keeco-todo-section" aria-label="待办">
        <header>
          <h3>
            待办{' '}
            {query.isSuccess && !query.hasNextPage
              ? query.data.pages
                  .flatMap((p) => p.todos)
                  .filter((t) => !t.completed && t.details?.status !== 'cancelled').length
              : ''}
          </h3>
          <Button disabled={!enabled} onClick={() => toggle(true)}>
            全部待办
          </Button>
          <Button disabled={!enabled} color="primary" onClick={() => setAdding(true)}>
            新增待办
          </Button>
        </header>
        <HomeTodos
          key={identity}
          identity={identity}
          enabled={enabled}
          adding={adding}
          onClose={() => setAdding(false)}
          showCompleted={false}
        />
      </section>
      {children}
    </>
  );
}

export const homeTasks = {
  requested: (params: URLSearchParams) => isOpen(params) || legacy(params),
  pageClass: (params: URLSearchParams) =>
    isOpen(params) ? 'keeco-todo-page-container' : undefined,
  usePage,
  usePanel,
  Summary
};

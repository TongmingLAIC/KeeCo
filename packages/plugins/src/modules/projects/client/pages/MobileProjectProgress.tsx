import { useEffect } from 'react';
import type { ProjectView, PersonalTodo } from '@keeco/contracts';
import { useHomeTodos } from '@keeco/shared/pluginUI/workspaceTodos';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import './MobileProjectProgress.css';

export function useProjectTodos(projects: ProjectView[], mode: 'summary' | 'all') {
  const { user, status } = useAuth();
  const subject = authSubjectId(user);
  const enabled = status === 'authenticated' && Boolean(subject);
  const query = useHomeTodos(`${subject}:${user?.tenantId}:${user?.id}`, enabled);
  const { hasNextPage, isFetching, isError, fetchNextPage } = query ?? {};
  useEffect(() => {
    if (mode === 'all' && enabled && hasNextPage && !isFetching && !isError) void fetchNextPage?.();
  }, [mode, enabled, hasNextPage, isFetching, isError, fetchNextPage, query?.data]);
  const matches = new Map<string, PersonalTodo>();
  if (enabled && query?.isSuccess && !hasNextPage) {
    const ids = new Set(projects.map((project) => project.id));
    for (const page of query.data.pages) {
      for (const todo of page.todos) {
        if (
          todo.details?.projectId &&
          ids.has(todo.details.projectId) &&
          todo.details.status !== 'cancelled'
        ) {
          matches.set(todo.id, todo);
        }
      }
    }
  }
  return { query, enabled, todos: [...matches.values()] };
}

export function MobileProjectProgress({
  todos,
  sessionCount,
  segmented = false
}: {
  todos: PersonalTodo[];
  sessionCount: number;
  segmented?: boolean;
}) {
  const total = todos.length;
  const done = todos.filter((todo) => todo.completed).length;
  return (
    <small className="mobile-project-progress">
      {total ? (
        <>
          {segmented && total <= 12 ? (
            <span aria-hidden="true">
              {todos.map((todo, i) => (
                <i key={todo.id} data-done={i < done || undefined} />
              ))}
            </span>
          ) : (
            <progress value={done} max={total} aria-label={interfaceCopy('待办')} />
          )}
          {interfaceCopy('已完成 {{done}} / {{total}} 项', { done, total })}
        </>
      ) : (
        interfaceCopy('{{count}} 个会话', { count: sessionCount })
      )}
    </small>
  );
}

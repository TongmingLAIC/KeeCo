import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it } from 'vitest';
import type { PersonalTodo } from '@keeco/contracts';
import { TodoDetail } from './TodoDetail';

afterEach(cleanup);

function show(todo: PersonalTodo) {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <TodoDetail
          identity="owner"
          todo={todo}
          onClose={() => {}}
          onEdit={() => {}}
          onFailure={async () => {}}
          onSaved={() => {}}
          onRemoved={() => {}}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

it('shows when a todo was created, not only when it was last updated', () => {
  const todo = {
    id: 'todo',
    title: '整理季度复盘',
    completed: false,
    revision: 1,
    createdAt: '2026-12-01T02:00:00Z',
    updatedAt: '2026-12-09T08:00:00Z'
  } as PersonalTodo;
  show(todo);
  // updatedAt alone hides when the todo was first captured; the footer must
  // surface the creation time too.
  expect(screen.getByText(/创建于/)).toBeTruthy();
  expect(document.querySelector('time[datetime="2026-12-01T02:00:00Z"]')).not.toBeNull();
});

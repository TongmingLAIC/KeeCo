import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { PersonalTodoPage } from '@keeco/contracts';
import { listLinkedPersonalTodos } from '@keeco/shared/pluginUI/todoLinks';
import { Button } from '@keeco/components/basic';
export function AgendaTodoBacklinks({
  eventId,
  empty = null
}: {
  eventId: string;
  empty?: ReactNode;
}) {
  const [result, setResult] = useState<PersonalTodoPage>(),
    [error, setError] = useState(false),
    [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!listLinkedPersonalTodos) return;
    let active = true;
    setError(false);
    void listLinkedPersonalTodos('calendar', eventId)
      .then((value) => {
        if (active) setResult(value);
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
    };
  }, [eventId, retry]);
  if (error)
    return (
      <StatusNotice as="p" tone="warning" role="status">
        关联待办暂不可用<Button onClick={() => setRetry((n) => n + 1)}>重试</Button>
      </StatusNotice>
    );
  const todos = result?.todos;
  if (!todos) return null;
  if (!todos.length) return <>{empty}</>;
  return (
    <section>
      <h3>关联待办</h3>
      {todos.map((todo) => (
        <p key={todo.id}>
          <Link to={'/?homeView=todos&todoId=' + encodeURIComponent(todo.id)}>{todo.title}</Link>
        </p>
      ))}
    </section>
  );
}

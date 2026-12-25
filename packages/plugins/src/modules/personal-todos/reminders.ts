import { todoDueInstant, type PersonalTodo, type PersonalTodoPage } from '@keeco/contracts';

export interface TodoReminder {
  /** Stays the same while the due time does, so that a repeated delivery is recognized. */
  readonly key: string;
  readonly at: number;
}
/** The reminders of a to-do that is still open, earliest first. */
export function todoReminders(todo: PersonalTodo): TodoReminder[] {
  const { details } = todo;
  const due = details && todoDueInstant(details);
  if (!due || todo.completed || details.status === 'cancelled') return [];
  return details.reminders
    .map((offset) => ({
      key: `${todo.id}:${new Date(due).toISOString()}:${offset}`,
      at: Date.parse(due) - offset * 60000
    }))
    .sort((a, b) => a.at - b.at);
}
export const todoReminderContent = (todo: PersonalTodo) => ({
  title: todo.title.slice(0, 160),
  body: todo.details?.description.slice(0, 2000) ?? '',
  open: { label: '查看待办', route: '/?homeView=todos&todoId=' + todo.id }
});

/** Delivery receipts belong to the existing notification producer. Its sourceKey makes crash retries idempotent. */
export async function deliverTodoReminders(
  port: {
    list(cursor?: string): Promise<PersonalTodoPage>;
    deliver(todo: PersonalTodo, sourceKey: string): Promise<void>;
  },
  now = new Date()
) {
  let cursor: string | undefined;
  do {
    const page = await port.list(cursor);
    for (const todo of page.todos)
      for (const { key, at } of todoReminders(todo))
        if (at <= now.getTime()) await port.deliver(todo, `todo:${key}`);
    cursor = page.nextCursor;
  } while (cursor);
}
export function startTodoReminderPump(tick: () => Promise<void>, onError: (e: unknown) => void) {
  let stopped = false,
    flight: Promise<void> | undefined;
  const run = () => {
    if (stopped || flight) return;
    flight = tick()
      .catch(onError)
      .finally(() => {
        flight = undefined;
      });
  };
  const timer = setInterval(run, 15000);
  timer.unref?.();
  run();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await flight;
  };
}

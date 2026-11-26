import { todoDueInstant, type PersonalTodo, type PersonalTodoPage } from '@keeco/contracts';
/** Delivery receipts belong to the existing notification producer. Its sourceKey makes crash retries idempotent. */
export async function deliverTodoReminders(
  port: {
    list(cursor?: string): Promise<PersonalTodoPage>;
    listPending?: (cursor?: string) => Promise<PersonalTodoPage>;
    deliver(todo: PersonalTodo, sourceKey: string): Promise<void>;
  },
  now = new Date()
) {
  let cursor: string | undefined;
  do {
    const page = await (port.listPending ? port.listPending(cursor) : port.list(cursor));
    for (const todo of page.todos) {
      const d = todo.details;
      if (!d || todo.completed || d.status === 'cancelled') continue;
      const due = todoDueInstant(d);
      if (!due) continue;
      for (const offset of d.reminders)
        if (Date.parse(due) - offset * 60000 <= now.getTime())
          await port.deliver(todo, `todo:${todo.id}:${new Date(due).toISOString()}:${offset}`);
    }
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

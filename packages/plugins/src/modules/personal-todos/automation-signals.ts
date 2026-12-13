import {
  todoTimeZoneSchema,
  todoWallToInstant,
  type AutomationSignalReader,
  type OwnerSignalSource
} from '@keeco/contracts';

export function todoAutomationSignals(
  read: AutomationSignalReader,
  dialect: 'pg' | 'sqlite'
): Record<string, OwnerSignalSource> {
  const accountColumn = dialect === 'pg' ? 'account_id' : 'owner_id';
  const details = dialect === 'pg' ? 'details::jsonb' : 'details';
  return {
    'todos.due@1': {
      trust: 'owner',
      read: async ({ ownerId }, now) => {
        const horizon = now.valueOf() + 86_400_000;
        const rows = await read(
          `SELECT id,title,revision,${details}->'due'->>'kind' AS kind,
          ${details}->'due'->>'value' AS due,${details}->>'timeZone' AS zone
        FROM personal_todos WHERE ${accountColumn}=$1 AND completed=0 AND deleted=0
          AND ${details}->>'status' IN ('pending','in-progress') AND ${details}->'due'->>'value' IS NOT NULL
        ORDER BY ${details}->'due'->>'value',id LIMIT 200`,
          [ownerId]
        );
        return rows.flatMap(({ id, title, revision, kind, due, zone }) => {
          if (typeof due !== 'string') return [];
          const timeZone = todoTimeZoneSchema.safeParse(zone).data ?? 'UTC';
          const instant = kind === 'date' ? todoWallToInstant(due + 'T23:59:59', timeZone) : due;
          const at = Date.parse(instant ?? '');
          const state = at <= now.valueOf() ? 'overdue' : at <= horizon ? 'soon' : null;
          return state
            ? [
                {
                  id,
                  title,
                  revision,
                  due,
                  state,
                  link: '/?homeView=todos&todoId=' + encodeURIComponent(String(id))
                }
              ]
            : [];
        });
      }
    }
  };
}

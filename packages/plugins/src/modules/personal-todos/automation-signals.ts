import {
  todoTimeZoneSchema,
  todoWallToInstant,
  type AutomationSignalReader,
  type OwnerSignalSource
} from '@keeco/contracts';

const todoLink = (id: unknown) => '/?homeView=todos&todoId=' + encodeURIComponent(String(id));

// Only an exact task AppLink qualifies. The GUID and all other link data stay in the store.
const taskPrefix = 'https://applink.feishu.cn/client/todo/detail?guid=';
const taskSuffix = '&mode=app';
const target = "(l.value->>'target')";
const guid = `substr(${target}, ${taskPrefix.length + 1}, length(${target}) - ${taskPrefix.length + taskSuffix.length})`;

export function todoAutomationSignals(
  read: AutomationSignalReader,
  dialect: 'pg' | 'sqlite'
): Record<string, OwnerSignalSource> {
  const accountColumn = dialect === 'pg' ? 'account_id' : 'owner_id';
  const details = dialect === 'pg' ? 'details::jsonb' : 'details';
  const links =
    dialect === 'pg'
      ? "jsonb_array_elements(details::jsonb->'links')"
      : "json_each(details,'$.links')";
  const validGuid =
    dialect === 'pg'
      ? `${guid} ~ '^[A-Za-z0-9_-]{1,100}$'`
      : `length(${guid}) BETWEEN 1 AND 100 AND ${guid} NOT GLOB '*[^A-Za-z0-9_-]*'`;
  return {
    'todos.feishu-changes@1': {
      trust: 'external',
      read: async ({ ownerId }) => {
        const rows = await read(
          `SELECT id,revision,${details}->>'status' AS status
          FROM personal_todos WHERE ${accountColumn}=$1 AND deleted=0
            AND ${details}->>'status' IN ('pending','in-progress','completed','cancelled')
            AND EXISTS (SELECT 1 FROM ${links} AS l
              WHERE l.value->>'kind'='url'
                AND CASE WHEN length(${target}) > ${taskPrefix.length + taskSuffix.length}
                  THEN ${target} = $2 || ${guid} || $3 AND ${validGuid}
                  ELSE FALSE END)
          ORDER BY updated_at DESC,id LIMIT 200`,
          [ownerId, taskPrefix, taskSuffix]
        );
        return rows.map(({ id, revision, status }) => ({ link: todoLink(id), revision, status }));
      }
    },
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
                  link: todoLink(id)
                }
              ]
            : [];
        });
      }
    }
  };
}

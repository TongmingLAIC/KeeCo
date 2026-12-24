import { isDeepStrictEqual as equal } from 'node:util';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ConnectionCoreStore, ConnectionsHost } from '@keeco/connections';
import type { PersonalTodo, Principal } from '@keeco/contracts';
import { credentialKey, type CredentialStore } from '@keeco/credentials';
import type { PersonalTasks as PersonalTodos } from '@keeco/plugins/composition/libraries/tasks';
import { personalTodoAccess, taskProvider } from './personal-todos.js';
import { fingerprint, todoLinks, type Link, type Pair } from './feishu-todo-links.js';
import {
  compare,
  eligible,
  fields,
  linkedTasks,
  localPatch,
  localValues,
  readRemote,
  remotePatch,
  restoreLinkPatch,
  taskUrl
} from './feishu-todo-merge.js';

type TodoPort = ReturnType<PersonalTodos['forInvocation']>;
type Owner = Extract<Principal, { kind: 'local-owner' | 'account' }>;
export type OwnTodos = (
  principal: Extract<Principal, { kind: 'local-owner' }>
) => TodoPort | undefined;
export type BackgroundTodos = () => Promise<{
  principal: Extract<Principal, { kind: 'local-owner' }>;
  installationId: string;
  service: PersonalTodos;
} | null>;
type Execution = {
  signal: AbortSignal;
  hostname: string;
  background: boolean;
  todos: (owner: string) => Promise<Local>;
};
type Options = {
  principalOf(request: FastifyRequest): Principal | null;
  capture(principal: Owner, installationId: string): Promise<() => Promise<void>>;
  credentials: CredentialStore;
  backgroundTodos?: BackgroundTodos;
  /** The person's own to-dos on a device. A server enters them through its request policy. */
  todos?: OwnTodos;
  connections: ConnectionsHost;
  core: ConnectionCoreStore;
  authorize(
    principal: Owner,
    installationId: string,
    hostname: string,
    connectionId: string
  ): Promise<string>;
  disabled(tenant: string, connection: string): Promise<readonly string[]>;
};
const target = { todoId: z.uuidv7(), connectionId: z.uuidv7() };
const restore = { id: z.uuidv7(), connectionId: z.uuidv7() };
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('tick') }),
  z.strictObject({ action: z.literal('disable'), id: z.uuidv7() }),
  z.strictObject({ action: z.literal('preview-link'), ...restore }),
  z.strictObject({ action: z.literal('restore-link'), ...restore, version: z.string().length(64) }),
  z.strictObject({ action: z.literal('preview'), ...target }),
  z.strictObject({
    action: z.literal('apply'),
    ...target,
    version: z.string().length(64),
    background: z.boolean().optional(),
    choice: z.partialRecord(z.enum(fields), z.enum(['local', 'feishu']))
  })
]);
type Apply = Extract<z.infer<typeof command>, { action: 'apply' }>;
const unavailable = () => Error('sync_unavailable');
const readId = 'read-task';
const patchId = 'task-v2-task-patch';

async function connect(
  o: Options,
  principal: Owner,
  installation: string,
  hostname: string,
  connectionId: string,
  verify: () => Promise<void>,
  signal: AbortSignal
) {
  const service = o.connections.invocation;
  if (!service) throw unavailable();
  const { tenantId, userId } = principal.scope;
  const externalId = await o.authorize(principal, installation, hostname, connectionId);
  const external = await o.core.externalAccountOf(externalId);
  if (
    !external?.tenantKey ||
    !external.subject ||
    external.subject.startsWith('app:') ||
    external.providerId !== 'feishu'
  )
    throw unavailable();
  const app = await o.core.appOf(external.providerAppId);
  if (!app || app.providerId !== 'feishu' || app.status !== 'active') throw unavailable();
  const identity = fingerprint([
    app.appId,
    app.clientId,
    externalId,
    external.tenantKey,
    external.subject
  ]);
  async function validate() {
    signal.throwIfAborted();
    const row = await o.core.connectionOf(connectionId);
    if (
      !row ||
      row.tenantId !== tenantId ||
      row.userId !== userId ||
      row.status !== 'active' ||
      !row.expiresAt ||
      row.providerId !== 'feishu' ||
      row.externalAccountId !== externalId ||
      row.providerAppId !== app!.appId ||
      !['oauth-pkce', 'device-code'].includes(row.authMethod) ||
      !row.grantedScopes.includes('task:task:read') ||
      !row.grantedScopes.some((s) => s === 'task:task:writeonly' || s === 'task:task:write') ||
      (row.enabledOperations.length &&
        ![readId, patchId].every((id) => row.enabledOperations.includes(id))) ||
      !equal(app, await o.core.appOf(app!.appId)) ||
      !equal(external, await o.core.externalAccountOf(externalId)) ||
      (await o.disabled(tenantId, connectionId)).some(
        (id) => id === 'tasks' || id === 'mcp-tasks-writing'
      )
    )
      throw unavailable();
    // A replaced credential may belong to a different Feishu user even during a refresh.
    const credential = await o.credentials.readRecord(
      tenantId,
      credentialKey('connection', connectionId)
    );
    if (
      !z
        .object({ subject: z.literal(external!.subject), tenant: z.literal(external!.tenantKey) })
        .safeParse(credential).success
    )
      throw unavailable();
    await verify();
    signal.throwIfAborted();
  }
  await validate();
  return {
    identity,
    validate,
    async read(guid: string) {
      const result = await service.invokeApplicationRead({
        principal,
        scope: principal.scope,
        connectorId: 'feishu-task',
        operationId: readId,
        connectionId,
        input: { taskGuid: guid },
        signal,
        validateResourceAuthority: validate
      });
      return readRemote(result.output, guid, external.subject);
    },
    async write(
      guid: string,
      data: NonNullable<ReturnType<typeof remotePatch>>,
      key: string,
      check: () => Promise<void>,
      markEffectStarted: () => void
    ) {
      const result = await service.invokeApplicationSync({
        principal,
        connectorId: 'feishu-mcp',
        operationId: patchId,
        operationVersion: '1.0.0',
        connectionId,
        signal,
        idempotencyKey: key,
        markEffectStarted,
        input: { arguments: { path: { task_guid: guid }, data } },
        validateResourceAuthority: async () => {
          await validate();
          await check();
        }
      });
      z.object({
        structuredContent: z.object({ task: z.object({ guid: z.literal(guid) }) })
      }).parse(result.output);
    }
  };
}

type Local = Awaited<ReturnType<typeof personalTodoAccess>>;
const ownTodos = (port: TodoPort, owner: string): Local => ({
  get: (id) => port.get(owner, id),
  list: (cursor) => port.list(owner, cursor),
  linked: (url) => port.linked(owner, 'url', url),
  update: (id, input) => port.update(owner, id, input)
});
async function localTask(todos: Local, owner: string, id: string, expected?: string) {
  const todo = await todos.get(id);
  const [guid] = linkedTasks(todo);
  if (!guid || (expected && guid !== expected) || !eligible(todo, owner)) throw unavailable();
  // Use the owner-only linked index as well as the full shared view, never a title match.
  const page = await todos.linked(taskUrl(guid));
  if (
    page.nextCursor ||
    page.todos.length !== 1 ||
    page.todos[0]!.id !== id ||
    page.todos[0]!.revision !== todo.revision
  )
    throw unavailable();
  return { todo, guid };
}

async function list(todos: Local, owner: string, links: Link[]) {
  const count = new Map<string, number>();
  const candidates: PersonalTodo[] = [];
  const restorable = new Set<string>();
  const approved = new Map(links.filter((link) => link.base).map((link) => [link.todoId, link]));
  let cursor: string | undefined;
  do {
    const page = await todos.list(cursor);
    for (const todo of page.todos) {
      for (const guid of linkedTasks(todo)) count.set(guid, (count.get(guid) ?? 0) + 1);
      if (eligible(todo, owner)) candidates.push(todo);
      else {
        const link = approved.get(todo.id);
        if (link && restoreLinkPatch(todo, owner, link.guid)) restorable.add(link.id);
      }
    }
    cursor = page.nextCursor;
  } while (cursor);
  return {
    links: links.map(({ id, todoId, connectionId, status, checked, guid, background }) => ({
      background,
      id,
      todoId,
      connectionId,
      status,
      checked,
      guid,
      ...(restorable.has(id) && !count.has(guid)
        ? { restorable: true, background: false, status: 'unavailable' as const }
        : {})
    })),
    candidates: candidates.flatMap((todo) => {
      const guid = linkedTasks(todo)[0]!;
      return count.get(guid) === 1 ? [{ todoId: todo.id, title: todo.title, guid }] : [];
    })
  };
}

async function run(
  o: Options,
  principal: Owner,
  execution: Execution,
  installation: string,
  action: z.infer<typeof command>
) {
  const { tenantId, userId } = principal.scope;
  const owner = principal.kind === 'local-owner' ? principal.ownerId : principal.accountId;
  const store = todoLinks(o.credentials, tenantId, [
    principal.kind,
    owner,
    userId,
    installation,
    ...(principal.kind === 'local-owner' ? [principal.deviceId] : [])
  ]);
  if (action.action === 'disable') {
    await store.disable(action.id);
    return { enabled: (await store.read()).links.length > 0 };
  }
  const { links, generation } = await store.read();
  if (action.action === 'tick' && !links.some((link) => !execution.background || link.background))
    return { enabled: false };
  const canRunInBackground = !!o.backgroundTodos && principal.kind === 'local-owner';
  if (action.action === 'apply' && action.background) {
    const local = await o.backgroundTodos?.();
    if (
      !local ||
      principal.kind !== 'local-owner' ||
      local.installationId !== installation ||
      local.principal.ownerId !== owner ||
      local.principal.deviceId !== principal.deviceId ||
      !equal(local.principal.scope, principal.scope)
    )
      throw unavailable();
  }
  const verify = await o.capture(principal, installation);
  if (action.action === 'list') {
    const data = await execution
      .todos(owner)
      .then((todos) => list(todos, owner, links))
      .catch(() => {
        if (!links.length) throw unavailable();
        // Even if Todos is disabled, owners must still be able to withdraw consent.
        return {
          links: links.map(({ id, connectionId, background }) => ({
            id,
            connectionId,
            background,
            status: 'unavailable'
          })),
          candidates: []
        };
      });
    await verify();
    return data;
  }
  const todos = await execution.todos(owner);
  const signal = AbortSignal.any([execution.signal, AbortSignal.timeout(40_000)]);
  if (action.action === 'preview-link' || action.action === 'restore-link') {
    const link = links.find(
      (row) => row.id === action.id && row.connectionId === action.connectionId
    );
    if (!link?.base || (link.lease?.until ?? 0) > Date.now()) throw unavailable();
    const { todoId, guid, connectionId } = link;
    const readLocal = async () => {
      const patch = restoreLinkPatch(await todos.get(todoId), owner, guid);
      if (!patch) throw unavailable();
      // The original URL must still be absent in the owner's full view, including shared items.
      if (!(await list(todos, owner, [link])).links[0]?.restorable) throw unavailable();
      return patch;
    };
    const patch = await readLocal();
    const account = await connect(
      o,
      principal,
      installation,
      execution.hostname,
      connectionId,
      async () => {
        await verify();
        if (!(await store.read()).links.some((item) => item.id === link.id)) throw unavailable();
      },
      signal
    );
    if (account.identity !== link.identity) throw unavailable();
    const remote = await account.read(guid);
    const version = fingerprint([
      'restore-link',
      owner,
      tenantId,
      installation,
      generation,
      link,
      patch,
      remote
    ]);
    if (action.action === 'preview-link') {
      if (!equal(patch, await readLocal())) throw unavailable();
      await account.validate();
      return { version, guid, localTitle: patch.title, remoteTitle: remote.values.title };
    }
    if (action.version !== version) throw unavailable();
    const lease = await store.acquire(link, generation, link);
    try {
      await lease.beforeWrite();
      if (!equal(patch, await readLocal())) throw unavailable();
      await account.validate();
      await lease.check();
      await todos.update(todoId, patch);
      await localTask(todos, owner, todoId, guid);
      // A restored URL is not consent to resume writes or reuse the old merge base.
      await lease.finish('unavailable', null, false);
      return { enabled: true, changed: true };
    } catch (error) {
      await lease.finish('uncertain', undefined, false).catch(() => {});
      throw error;
    }
  }
  async function inspect(
    todoId: string,
    connectionId: string,
    previous?: Link,
    checkPair?: () => Promise<void>
  ) {
    const { todo, guid } = await localTask(todos, owner, todoId, previous?.guid);
    if (previous && previous.connectionId !== connectionId) throw unavailable();
    const account = await connect(
      o,
      principal,
      installation,
      execution.hostname,
      connectionId,
      async () => {
        await verify();
        // Stopping a pair withdraws permission for subsequent reads too.
        await checkPair?.();
      },
      signal
    );
    const pair = { todoId, guid, connectionId, identity: account.identity };
    if (previous && previous.identity !== pair.identity) throw unavailable();
    const remote = await account.read(guid);
    const local = localValues(todo);
    const base = previous?.status === 'uncertain' ? undefined : previous?.base;
    const version = fingerprint([
      owner,
      tenantId,
      installation,
      generation,
      pair,
      previous,
      todo.revision,
      local,
      remote
    ]);
    return { account, pair, remote, todo, local, base, version };
  }

  async function synchronize(pair: Pair, previous?: Link, apply?: Apply) {
    const lease = await store.acquire(pair, generation, previous);
    let writing = false,
      changed = false;
    try {
      const {
        account,
        remote,
        todo,
        local,
        base,
        version,
        pair: live
      } = await inspect(pair.todoId, pair.connectionId, previous, lease.check);
      if (!equal(pair, live) || (apply && apply.version !== version)) throw unavailable();
      const { merged, conflicts } = compare(local, remote.values, base, apply?.choice);
      if (conflicts.length) {
        await lease.finish('conflict');
        return false;
      }
      const pull = localPatch(todo, merged);
      const push = remotePatch(remote, merged);
      const checkLocal = async () => {
        const current = await localTask(todos, owner, pair.todoId, pair.guid);
        if (current.todo.revision !== todo.revision) throw unavailable();
        await lease.check();
      };
      if (pull || push) {
        // Feishu v2 has no conditional PATCH. Narrow the race and verify the result on both sides.
        if (!equal(remote, await account.read(pair.guid))) throw unavailable();
        await checkLocal();
        await lease.beforeWrite();
        if (push) {
          await account.write(pair.guid, push, lease.token, checkLocal, () => {
            writing = true;
          });
          if (!equal((await account.read(pair.guid)).values, merged)) throw unavailable();
        }
        if (pull) {
          await account.validate();
          await checkLocal();
          writing = true;
          await todos.update(pair.todoId, pull);
          changed = true;
        }
        const final = await localTask(todos, owner, pair.todoId, pair.guid);
        if (
          !equal(merged, localValues(final.todo)) ||
          !equal(merged, (await account.read(pair.guid)).values)
        )
          throw unavailable();
      } else await checkLocal();
      await account.validate();
      await lease.finish('synced', merged, apply?.background);
      return changed;
    } catch (error) {
      await lease
        .finish(writing || previous?.status === 'uncertain' ? 'uncertain' : 'unavailable')
        .catch(() => {});
      if (apply) throw error;
      return changed;
    }
  }

  if (action.action === 'tick') {
    const due = links
      .filter(
        (item) =>
          item.status === 'synced' &&
          (!execution.background || item.background) &&
          item.checked <= Date.now() - 55_000 &&
          (!item.lease || item.lease.until <= Date.now())
      )
      .sort((a, b) => a.checked - b.checked)
      .slice(0, 4);
    const changed = await Promise.all(
      due.map((link) => {
        const { todoId, guid, connectionId, identity } = link;
        return synchronize({ todoId, guid, connectionId, identity }, link).catch(() => false);
      })
    );
    return { enabled: true, changed: changed.some(Boolean), checked: due.length };
  }
  const previous = links.find((item) => item.todoId === action.todoId);
  const view = await inspect(action.todoId, action.connectionId, previous);
  if (links.some((link) => link.guid === view.pair.guid && link.todoId !== action.todoId))
    throw unavailable();
  const { merged, conflicts } = compare(view.local, view.remote.values, view.base);
  if (action.action === 'preview')
    return {
      version: view.version,
      ...(canRunInBackground ? { background: previous?.background ?? false } : {}),
      local: view.local,
      feishu: view.remote.values,
      merged,
      conflicts
    };
  if (
    action.version !== view.version ||
    !equal(Object.keys(action.choice).sort(), [...conflicts].sort())
  )
    throw unavailable();
  const changed = await synchronize(view.pair, previous, action);
  return { enabled: true, changed };
}

export function registerFeishuTodoSync(app: FastifyInstance, o: Options) {
  const tasks = taskProvider();
  if (!tasks) return;
  const { watch: startTodoReminderPump } = tasks;
  const background = o.backgroundTodos;
  if (background) {
    const lifetime = new AbortController();
    let stop: ReturnType<typeof startTodoReminderPump> | undefined;
    app.addHook('onReady', async () => {
      stop = startTodoReminderPump(
        async () => {
          const local = await background();
          if (!local || lifetime.signal.aborted) return;
          const { principal, installationId, service } = local;
          await run(
            o,
            principal,
            {
              signal: lifetime.signal,
              hostname: '',
              background: true,
              todos: async (owner) =>
                ownTodos(service.forInvocation({ kind: 'background', principal }), owner)
            },
            installationId,
            { action: 'tick' }
          );
        },
        () => app.log.warn('Feishu task sync is unavailable')
      );
    });
    app.addHook('onClose', async () => {
      lifetime.abort();
      await stop?.();
    });
  }
  app.post(
    '/api/v1/standard-plugins/installations/:id/feishu-todo-sync',
    { logLevel: 'silent' },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const origin = URL.parse(request.headers.origin ?? '');
      if (
        !origin ||
        !['https:', 'http:'].includes(origin.protocol) ||
        origin.host !== request.headers.host
      )
        return reply.code(403).send();
      const principal = o.principalOf(request);
      if (!principal) return reply.code(401).send();
      if (principal.kind !== 'account' && principal.kind !== 'local-owner')
        return reply.code(403).send();
      const id = z.uuidv7().safeParse((request.params as { id: string }).id);
      const input = command.safeParse(request.body);
      if (!id.success || !input.success) return reply.code(400).send();
      try {
        return await run(
          o,
          principal,
          {
            signal: request.signal,
            hostname: request.hostname.toLowerCase(),
            background: false,
            todos: async (owner) => {
              const port = principal.kind === 'local-owner' ? o.todos?.(principal) : undefined;
              return port ? ownTodos(port, owner) : personalTodoAccess(request, owner);
            }
          },
          id.data,
          input.data
        );
      } catch {
        return reply.code(409).send({
          error: {
            code: 'todo_sync_review_required',
            message: '请重新核对账号、任务权限和两边的最新内容。'
          }
        });
      }
    }
  );
}

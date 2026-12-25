import type { FastifyInstance } from 'fastify';
import type { RunRecord } from '@keeco/agent-runtime';
import type { ApplicationInvocation, Principal } from '@keeco/contracts';
import { serveKernelRoutes } from '@keeco/plugin-platform/composition';
import type {
  KernelAdmission,
  KernelNotificationTarget,
  KernelTool,
  ShippedPlugin
} from '@keeco/plugin-platform/kernel';
import { createTodosPlugin, todosRelease, type TodoHost } from '@keeco/plugins/todos';
import type { SqliteDatabase } from '@keeco/storage';
import { openKernelHost, ownerPrincipal, type TestOwner } from './kernel-host.js';

/** The to-do plugin over a real SQLite file. `todos` acts for the owner in person. */
export async function openLocalTodos(
  db: SqliteDatabase,
  owner: TestOwner,
  options: {
    shipped?: ShippedPlugin;
    notifications?: KernelNotificationTarget;
    admission?: Partial<KernelAdmission>;
    meetingAction?: TodoHost['meetingAction'];
    around?<T>(work: () => Promise<T>): Promise<T>;
  } = {}
) {
  const {
    around = (work) => work(),
    meetingAction = async () => {
      throw new Error('no meeting');
    },
    ...rest
  } = options;
  const host = await openKernelHost(db, {
    owner,
    shipped: todosRelease,
    notifications: { create: async () => {} },
    offers: ['storage', 'jobs', 'notifications', 'tools', 'routes'],
    ...rest
  });
  const { plugin, service } = createTodosPlugin({
    enter: (invocation, permission, work) =>
      around(() =>
        host.kernel.run(
          todosRelease.packageKey,
          { principal: invocation.principal, origin: 'user', permission },
          work
        )
      ),
    meetingAction
  });
  await host.composition.mount({ name: todosRelease.packageKey, plugin });
  const principal = ownerPrincipal(owner);
  const tools = new Map<string, KernelTool>();
  host.kernel.tools.connect({
    registerOwnedContributions: (added) => added.forEach((tool) => tools.set(tool.id, tool)),
    principalOf: async () => null,
    proved: async () => ({ principal, origin: 'agent' })
  });
  const invocation = { kind: 'human', principal } satisfies ApplicationInvocation;
  return {
    ...host,
    service,
    invocation,
    todos: service.forInvocation(invocation),
    tools,
    callTool: (id: string, input: Record<string, unknown>, callId: string) =>
      tools.get(id)!.run(input, { id: 'run' } as RunRecord, undefined, {
        callId,
        native: { runId: 'run', callId: `tool:${callId}` } as never
      }),
    /** Serves the plugin's routes to `caller`. */
    serve(app: FastifyInstance, caller: () => Principal | null = () => principal) {
      app.addHook('onRequest', async (request) => {
        (request as { keecoPrincipal?: Principal | null }).keecoPrincipal = caller();
      });
      serveKernelRoutes(app, host.kernel.routes);
    }
  };
}

/** A change is accepted from the application's own origin only. */
export const sameOrigin = { host: 'keeco.test', origin: 'http://keeco.test' };

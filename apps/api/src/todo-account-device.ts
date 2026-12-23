import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { pgTransaction } from '@keeco/storage';
import { accountTodoCommandSchema } from '@keeco/contracts';
import { taskProvider, todoCommandPermissions } from './personal-todos.js';
import type { ResourceAuthentication, DeviceAuthorizationPort } from '@keeco/identity';
import type { SharedTasks as InternalTodos } from '@keeco/plugins/composition/libraries/tasks';
/** Narrow device-resource endpoint: actor is proved by the original device credential, never supplied in the body. */
export function registerAccountTodoDeviceRoute(
  app: FastifyInstance,
  deps: {
    pool: Pool;
    devices: DeviceAuthorizationPort;
    service: InternalTodos;
    withPolicy: <T>(
      proof: ResourceAuthentication,
      required: readonly string[],
      action: () => Promise<T>
    ) => Promise<T>;
  }
) {
  const tasks = taskProvider();
  if (!tasks) return;
  const revoked = () =>
    Object.assign(new Error('device_access_revoked'), {
      statusCode: 401,
      todoPublicMessage: '连接授权已失效。'
    });
  app.post('/api/v1/device-resources/todos', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const parsed = accountTodoCommandSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ error: { code: 'todo_invalid', message: '待办请求无效。' } });
    const key = /^Bearer ([A-Za-z0-9_-]+)$/.exec(request.headers.authorization ?? '')?.[1];
    const principal = key ? await deps.devices.resolveDevicePrincipal({ deviceKey: key }) : null;
    if (!principal)
      return reply
        .code(401)
        .send({ error: { code: 'device_access_revoked', message: '连接授权已失效。' } });
    try {
      const proof = {
        kind: 'device-resource' as const,
        accountId: principal.accountId,
        deviceId: principal.deviceId,
        generation: principal.generation
      };
      const required = todoCommandPermissions(
        parsed.data.action,
        parsed.data.action === 'create' ? parsed.data.body : undefined
      );
      return await deps.withPolicy(proof, required, () =>
        pgTransaction(deps.pool, async (tx) => {
          // Revocation and credential retirement serialize against these original authority rows.
          const guard = await tx.query(
            `SELECT d.id FROM identity_login_devices d JOIN identity_device_credential_generations g ON g.device_id=d.id WHERE d.id=$1 AND d.account_id=$2 AND d.blocked_at IS NULL AND g.generation=$3 AND g.retired_at IS NULL FOR SHARE OF d,g`,
            [principal.deviceId, principal.accountId, principal.generation]
          );
          if (!guard.rowCount) throw revoked();
          const live = await deps.devices.resolveDevicePrincipal({ deviceKey: key! });
          if (
            !live ||
            live.deviceId !== principal.deviceId ||
            live.accountId !== principal.accountId ||
            live.generation !== principal.generation
          )
            throw revoked();
          return deps.service.command(principal.accountId, parsed.data);
        })
      );
    } catch (error) {
      if (error instanceof Error && 'applicationPublicMessage' in error)
        return reply.code(403).send({
          error: { code: 'todos_access_denied', message: error.applicationPublicMessage }
        });
      const failure = tasks.refusal(error);
      if (failure)
        return reply
          .code(failure.status)
          .send({ error: { code: 'todo_access_failed', message: failure.message } });
      throw error;
    }
  });
}

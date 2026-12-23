import type { AccountResourceRegistration } from '../../../composition/slots/personal.account-resources.js';
import { mobileAccountTodoSchema } from '@keeco/contracts';
import { requestAccountTodos } from '../remote.js';

export const register: AccountResourceRegistration = (app, deps) => {
  app.post('/api/v1/account/resources/todos', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    if (request.headers.origin !== `${request.protocol}://${request.host}`)
      return reply.code(403).send();
    const body = mobileAccountTodoSchema.safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ error: { code: 'todo_invalid', message: '待办请求无效。' } });
    deps.requireActive();
    const result = await requestAccountTodos(
      { ...deps, owner: async () => deps.actor(request)?.ownerId ?? null },
      body.data
    );
    if (
      result &&
      typeof result === 'object' &&
      'ok' in result &&
      result.ok === false &&
      'status' in result
    )
      return reply.code(Number(result.status)).send({ error: result });
    return result;
  });
};

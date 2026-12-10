import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ownerItemStateSchema } from '@keeco/contracts';
import { OwnerItemError, type OwnerItemScope, type OwnerItems } from '@keeco/execution-plane';
import { isEntityId } from '@keeco/ids';
import { z } from 'zod';

const listQuery = z.strictObject({
  states: z
    .string()
    .transform((value) => value.split(','))
    .pipe(z.array(ownerItemStateSchema).min(1).max(7))
    .optional(),
  cursor: z.string().refine(isEntityId).optional()
});
const itemParams = z.strictObject({ id: z.string().refine(isEntityId) });

/** The owner's own view of the item ledger. Runs reach it through tools, never through these routes. */
export function registerOwnerItemRoutes(
  app: FastifyInstance,
  items: OwnerItems,
  ownerForRequest: (request: FastifyRequest) => OwnerItemScope | null
) {
  const guarded =
    (work: (owner: OwnerItemScope, request: FastifyRequest) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const owner = ownerForRequest(request);
      if (!owner) return reply.code(401).send({ error: { code: 'authentication_required' } });
      try {
        return await work(owner, request);
      } catch (error) {
        if (error instanceof z.ZodError)
          return reply.code(400).send({ error: { code: 'owner_item_invalid' } });
        if (error instanceof OwnerItemError)
          return reply.code(error.status).send({ error: { code: error.code } });
        throw error;
      }
    };
  app.get(
    '/api/v1/owner-items',
    guarded((owner, request) => items.list(owner, listQuery.parse(request.query)))
  );
  app.post(
    '/api/v1/owner-items',
    guarded(async (owner, request) => ({ item: await items.create(owner, request.body) }))
  );
  app.get(
    '/api/v1/owner-items/:id',
    guarded(async (owner, request) => {
      const item = await items.get(owner, itemParams.parse(request.params).id);
      if (!item) throw new OwnerItemError(404, 'owner_item_not_found');
      return { item };
    })
  );
  app.post(
    '/api/v1/owner-items/:id/respond',
    guarded(async (owner, request) => ({
      item: await items.respond(owner, itemParams.parse(request.params).id, request.body)
    }))
  );
  app.post(
    '/api/v1/owner-items/:id/update',
    guarded(async (owner, request) => ({
      item: await items.update(owner, itemParams.parse(request.params).id, request.body, {
        kind: 'owner'
      })
    }))
  );
}

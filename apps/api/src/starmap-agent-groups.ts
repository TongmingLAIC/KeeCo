import providers, {
  type AgentGroupProvider
} from '@keeco/plugins/composition/bindings/agent.groups';
import { optionalProvider } from '@keeco/plugins/composition/libraries/provider';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  starmapAgentGroupCreateSchema,
  starmapAgentGroupRemoveSchema,
  starmapAgentGroupUpdateSchema,
  type StarmapAgentDirectory,
  type StarmapAgentGroup,
  type StarmapAgentMember
} from '@keeco/contracts';
import {
  type AgentGroupStore,
  StarmapGroupError,
  type StarmapGroupScope
} from '@keeco/plugins/composition/libraries/agent-groups';

export const agentGroupProvider = () =>
  optionalProvider<AgentGroupProvider>(providers, 'agent.groups');

export interface GroupAccess {
  scope: StarmapGroupScope;
  canManage: boolean;
  withUse?<T>(work: () => Promise<T>): Promise<T>;
  recheck?(
    groups: StarmapAgentGroup[]
  ): Promise<Pick<StarmapAgentDirectory, 'groups' | 'candidates'>>;
  members(): Promise<StarmapAgentMember[]>;
  enterpriseGroups?(): Promise<NonNullable<StarmapAgentDirectory['enterpriseGroups']>>;
}

export function registerStarmapGroupRoutes(
  app: FastifyInstance,
  open: () => Promise<AgentGroupStore> | AgentGroupStore,
  resolve: (request: FastifyRequest) => Promise<GroupAccess | null>
) {
  const withUse = <T>(access: GroupAccess, perform: () => Promise<T>) =>
    access.withUse ? access.withUse(perform) : perform();
  const path = '/api/v1/starmap/agent-groups';
  const groupId = (request: FastifyRequest) =>
    z.object({ id: z.uuidv7() }).parse(request.params).id;
  const guarded =
    (
      manage: boolean,
      work: (
        groups: AgentGroupStore,
        access: GroupAccess,
        request: FastifyRequest,
        reply: FastifyReply
      ) => Promise<unknown>
    ) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      reply.header('cache-control', 'private, no-store');
      const access = await resolve(request);
      if (!access) return reply.code(403).send({ error: { code: 'starmap_access_denied' } });
      if (manage && !access.canManage)
        return reply.code(403).send({ error: { code: 'starmap_management_denied' } });
      try {
        const groups = await open();
        return await work(groups, access, request, reply);
      } catch (error) {
        if (error instanceof z.ZodError)
          return reply.code(400).send({ error: { code: 'starmap_group_invalid' } });
        if (error instanceof StarmapGroupError)
          return reply.code(error.status).send({ error: { code: error.code } });
        throw error;
      }
    };

  app.get(
    path,
    guarded(false, async (groups, access) => {
      const [candidates, enterpriseGroups] = await Promise.all([
        access.members(),
        access.enterpriseGroups?.()
      ]);

      const listed = await withUse(access, () => groups.list(access.scope, candidates));
      const visible = access.recheck
        ? await access.recheck(listed)
        : { candidates, groups: listed };
      return {
        ...visible,
        canManage: access.canManage,
        ...(enterpriseGroups ? { enterpriseGroups } : {})
      } satisfies StarmapAgentDirectory;
    })
  );
  app.post(
    path,
    guarded(true, async (groups, access, request) => {
      const input = starmapAgentGroupCreateSchema.parse(request.body);
      const members = await access.members();
      return { group: await withUse(access, () => groups.create(access.scope, input, members)) };
    })
  );
  app.patch(
    path + '/:id',
    guarded(true, async (groups, access, request) => {
      const id = groupId(request);
      const input = starmapAgentGroupUpdateSchema.parse(request.body);
      const members = await access.members();
      return {
        group: await withUse(access, () => groups.update(access.scope, id, input, members))
      };
    })
  );
  app.post(
    path + '/:id/remove',
    guarded(true, async (groups, access, request, reply) => {
      const id = groupId(request);
      const { version } = starmapAgentGroupRemoveSchema.parse(request.body);
      await withUse(access, () => groups.remove(access.scope, id, version));
      return reply.code(204).send();
    })
  );
}

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ReserveExperienceId } from './memory-library-experience-ids.js';
import { StandardPluginError, type StandardActor } from '@keeco/plugin-platform';
import { McpBoundaryError } from '@keeco/protocol-mcp';
import { memoryHost } from '@keeco/plugins/composition/libraries/memory-host';
import {
  experienceActionSchema,
  ExperienceError
} from '@keeco/plugins/composition/libraries/memory-experience';
import type { StandardMcpSession } from './standard-mcp-session.js';
import {
  authorizeLibraryTools,
  withLibraryOperation,
  type LibrarySource
} from './memory-library-tools.js';

export function registerLibraryExperiences(
  app: FastifyInstance,
  session: StandardMcpSession,
  resolveActor: (request: FastifyRequest) => StandardActor | null | Promise<StandardActor | null>,
  source: LibrarySource,
  reserveExperienceId: ReserveExperienceId
) {
  if (!memoryHost) return;
  const { executeExperienceAction, experienceOperations } = memoryHost;
  const writing = new Set<string>();
  app.post<{ Params: { id: string } }>(
    '/api/v1/standard-plugins/mcp-registrations/:id/experience',
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const actor = await resolveActor(request);
      if (!actor) return reply.code(401).send({ error: { code: 'unauthenticated' } });
      const parsed = experienceActionSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: { code: 'invalid_request' } });
      const input = parsed.data;
      try {
        const { call } = await authorizeLibraryTools(session, actor, request.params.id, source, [
          'operation_begin',
          ...experienceOperations[input.action],
          'operation_close'
        ]);
        const mode = ['create', 'saveSkill'].includes(input.action) ? 'write' : 'read';
        const run = async () => {
          const command =
            input.action === 'create'
              ? {
                  action: input.action,
                  experience: input.experience,
                  id: await reserveExperienceId(
                    actor.tenantId,
                    actor.subjectId,
                    request.params.id,
                    input.idempotencyKey,
                    input.experience
                  )
                }
              : input;
          return withLibraryOperation(call, mode, (invoke) =>
            executeExperienceAction(invoke, command)
          );
        };
        if (mode === 'read') return await run();
        // Serialize name checks and non-overwriting writes for this connection.
        const key = request.params.id;
        if (writing.has(key)) throw new ExperienceError('experience_busy', 409);
        writing.add(key);
        try {
          return await run();
        } finally {
          writing.delete(key);
        }
      } catch (e) {
        if (e instanceof ExperienceError)
          return reply.code(e.status).send({ error: { code: e.code } });
        if (e instanceof StandardPluginError && ['unauthorized', 'not_found'].includes(e.code))
          return reply.code(404).send({ error: { code: 'library_not_found' } });
        if (e instanceof McpBoundaryError && e.code !== 'library_read_failed')
          return reply.code(403).send({ error: { code: 'library_unavailable' } });
        return reply.code(502).send({ error: { code: 'experience_request_failed' } });
      }
    }
  );
}

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { RunRecord } from '@keeco/agent-runtime';
import type { DocumentActor } from '@keeco/document';
import { readingPositionOf, type SessionStore } from '@keeco/plugins/sessions';

/** A run counts as the actor's Office Use writer only when the actor started it in a session. */
export function officeUseRunReader(runs: { getRun(id: string): Promise<RunRecord | null> }) {
  return async (actor: DocumentActor, runId: string) => {
    const run = await runs.getRun(runId);
    const sessionId = run?.input.sessionContext?.sessionId;
    if (
      !sessionId ||
      run?.tenantId !== actor.tenantId ||
      run.binding?.principal.subject.kind !== 'user' ||
      run.binding.principal.subject.id !== actor.userId
    )
      return null;
    return { sessionId, status: run.status };
  };
}

export function officeUseSessionReader(
  sessions: Pick<SessionStore, 'getSession' | 'listMemberships'>
) {
  return async (actor: DocumentActor, sessionId: string) => {
    const [session, members] = await Promise.all([
      sessions.getSession(actor, sessionId),
      sessions.listMemberships(actor, sessionId)
    ]);
    return Boolean(session && readingPositionOf(session, members, 'human', actor.userId));
  };
}

export function registerOfficeUseWriteRoutes(
  app: FastifyInstance,
  options: {
    writes: { list(actor: DocumentActor, sessionId: string): Promise<readonly unknown[]> };
    resolveActor(request: FastifyRequest): DocumentActor | null;
    canReadSession(actor: DocumentActor, sessionId: string): Promise<boolean>;
    available(): boolean;
    /** The host's document read policy, held while the feed is read. */
    admit?<T>(request: FastifyRequest, actor: DocumentActor, read: () => Promise<T>): Promise<T>;
  }
) {
  app.get<{ Params: { sessionId: string } }>(
    '/api/v1/office/writes/:sessionId',
    async (request, reply) => {
      const actor = options.resolveActor(request);
      if (!actor) return reply.code(401).send({ code: 'unauthorized' });
      const { sessionId } = request.params;
      if (!(await options.canReadSession(actor, sessionId)))
        return reply.code(404).send({ code: 'not_found' });
      if (!options.available()) return reply.code(503).send({ code: 'office_unavailable' });
      const read = () => options.writes.list(actor, sessionId);
      const writes = await (options.admit ? options.admit(request, actor, read) : read());
      return reply.header('Cache-Control', 'no-store').send({ writes });
    }
  );
}

import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { PeerSessionCreateResultSchema } from '@keeco/contracts';
import { PeerTrustError } from '@keeco/identity';
import { ProjectError, type ProjectActor } from '@keeco/plugins/sessions';
import { effectiveRole, roleAllows } from '@keeco/session';
import { projectApplicationFailureOf } from './project-application-policy.js';
import type { SessionRouteOptions } from './sessions.js';

export async function createPeerSession(
  app: FastifyInstance,
  routes: SessionRouteOptions,
  actor: ProjectActor,
  input: {
    pairingId: string;
    sourceDeviceId: string;
    commandKey: string;
    projectId?: string | undefined;
  },
  withProjectAccess: (<T>(task: () => Promise<T>) => Promise<T>) | undefined
) {
  const { pairingId, sourceDeviceId, commandKey, projectId } = input;
  const create = async () => {
    // The session store binds projectId in the request digest. Reusing a key
    // for another target must hit that same receipt and conflict.
    const command = createHash('sha256')
      .update(JSON.stringify([pairingId, sourceDeviceId, commandKey]))
      .digest('hex');
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/sessions',
      payload: {
        commandKey: 'peer-create:' + command,
        title: '新的会话',
        ...(projectId ? { projectId } : {})
      }
    });
    if (response.statusCode !== 201)
      throw new PeerTrustError(
        response.json().error?.code ?? 'peer_service_unavailable',
        response.statusCode
      );
    return PeerSessionCreateResultSchema.parse(response.json());
  };
  if (projectId === undefined) return create();
  const projects = routes.projects;
  if (!projects || !withProjectAccess) throw new PeerTrustError('peer_operation_unavailable', 503);
  try {
    return await withProjectAccess(() =>
      projects.withActiveProject(actor, projectId, async () => {
        const result = await create();
        const links = await projects.sessionProjects(actor, [result.sessionId]);
        const members = await routes.store.listMemberships(actor, result.sessionId);
        const role = effectiveRole(members, 'human', actor.userId);
        if (!role || !roleAllows(role, 'session.read') || links[result.sessionId] !== projectId)
          throw new PeerTrustError('peer_resource_denied');
        return result;
      })
    );
  } catch (error) {
    if (error instanceof ProjectError || projectApplicationFailureOf(error))
      throw new PeerTrustError('peer_resource_denied');
    throw error;
  }
}

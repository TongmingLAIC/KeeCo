import { unavailableSessionRunPorts } from '@keeco/plugins/composition';
import {
  SessionService,
  type SessionExecutionPort,
  type SessionServiceOptions
} from '@keeco/plugins/sessions';
import type { FastifyInstance } from 'fastify';
import type { Host } from './host.js';
import type { SessionRouteOptions } from './sessions.js';

/** What a host supplies for its session service. Without an execution port every run is refused. */
export type HostSessionService = Omit<
  SessionServiceOptions,
  'onDeliveryError' | 'leadingCommands' | 'execution'
> & {
  execution?: SessionExecutionPort;
  commandPlugins?: SessionRouteOptions['commandPlugins'];
};

/**
 * The one session service of a host. The session routes and the host's
 * session loop share this instance, so there is one kick and one draft owner.
 */
export function createSessionService(
  app: FastifyInstance,
  options: HostSessionService
): SessionService {
  const { commandPlugins, execution, ...own } = options;
  return new SessionService({
    ...own,
    onDeliveryError: (error, input) =>
      app.log.error({ err: error, ...input }, 'Session input delivery failed'),
    execution: execution ?? unavailableSessionRunPorts().execution,
    ...(commandPlugins
      ? {
          leadingCommands: (actor: { tenantId: string; userId: string }, text: string) =>
            commandPlugins.enabled(
              {
                tenantId: actor.tenantId,
                subjectId: actor.userId,
                subjectKind: 'user'
              },
              text
            )
        }
      : {})
  });
}

/** The session routes' options on any host: the actor and the workspace come from the host. */
export function sessionRouteOptions(
  host: Pick<Host, 'actor' | 'workspaceId'>,
  own: Omit<SessionRouteOptions, 'resolveActor' | 'workspaceId'>
): SessionRouteOptions {
  return { ...own, workspaceId: host.workspaceId, resolveActor: host.actor };
}

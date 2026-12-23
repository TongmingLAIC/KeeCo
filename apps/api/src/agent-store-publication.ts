import type { FastifyRequest } from 'fastify';
import type { Principal } from '@keeco/contracts';
import { AppStoreError } from '@keeco/plugin-platform/resources';
import type { AgentPublicationSource } from '@keeco/plugins/composition/libraries/publication/agent';
import type { PluginResourceServices } from '@keeco/plugins/composition';
import {
  AgentPlatformError,
  type AgentLifecycleService,
  type AgentPlatformStore
} from '@keeco/agent-platform';
import { resolvePluginResourcePrincipal } from './plugin-resources.js';
import { sameOrigin } from './management-credentials.js';

/** Keep authenticated account/proof; scope comes from the already-verified resource/management actor. */
export function agentAuthoringPrincipal(request: FastifyRequest): Principal | null {
  const principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal ?? null;
  const session = request.sessionPrincipal;
  if (principal?.kind === 'account' && session?.accountId === principal.accountId)
    return { ...principal, scope: { tenantId: session.user.tenantId, userId: session.user.id } };
  return principal;
}

/** The existing explicit publish command owns this bridge; saving/building never calls it. */
export function agentStorePublisher(
  source: AgentPublicationSource,
  store: AgentPlatformStore,
  lifecycle: AgentLifecycleService,
  services: PluginResourceServices,
  current: () => PluginResourceServices | undefined
) {
  return async (
    request: FastifyRequest,
    command: Parameters<AgentLifecycleService['publishRelease']>[0]
  ) => {
    if (current() !== services) throw new AppStoreError('app_store_unavailable');
    if (!request.localActor && !sameOrigin(request)) throw new AppStoreError('app_store_forbidden');
    const principal = agentAuthoringPrincipal(request);
    const authenticated = resolvePluginResourcePrincipal(request);
    if (!principal || !authenticated) throw new AppStoreError('app_store_unauthenticated');
    const body = (request.body ?? {}) as {
      visibility?: unknown;
      enterpriseId?: unknown;
      dependencyBindings?: Parameters<AgentPublicationSource['publish']>[0]['dependencyBindings'];
    };
    const enterpriseId = (request.query as { enterpriseId?: unknown }).enterpriseId;
    if (
      body.visibility !== undefined &&
      body.visibility !== 'owner' &&
      body.visibility !== 'public'
    )
      throw new AppStoreError('app_store_invalid');
    if (
      (enterpriseId !== undefined && (typeof enterpriseId !== 'string' || !enterpriseId)) ||
      (body.enterpriseId !== undefined && body.enterpriseId !== enterpriseId)
    )
      throw new AppStoreError('app_store_invalid');
    const visibility = body.visibility === 'public' ? 'public' : 'owner';
    const owner = await services.management.resolveOwner(
      authenticated,
      enterpriseId as string | undefined
    );
    await source.authorizeResource(principal, command.tenantId, command.agentId, owner);
    if (command.audience && command.audience !== 'store')
      throw new AgentPlatformError(
        'agent_admission_forbidden',
        'Personal-use releases are not market publications.'
      );
    const existing = (await store.listReleases(command.tenantId, command.agentId)).find(
      (release) =>
        release.revisionId === command.revisionId &&
        release.channel === command.channel &&
        release.audience === 'store'
    );
    if (existing && (await store.getRevocationForRelease(command.tenantId, existing.id)))
      throw new AgentPlatformError('agent_release_revoked', '此版本已撤销，请生成新版本后发布。');
    const result = existing
      ? { release: existing, replayed: true }
      : await lifecycle.publishRelease(command);
    let receipt: Awaited<ReturnType<AgentPublicationSource['publish']>>;
    try {
      receipt = await source.publish({
        principal,
        owner,
        release: result.release,
        visibility,
        ...(body.dependencyBindings !== undefined
          ? { dependencyBindings: body.dependencyBindings }
          : {})
      });
    } catch (error) {
      // publishRelease already inserted the release row: a failed store
      // publication must not leave a live orphan release. Revocation is the
      // only release invalidation path (releases are append-only); it must not
      // mask the publication error, which still propagates.
      if (!result.replayed) {
        try {
          await lifecycle.revokeRelease({
            tenantId: command.tenantId,
            agentId: command.agentId,
            releaseId: result.release.id,
            reasonCode: 'publish-failed',
            actor: command.actor
          });
        } catch (compensationError) {
          (error as { cause?: unknown }).cause = compensationError;
        }
      }
      throw error;
    }
    return { ...result, store: { status: 'published', ...receipt } };
  };
}

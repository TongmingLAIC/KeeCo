import type { FastifyRequest } from 'fastify';
import type { ResourceIdentity, ResourceIdentitySource } from '@keeco/identity';
import {
  AgentPlatformError,
  WorkflowInstallationService,
  type AgentPlatformStore,
  type WorkflowInstallationActor
} from '@keeco/plugins/agents';

/** Account proof owns the installation. The existing resource-actor adapter
 * selects a live member for the target; neither a member ID nor a client field
 * can establish an independent account identity. */
export function createWorkflowInstallationHost(options: {
  readIdentity(source: ResourceIdentitySource): Promise<ResourceIdentity | null>;
  platform: AgentPlatformStore;
  authorize(actor: { tenantId: string; userId: string }, permission: string): Promise<boolean>;
}) {
  const service = new WorkflowInstallationService(options.platform, {
    async authorize(actor, target) {
      const identity = await options.readIdentity({
        user: { id: actor.subjectId, tenantId: actor.tenantId }
      });
      if (
        !identity ||
        !actor.accountId ||
        identity.accountId !== actor.accountId ||
        !identity.members.some(
          (member) => member.id === actor.subjectId && member.tenant_id === actor.tenantId
        )
      )
        return false;
      const workflow = await options.platform.getWorkflow(actor.tenantId, target.workflowId);
      return (
        workflow?.createdBy === actor.subjectId &&
        options.authorize(
          {
            tenantId: actor.tenantId,
            userId: actor.subjectId
          },
          'workspace.access'
        )
      );
    }
  });
  const resolveActor = async (
    request: FastifyRequest
  ): Promise<WorkflowInstallationActor | null> => {
    const principal = request.sessionPrincipal;
    if (!principal) return null;
    const identity = await options.readIdentity(
      principal.accountAuthentication
        ? { account: principal.accountAuthentication }
        : { user: { id: principal.user.id, tenantId: principal.user.tenantId } }
    );
    if (!identity?.personal || !identity.accountId) return null;
    return {
      accountId: identity.accountId,
      tenantId: principal.user.tenantId,
      subjectId: principal.user.id
    };
  };
  return {
    service,
    resolveActor,
    async resolveInstallation(request: FastifyRequest, id: string, version: number) {
      const actor = await resolveActor(request);
      if (!actor)
        throw new AgentPlatformError(
          'workflow_installation_not_authorized',
          'Verified account required'
        );
      const { runtime } = await service.resolve(actor, id, version);
      return { workflowId: runtime.workflowId, runtimeRevisionId: runtime.id };
    }
  };
}

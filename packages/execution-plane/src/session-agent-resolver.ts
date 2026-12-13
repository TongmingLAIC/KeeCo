import type { AgentLifecycleService } from '@keeco/plugins/agents';
import type {
  AgentSubmissionReference,
  AgentPinAuthority,
  ExecutionPrincipal
} from '@keeco/agent-runtime';

/** API and workers resolve exactly the same installed revision before Session admission. */
export function createSessionAgentResolver(
  lifecycle: Pick<AgentLifecycleService, 'resolveInstalledConfig'>,
  installedAgents?: Pick<AgentPinAuthority, 'resolveInstalledRelease'>
) {
  return async (
    tenantId: string,
    agentId: string,
    selection?: {
      installationId?: string;
      installationRevisionId?: string;
      principal: ExecutionPrincipal;
    }
  ): Promise<AgentSubmissionReference> => {
    if (selection?.installationId) {
      if (!installedAgents || selection.principal.tenantId !== tenantId)
        throw new Error('agent_selection_unavailable');
      const installed = await installedAgents.resolveInstalledRelease({
        tenantId,
        agentId,
        installationId: selection.installationId,
        ...(selection.installationRevisionId
          ? { installationRevisionId: selection.installationRevisionId }
          : {}),
        principal: selection.principal
      });
      if (
        installed.installation.id !== selection.installationId ||
        (selection.installationRevisionId !== undefined &&
          installed.storeInstallation?.installationRevisionId !== selection.installationRevisionId)
      )
        throw new Error('agent_installation_selection_mismatch');
      return {
        agentId,
        installationId: installed.installation.id,
        ...(installed.spec.capabilityPolicy === 'session' &&
        !installed.graph &&
        !installed.storeInstallation
          ? { sessionCapabilities: true as const }
          : {}),
        ...(installed.storeInstallation
          ? { installationRevisionId: installed.storeInstallation.installationRevisionId }
          : {}),
        expected: {
          installationVersion: installed.installation.version,
          releaseId: installed.release.id,
          revisionId: installed.revision.id,
          revisionDigest: installed.revision.revisionDigest
        }
      };
    }
    const installed = await lifecycle.resolveInstalledConfig({
      tenantId,
      agentId,
      allowGraph: true
    });
    return {
      agentId: installed.installation.agentId,
      ...('capabilityPolicy' in installed.canonicalSpec &&
      installed.canonicalSpec.capabilityPolicy === 'session'
        ? { sessionCapabilities: true as const }
        : {}),
      installationId: installed.installation.id,
      expected: {
        installationVersion: installed.installation.version,
        releaseId: installed.release.id,
        revisionId: installed.revision.id,
        revisionDigest: installed.revision.revisionDigest
      }
    };
  };
}

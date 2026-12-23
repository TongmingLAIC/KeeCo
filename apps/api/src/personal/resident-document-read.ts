import type { RunRecord } from '@keeco/agent-runtime';
import type { officeUseAuthorizer } from '@keeco/plugins/composition/libraries/documents/session-authority';
import type { ResidentAgentStore } from '../resident-agent-store.js';

export function residentDocumentRead(
  residents: Pick<ResidentAgentStore, 'byAgent'>,
  authorize: ReturnType<typeof officeUseAuthorizer>
) {
  return async (run: RunRecord, args: Record<string, unknown>) => {
    const principal = run.input.principal;
    const agent = run.binding?.agent;
    const input = args.arguments;
    if (
      args.operation !== 'inspect' ||
      !input ||
      typeof input !== 'object' ||
      !('documentId' in input) ||
      typeof input.documentId !== 'string' ||
      !input.documentId ||
      !agent ||
      agent.capabilityPolicy !== 'session' ||
      agent.storeInstallation ||
      run.binding?.graph ||
      run.binding?.agentDebug ||
      run.binding?.catalogConsultation ||
      !principal?.localOwnerAuthentication ||
      principal.source !== 'trusted-local' ||
      principal.subject.kind !== 'user' ||
      principal.delegatedBy ||
      principal.peerAccess ||
      !run.input.sessionContext ||
      run.parentRunId ||
      run.input.sessionContext.parentRunId
    )
      return false;
    const resident = await residents.byAgent(run.tenantId, agent.agentId);
    if (
      !resident ||
      resident.status !== 'active' ||
      resident.agentId !== agent.agentId ||
      resident.installationId !== agent.installationId ||
      resident.ownerId !== principal.localOwnerAuthentication.ownerId ||
      resident.ownerUserId !== principal.subject.id
    )
      return false;
    // A missing selection normally permits full-document access. It cannot open this lane.
    const scopes = await authorize({
      runId: run.id,
      principal: {
        tenantId: run.tenantId,
        workspaceId: run.workspaceId,
        subjectKind: 'user',
        subjectId: principal.subject.id
      }
    });
    return (
      !!scopes?.some((s) => s.documentId === input.documentId && s.intent === 'analyze') &&
      scopes.every((s) => s.intent === 'analyze')
    );
  };
}

import { isDeepStrictEqual } from 'node:util';
import { sameLocalOwnerExecutionAuthority } from '@keeco/contracts';
import type { RunStore } from '@keeco/agent-runtime';
import type { SqliteDatabase } from '@keeco/storage';
import {
  parseResourceMemoryMaterials,
  type ResourceMemoryProvider,
  type ResourceMemoryRequest
} from '@keeco/memory/portable';
import {
  assertSessionMaintenanceRequestScope,
  assertSessionMaintenanceEvidenceScope,
  sessionEvidenceReceiptValue,
  sessionEvidenceMatchesReceipt,
  type SessionMaintenanceSourceAuthorizer
} from '@keeco/execution-plane';

/** Original memory receipts remain conversation facts. Maintenance uses the
 * current Session owner and original memory domain, never an execution Run. */
export function createLocalMemoryMaintenanceAuthorizer(options: {
  db: Pick<SqliteDatabase, 'withLifecycleCommitGuard'>;
  runs: Pick<RunStore, 'getHistorySource' | 'readToolEvidence'>;
  memory(): ResourceMemoryProvider | null;
  owner(): Promise<{ ownerId: string; deviceId: string; tenantId: string; userId: string } | null>;
}): SessionMaintenanceSourceAuthorizer {
  return async (request, entries, signal, sourceScope) => {
    signal?.throwIfAborted();
    assertSessionMaintenanceRequestScope(sourceScope, request);
    return options.db.withLifecycleCommitGuard(sourceScope, async () => {
      const decisions: (boolean | 'unsupported')[] = [];
      const revalidate: (() => Promise<void>)[] = [];
      for (const entry of entries) {
        const assertScope = () => {
          signal?.throwIfAborted();
          assertSessionMaintenanceEvidenceScope(sourceScope, request, entry);
        };
        assertScope();
        const memory = options.memory();
        if (!memory?.authorizeHistory) throw new Error('memory_maintenance_owner_unavailable');
        if (!options.runs.getHistorySource || !options.runs.readToolEvidence)
          throw new Error('memory_maintenance_ledger_unavailable');
        const readOrigin = options.runs.getHistorySource.bind(options.runs);
        const readReceipt = options.runs.readToolEvidence.bind(options.runs);
        const origin = await readOrigin(entry.runId);
        const principal = request.principal,
          originalPrincipal = origin?.input.principal;
        if (
          !origin ||
          origin.id !== entry.runId ||
          origin.tenantId !== principal.tenantId ||
          origin.workspaceId !== principal.workspaceId ||
          origin.input.sessionContext?.sessionId !== request.sessionId ||
          principal.subject.kind !== 'user' ||
          originalPrincipal?.subject.kind !== 'user' ||
          originalPrincipal.subject.id !== principal.subject.id ||
          originalPrincipal.tenantId !== origin.tenantId ||
          originalPrincipal.workspaceId !== origin.workspaceId ||
          principal.peerAccess ||
          originalPrincipal.peerAccess ||
          !isDeepStrictEqual(originalPrincipal, origin.binding?.principal) ||
          !sameLocalOwnerExecutionAuthority(
            principal.localOwnerAuthentication,
            originalPrincipal.localOwnerAuthentication
          ) ||
          !origin.binding?.tools.some((tool) => tool.capability === 'memory.read')
        )
          throw new Error('memory_maintenance_origin_denied');
        const expectedOrigin = structuredClone(origin);
        const receipt = await readReceipt(origin.id, entry.callId);
        if (!receipt || !sessionEvidenceMatchesReceipt(entry, receipt))
          throw new Error('memory_maintenance_receipt_changed');
        const expectedReceipt = structuredClone(receipt);
        const value = sessionEvidenceReceiptValue(entry.content);
        if (Object.keys(value).length !== 1 || typeof value.text !== 'string') {
          decisions.push('unsupported');
          continue;
        }
        const recorded =
          value.text === '' ? null : parseResourceMemoryMaterials(JSON.parse(value.text));
        const resourceRequest: ResourceMemoryRequest = {
          tenantId: principal.tenantId,
          userId: principal.subject.id,
          sessionId: request.sessionId,
          ...(principal.delegatedBy ? { delegated: true } : {}),
          ...(signal ? { signal } : {})
        };
        const verify = async () => {
          assertScope();
          if (options.memory() !== memory) throw new Error('memory_maintenance_owner_unavailable');
          if (
            !isDeepStrictEqual(await readOrigin(origin.id), expectedOrigin) ||
            !isDeepStrictEqual(await readReceipt(origin.id, entry.callId), expectedReceipt)
          )
            throw new Error('memory_maintenance_source_changed');
          const owner = await options.owner();
          if (
            !owner ||
            owner.ownerId !== principal.localOwnerAuthentication?.ownerId ||
            owner.deviceId !== principal.localOwnerAuthentication.deviceId ||
            owner.tenantId !== principal.tenantId ||
            owner.userId !== principal.subject.id
          )
            throw new Error('memory_maintenance_access_denied');
          assertScope();
          if (options.memory() !== memory) throw new Error('memory_maintenance_owner_unavailable');
        };
        await verify();
        const allowed = await memory.authorizeHistory(resourceRequest, recorded);
        await verify();
        decisions.push(allowed);
        if (allowed)
          revalidate.push(async () => {
            await verify();
            if (!(await memory.authorizeHistory!(resourceRequest, recorded)))
              throw new Error('memory_maintenance_source_denied');
            await verify();
          });
      }
      for (const check of revalidate) await check();
      signal?.throwIfAborted();
      assertSessionMaintenanceRequestScope(sourceScope, request);
      return decisions;
    });
  };
}

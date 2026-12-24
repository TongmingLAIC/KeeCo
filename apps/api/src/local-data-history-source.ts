import { isDeepStrictEqual } from 'node:util';
import { sameLocalOwnerExecutionAuthority } from '@keeco/contracts';
import type { ExecutionPrincipal, RunRecord, SessionToolEvidence } from '@keeco/agent-runtime';
import {
  assertSessionEvidenceSourceScope,
  assertSessionMaintenanceEvidenceScope,
  type SessionMaintenanceSourceAuthorizer,
  sessionEvidenceMatchesReceipt,
  sessionEvidenceReceiptValue,
  type SessionEvidenceOptions
} from '@keeco/execution-plane';
import {
  recordedDataResultSources,
  resolveDataSourceOperation
} from './local-data-model-sources.js';

import {
  dataHistorySourceAuthority,
  type DataHistorySourceContext,
  type DataMaintenanceSourceContext,
  type SourceOptions
} from '@keeco/plugins/composition/libraries/analysis/ports';
export {
  dataHistorySourceAuthority,
  type DataHistorySourceContext,
  type DataHistorySourceConsumer,
  type DataHistorySourceMaterial,
  type DataMaintenanceSourceContext,
  type DataMaintenanceSourceConsumer
} from '@keeco/plugins/composition/libraries/analysis/ports';
type SourceAccess<Context> = {
  principal: ExecutionPrincipal | null | undefined;
  tenantId: string;
  workspaceId: string;
  sessionId: string | undefined;
  excludedRunId?: string;
  assert(entry: SessionToolEvidence): void;
  context(sourceRun: RunRecord, entry: SessionToolEvidence): Context;
};

/** Both access paths authenticate the same original ledger and resource facts.
 * The supplied original reader scope proves Session access, never a resource grant. */
function originalDataSources<Context>(options: SourceOptions<Context>) {
  return async (
    access: SourceAccess<Context>,
    entries: readonly SessionToolEvidence[],
    signal?: AbortSignal
  ) => {
    signal?.throwIfAborted();
    const decisions: (boolean | 'unsupported')[] = [];
    for (const entry of entries) {
      if (!entry.tool.startsWith('data.') && !entry.tool.startsWith('app.')) {
        decisions.push('unsupported');
        continue;
      }
      access.assert(entry);
      if (!options.runs.readToolEvidence) throw new Error('data_history_ledger_unavailable');
      const readReceipt = options.runs.readToolEvidence.bind(options.runs);
      const sourceRun = await options.runs.getRun(entry.runId);
      const sourcePrincipal = sourceRun?.input.principal;
      const accessPrincipal = access.principal;
      if (
        !sourceRun ||
        sourceRun.id !== entry.runId ||
        sourceRun.id === access.excludedRunId ||
        sourceRun.tenantId !== access.tenantId ||
        sourceRun.workspaceId !== access.workspaceId ||
        !sourceRun.input.sessionContext ||
        sourceRun.input.sessionContext.sessionId !== access.sessionId ||
        !isDeepStrictEqual(sourcePrincipal, sourceRun.binding?.principal) ||
        sourcePrincipal?.subject.kind !== 'user' ||
        accessPrincipal?.subject.kind !== 'user' ||
        sourcePrincipal.subject.id !== accessPrincipal.subject.id ||
        sourcePrincipal.tenantId !== sourceRun.tenantId ||
        sourcePrincipal.workspaceId !== sourceRun.workspaceId ||
        accessPrincipal.tenantId !== access.tenantId ||
        accessPrincipal.workspaceId !== access.workspaceId ||
        sourcePrincipal.peerAccess !== undefined ||
        accessPrincipal.peerAccess !== undefined ||
        !sameLocalOwnerExecutionAuthority(
          sourcePrincipal.localOwnerAuthentication,
          accessPrincipal.localOwnerAuthentication
        ) ||
        !sourceRun.binding?.tools.some((tool) => tool.capability === entry.tool)
      )
        throw new Error('data_history_origin_denied');
      const expectedSource = structuredClone(dataHistorySourceAuthority(sourceRun));
      const expectedEntry = structuredClone(entry);
      const receipt = await readReceipt(sourceRun.id, entry.callId);
      if (!receipt || !sessionEvidenceMatchesReceipt(entry, receipt))
        throw new Error('data_history_receipt_changed');
      const expectedReceipt = structuredClone(receipt);
      const operation = await resolveDataSourceOperation(
        sourceRun,
        entry.tool,
        options.resolveOperation
      );
      signal?.throwIfAborted();
      access.assert(entry);
      if (operation === null) {
        decisions.push('unsupported');
        continue;
      }
      const args: unknown = JSON.parse(entry.arguments);
      if (!args || typeof args !== 'object' || Array.isArray(args))
        throw new Error('data_history_arguments_invalid');
      const material = recordedDataResultSources(
        operation,
        args as Record<string, unknown>,
        sessionEvidenceReceiptValue(entry.content)
      );
      const verify = async () => {
        signal?.throwIfAborted();
        access.assert(entry);
        const currentSource = await options.runs.getRun(expectedSource.id);
        if (
          !isDeepStrictEqual(dataHistorySourceAuthority(sourceRun), expectedSource) ||
          !isDeepStrictEqual(entry, expectedEntry) ||
          !isDeepStrictEqual(receipt, expectedReceipt) ||
          !currentSource ||
          !isDeepStrictEqual(dataHistorySourceAuthority(currentSource), expectedSource) ||
          !isDeepStrictEqual(
            await readReceipt(expectedSource.id, expectedEntry.callId),
            expectedReceipt
          ) ||
          (await resolveDataSourceOperation(sourceRun, entry.tool, options.resolveOperation)) !==
            operation
        )
          throw new Error('data_history_source_changed');
        signal?.throwIfAborted();
        access.assert(entry);
      };
      await verify();
      await options.consume(access.context(sourceRun, entry), { ...material, receipt }, signal);
      await verify();
      decisions.push(true);
    }
    return decisions;
  };
}

/** Historical Run access retains the current Run binding and original source scope. */
export function createDataHistorySourceAuthorizer(
  options: SourceOptions<DataHistorySourceContext>
): SessionEvidenceOptions['authorizeSources'] {
  const authorize = originalDataSources(options);
  return (accessRun, entries, signal, _ancestry, sourceScope) =>
    authorize(
      {
        principal: accessRun.input.principal,
        tenantId: accessRun.tenantId,
        workspaceId: accessRun.workspaceId,
        sessionId: accessRun.input.sessionContext?.sessionId,
        excludedRunId: accessRun.id,
        assert: (entry) => {
          assertSessionEvidenceSourceScope(sourceScope, accessRun, entry);
          if (!isDeepStrictEqual(accessRun.input.principal, accessRun.binding?.principal))
            throw new Error('data_history_origin_denied');
        },
        context: (sourceRun, entry) => ({ accessRun, sourceRun, entry, sourceScope: sourceScope! })
      },
      entries,
      signal
    );
}

/** Maintenance has its own current Session identity, with no invented access Run. */
export function createDataMaintenanceSourceAuthorizer(
  options: SourceOptions<DataMaintenanceSourceContext>
): SessionMaintenanceSourceAuthorizer {
  const authorize = originalDataSources(options);
  return (request, entries, signal, sourceScope) =>
    authorize(
      {
        principal: request.principal,
        tenantId: request.principal.tenantId,
        workspaceId: request.principal.workspaceId,
        sessionId: request.sessionId,
        assert: (entry) => assertSessionMaintenanceEvidenceScope(sourceScope, request, entry),
        context: (sourceRun, entry) => ({ request, sourceRun, entry, sourceScope: sourceScope! })
      },
      entries,
      signal
    );
}

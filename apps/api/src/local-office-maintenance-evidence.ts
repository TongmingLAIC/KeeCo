import { isRecordedOfficeUseTool } from '@keeco/document/task-policy';
import { isDeepStrictEqual } from 'node:util';
import { sameLocalOwnerExecutionAuthority } from '@keeco/contracts';
import type { RunStore } from '@keeco/agent-runtime';
import type { DocumentStore, DocumentConsumerGuard } from '@keeco/document';
import type { SqliteDatabase } from '@keeco/storage';
import { reviewScopeValid } from '@keeco/office';
import {
  assertSessionMaintenanceRequestScope,
  assertSessionMaintenanceEvidenceScope,
  authorizeSessionMaintenanceEvidenceCopy,
  officeReceipt,
  officeReceiptAttachmentProof,
  verifyOfficeUndoRevisions,
  sessionEvidenceMatchesReceipt,
  type officeEvidenceAuthorizer,
  type SessionMaintenanceSourceAuthorizer,
  type SessionMaintenanceSourceRequest,
  type SessionMaintenanceEvidenceScope,
  type SessionEvidenceLineagePorts
} from '@keeco/execution-plane';

/** Original Office revisions retain their original selection authority. Current
 * maintenance access belongs to the Session owner and never borrows a Run. */
export function createLocalOfficeMaintenanceAuthorizer(options: {
  db: Pick<SqliteDatabase, 'withLifecycleCommitGuard'>;
  runs: Pick<RunStore, 'getHistorySource' | 'readToolEvidence'>;
  reader: SessionEvidenceLineagePorts['reader'];
  documents: Pick<DocumentStore, 'readRevisionMetadata'>;
  sourceScopes: NonNullable<Parameters<typeof officeEvidenceAuthorizer>[2]>;
  documentAccess: DocumentConsumerGuard;
  attachmentMetadata?: Parameters<typeof officeReceiptAttachmentProof>[2];
  owner(): Promise<{ ownerId: string; deviceId: string; userId: string; tenantId: string } | null>;
  authorizeCurrent(
    request: SessionMaintenanceSourceRequest,
    scope: SessionMaintenanceEvidenceScope
  ): Promise<void>;
}): SessionMaintenanceSourceAuthorizer {
  return async (request, entries, signal, sourceScope, ancestry) => {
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
        if (entry.tool === 'agent.result' || entry.tool === 'session.evidence.read') {
          const authorizeCopy = () =>
            authorizeSessionMaintenanceEvidenceCopy(
              request,
              entry,
              { runs: options.runs, reader: options.reader },
              isRecordedOfficeUseTool,
              signal,
              sourceScope,
              ancestry
            );
          const allowed = await authorizeCopy();
          decisions.push(allowed);
          assertScope();
          // A sole copy already completed the helper and has no later source.
          if (allowed === true && entries.length > 1)
            revalidate.push(async () => {
              assertScope();
              if ((await authorizeCopy()) !== true)
                throw new Error('office_maintenance_source_denied');
              assertScope();
            });
          continue;
        }
        if (!isRecordedOfficeUseTool(entry.tool)) {
          decisions.push('unsupported');
          continue;
        }
        const parsed = officeReceipt(entry);
        if (!parsed) {
          decisions.push('unsupported');
          continue;
        }
        if (!options.runs.getHistorySource || !options.runs.readToolEvidence)
          throw new Error('office_maintenance_ledger_unavailable');
        const readOrigin = options.runs.getHistorySource.bind(options.runs);
        const readReceipt = options.runs.readToolEvidence.bind(options.runs);
        const origin = await readOrigin(entry.runId);
        const principal = request.principal;
        const originalPrincipal = origin?.input.principal;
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
          !origin.binding?.tools.some((tool) => isRecordedOfficeUseTool(tool.capability))
        )
          throw new Error('office_maintenance_origin_denied');
        const expectedOrigin = structuredClone(origin);
        const receipt = await readReceipt(origin.id, entry.callId);
        if (!receipt || !sessionEvidenceMatchesReceipt(entry, receipt))
          throw new Error('office_maintenance_receipt_changed');
        const expectedReceipt = structuredClone(receipt);
        const invocation = {
          runId: origin.id,
          principal: {
            subjectKind: 'user' as const,
            subjectId: principal.subject.id,
            tenantId: principal.tenantId,
            workspaceId: principal.workspaceId
          }
        };
        const scopes = await options.sourceScopes(invocation);
        assertScope();
        if (!scopes) throw new Error('office_maintenance_source_denied');
        const expectedScopes = structuredClone(scopes);
        if (scopes.length) {
          // The original executor already cropped this immutable receipt.
          // Selection authority only admits inspection of that exact revision;
          // it does not grant a new read or authorize an edited/proposed version.
          const selected = scopes.filter((scope) => scope.documentId === parsed.result.documentId);
          if (
            parsed.invocation.operation !== 'inspect' ||
            !scopes.every(reviewScopeValid) ||
            !selected.length ||
            selected.some(
              (scope) =>
                scope.version !== parsed.result.version ||
                scope.digest !== parsed.result.digest ||
                scope.format !== parsed.result.format
            )
          ) {
            decisions.push(false);
            continue;
          }
        }
        const actor = { tenantId: principal.tenantId, userId: principal.subject.id };
        const verifyAttachment = await officeReceiptAttachmentProof(
          parsed,
          actor,
          options.attachmentMetadata
        );
        const verify = async () => {
          assertScope();
          const currentScopes = await options.sourceScopes(invocation);
          if (!currentScopes || !isDeepStrictEqual(currentScopes, expectedScopes))
            throw new Error('office_maintenance_source_denied');
          await options.authorizeCurrent(request, sourceScope);
          if (
            !isDeepStrictEqual(await readOrigin(origin.id), expectedOrigin) ||
            !isDeepStrictEqual(await readReceipt(origin.id, entry.callId), expectedReceipt)
          )
            throw new Error('office_maintenance_source_changed');
          const owner = await options.owner();
          if (
            !owner ||
            owner.ownerId !== principal.localOwnerAuthentication?.ownerId ||
            owner.deviceId !== principal.localOwnerAuthentication.deviceId ||
            owner.userId !== principal.subject.id ||
            owner.tenantId !== principal.tenantId
          )
            throw new Error('office_maintenance_access_denied');
          await verifyAttachment();
          assertScope();
        };
        const authorizeOriginal = async () => {
          await verify();
          const allowed = await options.documentAccess(actor, 'read', verify, async () => {
            await verify();
            const metadata = await options.documents.readRevisionMetadata(
              actor,
              String(parsed.result.documentId),
              Number(parsed.result.version)
            );
            const undoValid = await verifyOfficeUndoRevisions(parsed, actor, options.documents);
            await verify();
            return (
              undoValid &&
              isDeepStrictEqual(metadata.actor, actor) &&
              metadata.documentId === parsed.result.documentId &&
              metadata.version === parsed.result.version &&
              metadata.digest === parsed.result.digest &&
              ((!expectedScopes.length &&
                parsed.invocation.operation !== 'open' &&
                parsed.invocation.operation !== 'export' &&
                !['undo', 'redo'].includes(String(parsed.invocation.operation))) ||
                metadata.format === parsed.result.format)
            );
          });
          await verify();
          return allowed;
        };
        const allowed = await authorizeOriginal();
        decisions.push(allowed);
        if (allowed && entries.length > 1)
          revalidate.push(async () => {
            if (!(await authorizeOriginal())) throw new Error('office_maintenance_source_denied');
          });
      }
      // A later source can revoke an earlier original selection or resource.
      for (const check of revalidate) await check();
      signal?.throwIfAborted();
      assertSessionMaintenanceRequestScope(sourceScope, request);
      return decisions;
    });
  };
}

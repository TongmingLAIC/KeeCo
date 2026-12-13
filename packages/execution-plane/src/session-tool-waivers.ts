import type { RunStore, ToolApprovalPolicy } from '@keeco/agent-runtime';
import { isMutation, isOfficeOperation } from '@keeco/plugins/documents';
import type { authorizeOfficeUse } from '@keeco/plugins/documents';
import { SESSION_INTERNAL_TOOLS } from './session-internal-tools.js';

const OFFICE_TOOLS: readonly string[] = [
  'office.use',
  'collaboration.office',
  'plugin.keeco-office'
];

/** Proposal confirmation is the human's review step; it is never waived. */
const HUMAN_ONLY_OPERATIONS: ReadonlySet<string> = new Set([
  'confirm',
  'confirmtemplate',
  'revoketemplate',
  'confirmbrand',
  'revokebrand'
]);

/**
 * New session state: `create` makes a document, `open` brings an upload into
 * the session without touching the original. Edits to an opened upload still
 * ask — only `create` counts as AI-generated provenance.
 */
const SESSION_ENTRY_OPERATIONS: ReadonlySet<string> = new Set(['create', 'open']);

export interface SessionApprovalPolicyOptions {
  selectedEditAuthorized?(input: {
    runId: string;
    tenantId: string;
    documentId: string;
    baseVersion: unknown;
    baseDigest: unknown;
  }): Promise<boolean>;
  /** Host-owned plugin contributions for private session drafts and their
   * candidate tests. This must never include publication or external writes. */
  sessionOwnedTools?: () => readonly string[];
  /** Historical compatibility hook; latest-writer provenance no longer grants approval. */
  createdInSession?(input: {
    runId: string;
    tenantId: string;
    documentId: string;
  }): Promise<boolean>;
}

/**
 * Approval follows what the user can lose, not how the tool is labelled:
 * bookkeeping remains session-owned; document edits require an explicit
 * selection or a task scope checked by the capability authority.
 */
export function createSessionApprovalPolicy(
  options: SessionApprovalPolicyOptions
): ToolApprovalPolicy {
  return {
    async waiver({ runId, tenantId, capabilityId, arguments: args, mode }) {
      if (SESSION_INTERNAL_TOOLS.has(capabilityId)) return 'session-owned';
      if (options.sessionOwnedTools?.().includes(capabilityId)) return 'session-owned';
      if (!OFFICE_TOOLS.includes(capabilityId)) return null;
      const operation = args['operation'];
      if (typeof operation !== 'string' || !isOfficeOperation(operation)) return null;
      if (HUMAN_ONLY_OPERATIONS.has(operation)) return 'confirmation-required';
      if (mode === 'always_ask' && operation !== 'capabilities') return null;
      if (SESSION_ENTRY_OPERATIONS.has(operation) || !isMutation(operation)) return 'session-owned';
      const inner = args['arguments'];
      const documentId =
        inner !== null && typeof inner === 'object' && !Array.isArray(inner)
          ? (inner as Record<string, unknown>)['documentId']
          : undefined;
      if (typeof documentId !== 'string' || documentId === '') return null;
      if (
        operation === 'transact' &&
        (mode === 'on_demand' || mode === 'on_risk') &&
        options.selectedEditAuthorized
      ) {
        const controls = inner as Record<string, unknown>;
        if (
          await options.selectedEditAuthorized({
            runId,
            tenantId,
            documentId,
            baseVersion: controls['baseVersion'],
            baseDigest: controls['baseDigest']
          })
        )
          return 'session-owned';
      }
      // A latest write in this Session is not task consent. The capability
      // authority checks the bounded creation receipt and uninterrupted versions.
      return null;
    }
  };
}

/** The selected-range scopes a Run's sealed Session input grants; null when the Run is not a live member's. */
export type OfficeUseScopes = (
  invocation: Parameters<typeof authorizeOfficeUse>[1]
) => ReturnType<typeof authorizeOfficeUse>;

/** A selected edit is session-owned only when every sealed scope on that document is an edit of the exact base. */
export function sessionOwnershipPolicy(options: {
  runs: Pick<RunStore, 'getRun'>;
  officeUse: OfficeUseScopes;
  sessionOwnedTools?: () => readonly string[];
}): ToolApprovalPolicy {
  return createSessionApprovalPolicy({
    ...(options.sessionOwnedTools ? { sessionOwnedTools: options.sessionOwnedTools } : {}),
    async selectedEditAuthorized({ runId, tenantId, documentId, baseVersion, baseDigest }) {
      const run = await options.runs.getRun(runId);
      const principal = run?.binding?.principal;
      if (!run || run.tenantId !== tenantId || principal?.subject.kind !== 'user') return false;
      const scopes = await options.officeUse({
        runId,
        principal: {
          tenantId,
          workspaceId: run.workspaceId,
          subjectId: principal.subject.id,
          subjectKind: 'user'
        }
      });
      const matching = scopes?.filter((scope) => scope.documentId === documentId) ?? [];
      return (
        matching.length > 0 &&
        matching.every(
          (scope) =>
            scope.intent === 'edit' && scope.version === baseVersion && scope.digest === baseDigest
        )
      );
    }
  });
}

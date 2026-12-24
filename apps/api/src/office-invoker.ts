import { documentDigest } from '@keeco/document';
import {
  OfficeServiceError,
  OfficeResourceError,
  isMutation,
  type OfficeErrorCode
} from '@keeco/office';
import {
  isOfficeOperation,
  OFFICE_DEPLOYMENT_INSTALLATION,
  type OfficeInvocationPort
} from '@keeco/plugins/composition/libraries/documents/authorization';
import { PluginToolFailure, type PluginToolInvoker } from './plugin-tools.js';
export {
  firstPartyOfficeAuthorizer,
  officeAttachmentsFromDocumentHost,
  officePluginGrantVerifier,
  isOfficeOperation,
  OFFICE_PLUGIN_KEY,
  OFFICE_DEPLOYMENT_INSTALLATION
} from '@keeco/plugins/composition/libraries/documents/authorization';
export type {
  OfficeExecutorOptions,
  OfficeExecutorRuntime,
  OfficeExecutorBinding,
  OfficeInvocationPort
} from '@keeco/plugins/composition/libraries/documents/authorization';

/**
 * Frontend `invokeOffice` installation id (src/client/shared/api/office.ts) —
 * the same deployment identity the first-party authorizer pins.
 */
export const OFFICE_HTTP_INSTALLATION = OFFICE_DEPLOYMENT_INSTALLATION;

export interface OfficeDocumentRevisionNotice {
  tenantId: string;
  ownerUserId: string;
  documentId: string;
  version: number;
}

export const OFFICE_HTTP_ERROR_STATUS: Record<OfficeErrorCode, number> = {
  invalid_request: 400,
  not_found: 404,
  version_conflict: 409,
  document_write_locked: 423,
  identity_conflict: 409,
  idempotency_conflict: 409,
  review_scope_denied: 403,
  unsupported_feature: 400,
  document_invalid: 400,
  target_missing: 400,
  permission_denied: 403,
  document_state_limit: 507,
  compute_unavailable: 503,
  unavailable: 503
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export { officeHttpEnvelope } from '@keeco/office';
import { officeHttpEnvelope } from '@keeco/office';

function publicOfficeMessage(code: string, message: string): string | undefined {
  // These are deliberate kernel instructions already handled by the client,
  // rather than infrastructure diagnostics or English command validation.
  return code === 'document_state_limit' ||
    code === 'document_write_locked' ||
    (code === 'invalid_request' && /[㐀-鿿]/u.test(message))
    ? message
    : undefined;
}

function officeHttpFailure(error: unknown): never {
  if (error instanceof PluginToolFailure) throw error;
  if (error instanceof OfficeServiceError) {
    throw new PluginToolFailure(
      OFFICE_HTTP_ERROR_STATUS[error.code],
      error.code,
      error,
      error instanceof OfficeResourceError
        ? error.message
        : publicOfficeMessage(error.code, error.message)
    );
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: string }).name === 'OfficeServiceError' &&
    typeof (error as { code?: unknown }).code === 'string'
  ) {
    const code = (error as { code: string }).code as OfficeErrorCode;
    const status = OFFICE_HTTP_ERROR_STATUS[code] ?? 503;
    throw new PluginToolFailure(
      status,
      code,
      error instanceof Error ? error : undefined,
      error instanceof Error ? publicOfficeMessage(code, error.message) : undefined
    );
  }
  throw new PluginToolFailure(
    503,
    'plugin_tool_unavailable',
    error instanceof Error ? error : undefined
  );
}

/**
 * Frontend plugin-tool invoker. The editor is a human caller (`source:'human'`),
 * so confirm/reject are allowed. Unknown installations stay 404 — this port
 * does not invent results for other plugins.
 */
export function createOfficePluginToolInvoker(
  service: OfficeInvocationPort,
  onDocumentRevision?: (revision: OfficeDocumentRevisionNotice) => Promise<void>,
  onProjectionFailure?: () => void
): PluginToolInvoker {
  return {
    async invokePluginTool(invocation) {
      if (invocation.installationId !== OFFICE_HTTP_INSTALLATION) {
        throw new PluginToolFailure(404, 'plugin_tool_not_found');
      }
      if (!isOfficeOperation(invocation.toolName)) {
        throw new PluginToolFailure(404, 'plugin_tool_not_found');
      }
      const mutation = isMutation(invocation.toolName);
      const key = mutation ? invocation.idempotencyKey : '';
      const callId =
        invocation.idempotencyKey !== ''
          ? invocation.idempotencyKey
          : `office-http-${documentDigest(Buffer.from(`${invocation.actorUserId}\u0000${invocation.toolName}`)).slice(0, 24)}`;
      try {
        const payload = await service.invokeWithContext(
          {
            actor: { tenantId: invocation.tenantId, userId: invocation.actorUserId },
            installationId: invocation.installationId,
            ...(invocation.assertTemplateAccess && {
              assertTemplateAccess: invocation.assertTemplateAccess
            }),
            callId,
            turnId: callId,
            source: 'human',
            ...(invocation.principal && invocation.principal.kind !== 'agent-run'
              ? { application: { kind: 'human' as const, principal: invocation.principal } }
              : {})
          },
          invocation.toolName,
          JSON.stringify(invocation.input),
          key
        );
        if (
          mutation &&
          onDocumentRevision &&
          isPlainRecord(payload) &&
          typeof payload['documentId'] === 'string' &&
          typeof payload['version'] === 'number' &&
          Number.isSafeInteger(payload['version']) &&
          payload['version'] > 0
        ) {
          try {
            await onDocumentRevision({
              tenantId: invocation.tenantId,
              ownerUserId: invocation.actorUserId,
              documentId: payload['documentId'],
              version: payload['version']
            });
          } catch {
            // The Document commit already succeeded. Preserve that response;
            // durable projection/read repair will retry catalog convergence.
            onProjectionFailure?.();
          }
        }
        return officeHttpEnvelope(payload);
      } catch (error) {
        officeHttpFailure(error);
      }
    }
  };
}

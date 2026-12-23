import {
  createSessionAttachmentReader,
  type SqliteApplicationInvocation
} from '@keeco/execution-plane';
import type { DocumentAttachments } from '@keeco/document';
import type { AttachmentReader } from '@keeco/document/portable';
import type { SessionRuntimeHost } from '@keeco/plugins/composition/libraries/evidence/ports';
import type { FileAdmission } from '@keeco/files';
/** Actual Session native consumer; dispatch identity remains the original tool identity. */
export function createLocalFileSessionAttachmentReader(options: {
  invocation(): SqliteApplicationInvocation | undefined;
  admission(): FileAdmission | undefined;
  attachments: DocumentAttachments;
  documentAccess: import('@keeco/document').DocumentConsumerGuard;
  office: AttachmentReader;
}): NonNullable<SessionRuntimeHost['attachments']> {
  const read = createSessionAttachmentReader(options.attachments, options.office);
  return async (run, input, signal, dispatch) => {
    const native = dispatch?.native,
      capability = dispatch?.capability,
      invocation = options.invocation(),
      admission = options.admission();
    if (
      !native ||
      !capability ||
      native.callId !== `tool:${dispatch?.callId}` ||
      native.runId !== run.id ||
      !invocation ||
      !admission
    )
      throw new Error('application_native_dispatch_required');
    const args = input as unknown as Record<string, unknown>;
    const access = await invocation.invocation(run, capability, args, native);
    const actor = { tenantId: run.tenantId, userId: run.input.principal!.subject.id };
    return admission(access.invocation, actor, capability, args, () =>
      options.documentAccess(
        actor,
        'read',
        async () => {
          signal?.throwIfAborted();
          await invocation.invocation(run, capability, args, native);
        },
        () => read(run, input, signal)
      )
    );
  };
}

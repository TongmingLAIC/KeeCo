import { createHash } from 'node:crypto';
import type { RunRecord, RunStore } from '@keeco/agent-runtime';
import type { ConnectorToolTargetOptions, DocumentHostAttachments } from '@keeco/execution-plane';
import { ConnectorInvokeError } from '@keeco/connections';
import type { DocumentActor } from '@keeco/document';
import { isEntityId } from '@keeco/ids';

const denied = () =>
  new ConnectorInvokeError(
    'feishu_attachment_denied',
    '附件不可用，请核对当前会话、文件权限和附件。'
  );
const limit = 20 * 1024 * 1024;
export function feishuAttachments(options: {
  store: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>;
  inputs: {
    getInput(
      scope: { tenantId: string },
      sessionId: string,
      inputId: string
    ): Promise<{
      id: string;
      tenantId: string;
      sessionId: string;
      actorType: string;
      actorId: string;
      attachmentVersionIds: readonly string[];
    } | null>;
  };
  files: Pick<DocumentHostAttachments, 'metadata' | 'read' | 'publish'>;
  guard<T>(
    run: RunRecord,
    actor: DocumentActor,
    capability: 'files.read' | 'files.import',
    validate: () => Promise<void>,
    task: () => Promise<T>
  ): Promise<T>;
}): NonNullable<ConnectorToolTargetOptions['attachmentsFor']> {
  return (run, connector, operation, input, key, signal) => {
    const principal = run.input.principal;
    const bot = connector === 'feishu-bot' && operation === 'send-attachment';
    if (
      (!bot && connector !== 'feishu-mcp') ||
      !principal ||
      principal.subject.kind !== 'user' ||
      principal.peerAccess ||
      !run.input.sessionContext ||
      !key ||
      !input ||
      typeof input !== 'object'
    )
      return;
    const actor = { tenantId: run.tenantId, userId: principal.subject.id };
    const validate = async () => {
      signal?.throwIfAborted();
      const live = await options.store.getRun(run.id);
      if (
        !live?.binding ||
        live.status !== 'running' ||
        live.tenantId !== run.tenantId ||
        live.binding.closureDigest !== run.binding?.closureDigest ||
        live.leaseGeneration !== run.leaseGeneration ||
        live.input.principal?.subject.id !== actor.userId ||
        !(await options.store.revalidateSessionRun?.(run.id))?.ok
      )
        throw denied();
      signal?.throwIfAborted();
    };
    const guard = async <T>(capability: 'files.read' | 'files.import', task: () => Promise<T>) => {
      try {
        await validate();
        const value = await options.guard(run, actor, capability, validate, task);
        await validate();
        return value;
      } catch {
        signal?.throwIfAborted();
        throw denied();
      }
    };
    const name = 'name' in input ? input.name : undefined;
    if (bot || (operation === 'catalog-sensitive' && name === 'drive.files.upload_attachment')) {
      const args = bot ? input : 'arguments' in input ? input.arguments : undefined;
      if (!args || typeof args !== 'object' || !('attachmentId' in args)) return;
      const expected = args.attachmentId;
      const { sessionId, sections } = run.input.sessionContext;
      const inputs = sections.filter((s) => s.role === 'input' && s.inputId).reverse();
      let selected: { id: string; artifactId: string; digest: string } | undefined;
      return {
        async revalidate() {
          const current = selected;
          if (!current) return validate();
          // The file may have been revoked or retired while preparing the multipart upload.
          await guard('files.read', async () => {
            const meta = await options.files.metadata(actor, current.id);
            if (meta.artifactId !== current.artifactId || meta.digest !== current.digest)
              throw denied();
          });
        },
        async read(id) {
          if (id !== expected) throw denied();
          return guard('files.read', async () => {
            let allowed = false;
            for (const section of inputs) {
              signal?.throwIfAborted();
              const row = await options.inputs.getInput(
                { tenantId: actor.tenantId },
                sessionId,
                section.inputId!
              );
              if (
                row?.id === section.inputId &&
                row.sessionId === sessionId &&
                row.tenantId === actor.tenantId &&
                row.actorType === 'human' &&
                row.actorId === actor.userId &&
                row.attachmentVersionIds.includes(id)
              ) {
                allowed = true;
                break;
              }
            }
            if (!allowed) throw denied();
            const meta = await options.files.metadata(actor, id);
            if (!meta.sizeBytes || meta.sizeBytes > limit) throw denied();
            const file = await options.files.read(actor, id);
            if (file.artifactId !== meta.artifactId || file.content.length !== meta.sizeBytes)
              throw denied();
            selected = meta;
            return { name: file.name, mediaType: file.mediaType, content: file.content };
          });
        }
      };
    }
    if (
      operation === 'catalog-write' &&
      (name === 'drive.files.download_attachment' || name === 'mail.attachments.download')
    ) {
      // Publication keys are host-only aliases. Always expose the canonical artifact UUID.
      const id =
        'feishu:' +
        createHash('sha256')
          .update(JSON.stringify([run.id, name, key]))
          .digest('hex');
      return {
        revalidate: () => guard('files.import', validate),
        async publish(file) {
          if (!file.content.byteLength || file.content.byteLength > limit) throw denied();
          return guard('files.import', async () => {
            await validate();
            const result = await options.files.publish(actor, {
              id,
              name: file.name,
              mediaType: file.mediaType,
              content: Buffer.from(file.content)
            });
            if (!result.artifactId || !isEntityId(result.artifactId)) throw denied();
            return { attachmentId: result.artifactId };
          });
        }
      };
    }
  };
}

import { z } from 'zod';
import {
  ConnectionInvokeError,
  ConnectorInvokeError,
  EgressError,
  type ConnectorDefinition,
  type ConnectorExec
} from '@keeco/connections';

const identifier = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
const selectionSchema = z
  .object({
    documentId: identifier.describe('文档 ID，来自文档读取结果。'),
    blockId: identifier.describe('要替换的文本块 ID，来自文档读取结果。')
  })
  .strict();
// Feishu documents this limit in UTF-16 code units; Zod's character count alone
// is insufficient for supplementary Unicode characters.
const inputSchema = selectionSchema
  .extend({
    text: z
      .string()
      .max(100_000)
      .refine((text) => text.length <= 100_000)
      .describe('替换后的完整块文本（最多 100000 个字符）。')
  })
  .strict();
const executionToken = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9._:-]+$/);
// Paragraph styling has its own update_text_style/style+fields operation.
// Our request only updates elements; accept its documented no-effect defaults
// in evidence and receipts without asserting general preservation or CAS.
const plainParagraphStyle = z
  .object({ align: z.literal(1).optional(), folded: z.literal(false).optional() })
  .strict();
// The official text_element_style contract gives these five flags default false.
// Preserve and accept explicit defaults in raw evidence/receipts; never strip
// unknown fields to manufacture a plain-text proof.
const plainTextStyle = z
  .object({
    bold: z.literal(false).optional(),
    italic: z.literal(false).optional(),
    strikethrough: z.literal(false).optional(),
    underline: z.literal(false).optional(),
    inline_code: z.literal(false).optional()
  })
  .strict();
const plainElement = z
  .object({
    text_run: z
      .object({
        content: z.string().max(100_000),
        text_element_style: plainTextStyle.optional()
      })
      .strict()
  })
  .strict();
const plainBlock = z
  .object({
    block_id: identifier,
    block_type: z.literal(2),
    parent_id: identifier.optional(),
    children: z.array(identifier).max(1000).optional(),
    text: z
      .object({
        elements: z.array(plainElement).min(1).max(1000),
        style: plainParagraphStyle.optional()
      })
      .strict()
  })
  .strict()
  .refine(
    (block) =>
      block.text.elements.reduce((size, element) => size + element.text_run.content.length, 0) <=
      100_000
  );
export function plainFeishuBlockText(value: unknown): string | undefined {
  const parsed = plainBlock.safeParse(value);
  if (parsed.success)
    return parsed.data.text.elements.map((element) => element.text_run.content).join('');
  return undefined;
}

const evidenceSchema = selectionSchema
  .extend({
    documentRevisionId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    block: plainBlock
  })
  .strict();

export type FeishuTextBlockSelection = z.infer<typeof selectionSchema>;
export interface FeishuTextBlockEvidence extends FeishuTextBlockSelection {
  readonly documentRevisionId: number;
  /** Full actual block from the selected document, before filtering rich fields. */
  readonly block: unknown;
}
export interface FeishuDocumentWriteBinding {
  readonly identity: 'user' | 'app';
  readonly dataClasses: readonly ('personal-write' | 'enterprise-write')[];
  /** Trusted host must resolve the current installation, source and domain grant,
   * fetch the actual selected block and revision, and authorize whole-block text
   * replacement. Frontend evidence and a block stripped of styles/comments are
   * not acceptable. Return null on denial. The signal also cancels host work.
   */
  readonly authorizeTextBlock: (
    selection: Readonly<FeishuTextBlockSelection>,
    signal: AbortSignal
  ) => Promise<FeishuTextBlockEvidence | null>;
}

const denied = () =>
  new ConnectorInvokeError(
    'feishu_document_write_denied',
    '无法替换段落。请重新读取段落，核对原文并确认它是你有权编辑的普通文本。'
  );
const unconfirmed = () =>
  new ConnectorInvokeError(
    'feishu_write_unconfirmed',
    '飞书文档修改结果尚未确认，请核对原文档后再决定是否重试。'
  );

/** Stop waiting promptly without allowing late host completion to send a write. */
async function waitForEvidence<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let stop: (() => void) | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return work();
      }),
      new Promise<never>((_, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        stop = () => signal.removeEventListener('abort', abort);
      })
    ]);
  } finally {
    stop?.();
  }
}

// Existing Feishu bounded readers are private and read-specific. Keep this write
// response boundary independent: malformed/truncated data means unknown effect.
export async function feishuDocumentWriteReceipt(
  response: Response,
  signal: AbortSignal
): Promise<unknown> {
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw unconfirmed();
  }
  const reader = response.body?.getReader();
  if (!reader) throw unconfirmed();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let remaining = 2 * 1024 * 1024,
    text = '';
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    while (true) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      remaining -= chunk.value.byteLength;
      if (remaining < 0) throw unconfirmed();
      text += decoder.decode(chunk.value, { stream: true });
    }
    return z
      .object({ code: z.literal(0), data: z.unknown() })
      .parse(JSON.parse(text + decoder.decode())).data;
  } finally {
    signal.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Existing plain Text blocks only.
 * Official endpoint: /docx/v1/documents/:document_id/blocks/:block_id (PATCH).
 * https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document-block/patch
 *
 * The trusted binding is not proof of the actual OAuth token's user/app identity.
 * B/C assembly must revalidate installation, current credential, source class,
 * original owner/domain grant and the exact block at the final egress send fence.
 * Host evidence is a preflight, not a durable or atomic resource grant. Feishu
 * accepts document revisions up to 1000 behind latest: revision is NOT a CAS.
 * Concurrent external edits can still be overwritten by this whole-block replace.
 *
 * client_token is the original ledger's operation key, never caller text or a new
 * ID. Despite platform deduplication support, effects remain external-unknown;
 * neither this adapter nor its gateway may automatically replay failed writes.
 * EgressService owns final-send effect marking and required audit failure.
 */
export function createFeishuDocumentWriter(
  options: FeishuDocumentWriteBinding
): ConnectorDefinition {
  const binding = z
    .object({
      identity: z.enum(['user', 'app']),
      dataClasses: z
        .array(z.enum(['personal-write', 'enterprise-write']))
        .min(1)
        .max(2),
      authorizeTextBlock: z.custom<FeishuDocumentWriteBinding['authorizeTextBlock']>(
        (value) => typeof value === 'function'
      )
    })
    .strict()
    .parse(options);
  const dataClasses = [...new Set(binding.dataClasses), 'external-write' as const];
  return {
    id: 'feishu-document-write',
    provider: 'feishu',
    version: '1.0.0',
    operations: [
      {
        id: 'replace-text-block',
        title: '修改飞书文档文本块',
        version: '1.0.0',
        effect: 'external-unknown',
        requiredScopes: ['docx:document:write_only'],
        dataClasses,
        resourceType: 'feishu.document-block',
        businessOperation: {
          scope: 'feishu.document-block',
          objectFields: ['blockId'],
          checkTool: ''
        },
        inputSchema: z.toJSONSchema(inputSchema),
        timeoutMs: 30_000
      }
    ],
    async invoke(operation, input, exec: ConnectorExec) {
      exec.signal.throwIfAborted();
      // Zod copies the primitive fields before any asynchronous host lookup.
      const parsed = operation === 'replace-text-block' ? inputSchema.safeParse(input) : null;
      if (!parsed?.success)
        throw new ConnectorInvokeError('feishu_invalid_input', '飞书文档修改参数无效。');
      const selected = parsed.data;
      const token = executionToken.safeParse(exec.authority.idempotencyKey);
      if (!token.success)
        throw new ConnectorInvokeError(
          'feishu_write_authority_required',
          '文档修改缺少有效执行标识。'
        );
      const selection = Object.freeze({
        documentId: selected.documentId,
        blockId: selected.blockId
      });
      let evidence: z.infer<typeof evidenceSchema>;
      try {
        const raw = await waitForEvidence(
          () => binding.authorizeTextBlock(selection, exec.signal),
          exec.signal
        );
        exec.signal.throwIfAborted();
        const result = evidenceSchema.safeParse(raw);
        if (
          !result.success ||
          result.data.documentId !== selected.documentId ||
          result.data.blockId !== selected.blockId ||
          result.data.block.block_id !== selected.blockId
        )
          throw denied();
        evidence = result.data;
      } catch (error) {
        if (error instanceof EgressError && error.code === 'egress_audit_failed') throw error;
        exec.signal.throwIfAborted();
        throw denied();
      }
      const url = new URL(
        `https://open.feishu.cn/open-apis/docx/v1/documents/${encodeURIComponent(selected.documentId)}/blocks/${encodeURIComponent(selected.blockId)}`
      );
      url.searchParams.set('document_revision_id', String(evidence.documentRevisionId));
      url.searchParams.set('client_token', token.data);
      url.searchParams.set('user_id_type', 'open_id');
      try {
        exec.signal.throwIfAborted();
        const response = await exec.fetch(url, {
          method: 'PATCH',
          signal: exec.signal,
          headers: {
            accept: 'application/json',
            'content-type': 'application/json; charset=utf-8'
          },
          body: JSON.stringify({
            update_text_elements: { elements: [{ text_run: { content: selected.text } }] }
          })
        });
        const raw = await feishuDocumentWriteReceipt(response, exec.signal);
        exec.signal.throwIfAborted();
        const receipt = z
          .object({
            block: plainBlock,
            document_revision_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
            client_token: executionToken
          })
          .parse(raw);
        if (
          receipt.block.block_id !== selected.blockId ||
          receipt.block.text.elements.map((element) => element.text_run.content).join('') !==
            selected.text ||
          receipt.client_token !== token.data ||
          receipt.document_revision_id < evidence.documentRevisionId
        )
          throw unconfirmed();
        return {
          ...selected,
          outcome: 'updated',
          documentRevisionId: receipt.document_revision_id
        };
      } catch (error) {
        if (error instanceof EgressError && error.code === 'egress_audit_failed') throw error;
        exec.signal.throwIfAborted();
        if (
          error instanceof ConnectionInvokeError ||
          error instanceof EgressError ||
          error instanceof ConnectorInvokeError
        )
          throw error;
        throw unconfirmed();
      }
    }
  };
}

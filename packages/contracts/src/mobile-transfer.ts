import { z } from 'zod';
import { decodeBase64Text, encodeBase64Text } from './base64.js';
import { sha256BytesHex } from './sha256.js';
import { isPlainTransportJsonValue } from './plain-transport-json.js';

export const MOBILE_RESULT_CHUNK_BYTES = 64 * 1024;
export const MOBILE_RESULT_MAX_BYTES = 8 * 1024 * 1024;
export const MOBILE_RESULT_MAX_NODES = 65_536;
export const MOBILE_RESULT_TTL_MS = 60_000;
const correlation = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/u);
const binding = { transferId: z.uuidv7(), sourceCallId: correlation };
export const mobileTransferPayloads = {
  'result.read': z.strictObject({
    ...binding,
    offset: z.number().int().min(0).max(MOBILE_RESULT_MAX_BYTES)
  }),
  'result.release': z.strictObject(binding)
} as const;
export type MobileTransferOperation = keyof typeof mobileTransferPayloads;
export const MOBILE_RESULT_SOURCE_ENTRIES = new Set([
  'office.read',
  'session.events.poll',
  'session.items',
  'session.detail',
  'session.planReview',
  'session.contextStatistics',
  'session.goals.list',
  'run.approvals',
  'memory.document.get',
  'memory.document.history',
  'memory.call',
  'plugin.packages.list',
  'plugin.installations.list'
]);
export const mobileResultTransferSchema = z.strictObject({
  kind: z.literal('keeco.result-transfer'),
  version: z.literal(1),
  ...binding,
  sourceEntry: z.string().min(1).max(128),
  byteLength: z.number().int().positive().max(MOBILE_RESULT_MAX_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  chunkBytes: z.literal(MOBILE_RESULT_CHUNK_BYTES),
  expiresAt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
});
export type MobileResultTransfer = z.infer<typeof mobileResultTransferSchema>;
const chunkSchema = z.strictObject({
  ...binding,
  offset: z.number().int().nonnegative(),
  data: z.string().max(Math.ceil(MOBILE_RESULT_CHUNK_BYTES / 3) * 4),
  nextOffset: z.number().int().positive().max(MOBILE_RESULT_MAX_BYTES),
  done: z.boolean()
});

/** Both sides validate complete logical JSON independently of physical packets. */
export function mobileResultJsonByteLength(value: unknown): number | null {
  const budget = { nodes: MOBILE_RESULT_MAX_NODES, maxDepth: 16, bytes: MOBILE_RESULT_MAX_BYTES };
  return isPlainTransportJsonValue(value, 0, budget)
    ? MOBILE_RESULT_MAX_BYTES - budget.bytes
    : null;
}
export function isMobileResultJson(value: unknown): boolean {
  return mobileResultJsonByteLength(value) !== null;
}

/** Reassemble one already-completed response; never repeats the original operation. */
export async function receiveMobileTransferredResult(
  result: unknown,
  port: {
    expectedEntry: string;
    read(payload: z.infer<(typeof mobileTransferPayloads)['result.read']>): Promise<unknown>;
    release(payload: z.infer<(typeof mobileTransferPayloads)['result.release']>): Promise<unknown>;
    signal?: AbortSignal;
  }
): Promise<unknown> {
  if (
    !MOBILE_RESULT_SOURCE_ENTRIES.has(port.expectedEntry) ||
    !result ||
    typeof result !== 'object' ||
    Object.getOwnPropertyDescriptor(result, 'kind')?.value !== 'keeco.result-transfer'
  )
    return result;
  if (!isPlainTransportJsonValue(result)) throw new Error('result_transfer_descriptor_invalid');
  const candidate = mobileResultTransferSchema.safeParse(result);
  if (!candidate.success) {
    const bindingOnly = mobileTransferPayloads['result.release'].safeParse({
      transferId: (result as Record<string, unknown>).transferId,
      sourceCallId: (result as Record<string, unknown>).sourceCallId
    });
    if (bindingOnly.success) await port.release(bindingOnly.data).catch(() => undefined);
    throw new Error('result_transfer_descriptor_invalid');
  }
  const descriptor = candidate.data;
  const request = { transferId: descriptor.transferId, sourceCallId: descriptor.sourceCallId };
  try {
    if (descriptor.sourceEntry !== port.expectedEntry)
      throw new Error('result_transfer_binding_invalid');
    const bytes = new Uint8Array(descriptor.byteLength);
    let offset = 0;
    while (offset < bytes.length) {
      port.signal?.throwIfAborted();
      const chunk = chunkSchema.parse(await port.read({ ...request, offset }));
      port.signal?.throwIfAborted();
      if (
        chunk.transferId !== request.transferId ||
        chunk.sourceCallId !== request.sourceCallId ||
        chunk.offset !== offset
      )
        throw new Error('result_transfer_binding_invalid');
      // The common codec is lenient; round-trip equality enforces canonical base64 here.
      const decoded = decodeBase64Text(chunk.data);
      if (
        encodeBase64Text(decoded) !== chunk.data ||
        decoded.length === 0 ||
        decoded.length > descriptor.chunkBytes ||
        chunk.nextOffset !== offset + decoded.length ||
        chunk.nextOffset > bytes.length ||
        chunk.done !== (chunk.nextOffset === bytes.length)
      )
        throw new Error('result_transfer_chunk_invalid');
      bytes.set(decoded, offset);
      offset = chunk.nextOffset;
    }
    if (sha256BytesHex(bytes) !== descriptor.sha256)
      throw new Error('result_transfer_digest_invalid');
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!isMobileResultJson(parsed)) throw new Error('result_transfer_json_invalid');
    return parsed;
  } finally {
    // A release failure cannot rewrite a verified response or hide the original error.
    await port.release(request).catch(() => undefined);
  }
}

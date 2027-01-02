import { newEntityId } from '@keeco/ids';
import { encodeBase64Text } from '@keeco/contracts/base64';
import { sha256BytesHex } from '@keeco/contracts/sha256';
import {
  MOBILE_RESULT_CHUNK_BYTES,
  MOBILE_RESULT_MAX_BYTES,
  MOBILE_RESULT_TTL_MS,
  MOBILE_RESULT_SOURCE_ENTRIES,
  mobileTransferPayloads,
  mobileResultJsonByteLength,
  type MobileResultTransfer
} from '@keeco/contracts/mobile-transfer';
import { validateTrustedSettlement, utf8ByteLength } from '../src/trusted-abi.js';
import {
  TrustedEntryFailure,
  type TrustedEntryHandler,
  type TrustedResultTransport
} from './trusted-engine-core.js';

type RecordState = {
  sourceCallId: string;
  sourceEntry: string;
  revalidate: () => Promise<void>;
  bytes: Uint8Array;
  descriptor: MobileResultTransfer;
  nextOffset: number;
  lastOffset?: number;
  timer: unknown;
  busy: boolean;
};
function fail(detail: string): never {
  throw new TrustedEntryFailure('trusted_entry_failed', detail);
}

/** Realm-local transport snapshots. Handles never authorize access or become durable entities. */
export function createTrustedResultTransfers(input: {
  authorize(entry: string, payload: unknown): Promise<null | (() => Promise<void>)>;
  now?: () => number;
  schedule?: (callback: () => void, delay: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}) {
  const now = input.now ?? Date.now;
  const schedule = input.schedule ?? ((callback, delay) => setTimeout(callback, delay));
  const clearTimer =
    input.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const calls = new Map<string, { entry: string; revalidate: () => Promise<void> }>();
  const records = new Map<string, RecordState>();
  const executing = new Set<string>();
  const cancelled = new Set<string>();
  const waiting = new Map<string, { resolve(): void; reject(error: Error): void }>();
  const capacityWaiters = new Set<() => void>();
  let bytesHeld = 0;
  let closed = false;
  let invalidating = false;
  let serial: Promise<void> = Promise.resolve();
  const outstandingReads = () =>
    new Set([...executing, ...[...records.values()].map((record) => record.sourceCallId)]).size;
  const wakeExecutions = () => {
    while (!closed && !invalidating && outstandingReads() < 2 && waiting.size) {
      const next = waiting.entries().next().value!;
      waiting.delete(next[0]);
      executing.add(next[0]);
      next[1].resolve();
    }
  };
  const wakeCapacity = () => {
    for (const resume of capacityWaiters) resume();
    capacityWaiters.clear();
  };
  const releaseExecution = (callId: string) => {
    const queued = waiting.get(callId);
    if (queued) {
      waiting.delete(callId);
      queued.reject(new TrustedEntryFailure('trusted_cancelled', '结果传输读取已取消'));
    }
    executing.delete(callId);
    cancelled.delete(callId);
    wakeExecutions();
  };
  const acquireExecution = (callId: string): Promise<void> => {
    if (executing.has(callId) || waiting.has(callId))
      return Promise.reject(
        new TrustedEntryFailure('trusted_entry_failed', 'result_transfer_duplicate_call')
      );
    if (outstandingReads() < 2) {
      executing.add(callId);
      return Promise.resolve();
    }
    // Leave room inside the core's 64 pending calls for release/control calls.
    if (waiting.size >= 32)
      return Promise.reject(
        new TrustedEntryFailure('trusted_call_overflow', '结果传输读取队列已满')
      );
    return new Promise<void>((resolve, reject) => waiting.set(callId, { resolve, reject }));
  };
  const remove = (id: string) => {
    const record = records.get(id);
    if (!record) return;
    records.delete(id);
    bytesHeld -= record.bytes.length;
    record.bytes = new Uint8Array();
    clearTimer(record.timer);
    wakeCapacity();
    wakeExecutions();
  };
  const releaseCall = (callId: string) => {
    calls.delete(callId);
    for (const [id, record] of records) if (record.sourceCallId === callId) remove(id);
    if (executing.has(callId)) cancelled.add(callId);
    else releaseExecution(callId);
    wakeCapacity();
  };
  const invalidate = () => {
    invalidating = true;
    calls.clear();
    for (const id of [...waiting.keys()]) releaseExecution(id);
    for (const id of executing) cancelled.add(id);
    for (const id of [...records.keys()]) remove(id);
    wakeCapacity();
    invalidating = false;
  };
  const transport: TrustedResultTransport = {
    async begin(entry, payload, callId) {
      if (closed) fail('result_transfer_closed');
      if (!MOBILE_RESULT_SOURCE_ENTRIES.has(entry)) return;
      // Admit before reading authorization/document state or executing the
      // handler: queued callers cannot retain completed multi-megabyte values.
      await acquireExecution(callId);
      if (closed || !executing.has(callId) || cancelled.has(callId))
        fail('result_transfer_cancelled');
      let revalidate: null | (() => Promise<void>);
      try {
        revalidate = await input.authorize(entry, payload);
      } catch {
        // The original owner still executes its own validation and returns
        // its normal bounded 401/403/404 response. No transfer authority is
        // recorded: any oversized response is refused by prepare.
        calls.delete(callId);
        return;
      }
      if (closed || !executing.has(callId) || cancelled.has(callId))
        fail('result_transfer_cancelled');
      if (revalidate) calls.set(callId, { entry, revalidate });
    },
    async prepare(callId, result) {
      const physical = validateTrustedSettlement({ kind: 'completion', callId, ok: true, result });
      if (physical.ok) {
        calls.delete(callId);
        releaseExecution(callId);
        return result;
      }
      const admission = calls.get(callId);
      if (closed || !admission) fail(`result_transfer_not_authorized: ${physical.reason}`);
      // Serialize allocation across completions; no parallel string/byte copies bypass the budget.
      const work = serial.then(async () => {
        if (closed || calls.get(callId) !== admission) fail('result_transfer_cancelled');
        await admission.revalidate();
        if (closed || calls.get(callId) !== admission) fail('result_transfer_cancelled');
        const measuredBytes = mobileResultJsonByteLength(result);
        if (measuredBytes === null) fail('result_transfer_json_invalid');
        while (records.size >= 2 || bytesHeld + measuredBytes > MOBILE_RESULT_MAX_BYTES) {
          await new Promise<void>((resolve) => capacityWaiters.add(resolve));
          if (closed || calls.get(callId) !== admission || cancelled.has(callId))
            fail('result_transfer_cancelled');
          await admission.revalidate();
          if (closed || calls.get(callId) !== admission || cancelled.has(callId))
            fail('result_transfer_cancelled');
        }
        const text = JSON.stringify(result);
        // A UTF-16 length lower bound rejects plainly oversized strings before encoding.
        if (text.length > MOBILE_RESULT_MAX_BYTES) fail('result_transfer_size_exceeded');
        const byteLength = utf8ByteLength(text);
        if (
          byteLength > MOBILE_RESULT_MAX_BYTES ||
          bytesHeld + byteLength > MOBILE_RESULT_MAX_BYTES
        )
          fail('result_transfer_capacity');
        const encoded = new TextEncoder().encode(text);
        // Some standard adapters return a view into a larger scratch buffer.
        // Retain only the bytes charged to this snapshot's budget.
        const bytes = encoded.byteLength === encoded.buffer.byteLength ? encoded : encoded.slice();
        const transferId = newEntityId();
        const descriptor: MobileResultTransfer = {
          kind: 'keeco.result-transfer',
          version: 1,
          transferId,
          sourceCallId: callId,
          sourceEntry: admission.entry,
          byteLength: bytes.length,
          sha256: sha256BytesHex(bytes),
          chunkBytes: MOBILE_RESULT_CHUNK_BYTES,
          // Native clocks can return fractional milliseconds; the wire expiry is an integer.
          expiresAt: Math.floor(now()) + MOBILE_RESULT_TTL_MS
        };
        const record: RecordState = {
          sourceCallId: callId,
          sourceEntry: admission.entry,
          revalidate: admission.revalidate,
          bytes,
          descriptor,
          nextOffset: 0,
          busy: false,
          timer: schedule(() => remove(transferId), MOBILE_RESULT_TTL_MS)
        };
        records.set(transferId, record);
        bytesHeld += bytes.length;
        calls.delete(callId);
        return descriptor;
      });
      serial = work.then(
        () => undefined,
        () => undefined
      );
      try {
        return await work;
      } catch (error) {
        releaseCall(callId);
        throw error;
      } finally {
        releaseExecution(callId);
      }
    },
    releaseCall,
    finishCall(callId) {
      calls.delete(callId);
      releaseExecution(callId);
    },
    invalidate
  };
  const entries = new Map<string, TrustedEntryHandler>();
  entries.set('result.read', async (raw) => {
    const parsed = mobileTransferPayloads['result.read'].safeParse(raw);
    if (!parsed.success)
      throw new TrustedEntryFailure('trusted_payload_invalid', '无效的结果传输请求');
    const request = parsed.data;
    const record = records.get(request.transferId);
    if (closed || !record || record.sourceCallId !== request.sourceCallId)
      fail('result_transfer_missing');
    if (now() >= record.descriptor.expiresAt) {
      remove(request.transferId);
      fail('result_transfer_expired');
    }
    if (record.busy) fail('result_transfer_busy');
    record.busy = true;
    try {
      await record.revalidate();
      if (
        closed ||
        records.get(request.transferId) !== record ||
        now() >= record.descriptor.expiresAt
      )
        fail('result_transfer_expired');
      if (request.offset !== record.nextOffset && request.offset !== record.lastOffset)
        fail('result_transfer_offset_invalid');
      if (request.offset >= record.bytes.length) fail('result_transfer_offset_invalid');
      const nextOffset = Math.min(request.offset + MOBILE_RESULT_CHUNK_BYTES, record.bytes.length);
      const data = encodeBase64Text(record.bytes.subarray(request.offset, nextOffset));
      record.lastOffset = request.offset;
      record.nextOffset = nextOffset;
      return {
        transferId: request.transferId,
        sourceCallId: request.sourceCallId,
        offset: request.offset,
        data,
        nextOffset,
        done: nextOffset === record.bytes.length
      };
    } catch (error) {
      remove(request.transferId);
      throw error;
    } finally {
      record.busy = false;
    }
  });
  entries.set('result.release', async (raw) => {
    const parsed = mobileTransferPayloads['result.release'].safeParse(raw);
    if (!parsed.success)
      throw new TrustedEntryFailure('trusted_payload_invalid', '无效的结果传输释放');
    const record = records.get(parsed.data.transferId);
    if (record && record.sourceCallId !== parsed.data.sourceCallId) fail('result_transfer_missing');
    remove(parsed.data.transferId);
    return { released: true };
  });
  return {
    transport,
    entries,
    dispose() {
      closed = true;
      invalidate();
      for (const id of [...waiting.keys(), ...executing]) releaseExecution(id);
      wakeCapacity();
    },
    usage() {
      return { active: records.size, bytes: bytesHeld, pending: calls.size };
    },
    readConcurrency() {
      return { executing: executing.size, waiting: waiting.size };
    }
  };
}

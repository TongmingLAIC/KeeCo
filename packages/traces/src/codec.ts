import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync, gzip, gunzip } from 'node:zlib';
import { TRACE_ARCHIVE_SCHEMA } from './keys.js';

/** Gzip archive envelope for one trace row. Integrity is anchored on the
 *  stored bytes: the ledger records sha256(gzipped) + byte length, and cold
 *  reads verify both before handing a trace back (no smoke data). */

export interface TraceArchiveEnvelope<TTrace> {
  readonly schema: typeof TRACE_ARCHIVE_SCHEMA;
  readonly archivedAt: string;
  readonly trace: TTrace;
}

export interface EncodedTraceArchive {
  readonly body: Buffer;
  readonly sha256: string;
  readonly bytes: number;
}

const MAX_TRACE_BYTES = 8 * 1024 * 1024;

export function encodeTraceArchive<TTrace>(trace: TTrace, now = new Date()): EncodedTraceArchive {
  const envelope: TraceArchiveEnvelope<TTrace> = {
    schema: TRACE_ARCHIVE_SCHEMA,
    archivedAt: now.toISOString(),
    trace
  };
  const json = JSON.stringify(envelope);
  if (Buffer.byteLength(json) > MAX_TRACE_BYTES) throw new Error('trace_archive_size_exceeded');
  const body = gzipSync(Buffer.from(json, 'utf8'));
  return { body, sha256: createHash('sha256').update(body).digest('hex'), bytes: body.length };
}

export function decodeTraceArchive<TTrace>(body: Buffer): TTrace {
  if (body.length > MAX_TRACE_BYTES) throw new Error('trace_archive_size_exceeded');
  return traceFromEnvelope<TTrace>(gunzipSync(body, { maxOutputLength: MAX_TRACE_BYTES }));
}

function traceFromEnvelope<TTrace>(plain: Buffer): TTrace {
  const envelope: unknown = JSON.parse(plain.toString('utf8'));
  if (
    !envelope ||
    typeof envelope !== 'object' ||
    !('schema' in envelope) ||
    envelope.schema !== TRACE_ARCHIVE_SCHEMA
  )
    throw new Error('Unsupported trace archive schema');
  if (
    !('archivedAt' in envelope) ||
    typeof envelope.archivedAt !== 'string' ||
    !Number.isFinite(Date.parse(envelope.archivedAt)) ||
    !('trace' in envelope)
  )
    throw new Error('Invalid trace archive envelope');
  return envelope.trace as TTrace;
}

// Request paths use asynchronous zlib work with admission before allocating a
// compression job. Legacy synchronous exports remain for offline compatibility.
let activeCodecs = 0;
async function codecSlot<T>(work: () => Promise<T>): Promise<T> {
  if (activeCodecs >= 4) throw new Error('trace_codec_capacity_exceeded');
  activeCodecs++;
  try {
    return await work();
  } finally {
    activeCodecs--;
  }
}
export async function encodeTraceArchiveAsync<TTrace>(
  trace: TTrace,
  now = new Date()
): Promise<EncodedTraceArchive> {
  return codecSlot(async () => {
    const json = JSON.stringify({
      schema: TRACE_ARCHIVE_SCHEMA,
      archivedAt: now.toISOString(),
      trace
    });
    if (Buffer.byteLength(json) > MAX_TRACE_BYTES) throw new Error('trace_archive_size_exceeded');
    const body = await new Promise<Buffer>((resolve, reject) =>
      gzip(json, (error, result) => (error ? reject(error) : resolve(result)))
    );
    return { body, sha256: createHash('sha256').update(body).digest('hex'), bytes: body.length };
  });
}
export async function decodeTraceArchiveAsync<TTrace>(body: Buffer): Promise<TTrace> {
  return codecSlot(async () => {
    if (body.length > MAX_TRACE_BYTES) throw new Error('trace_archive_size_exceeded');
    const plain = await new Promise<Buffer>((resolve, reject) =>
      gunzip(body, { maxOutputLength: MAX_TRACE_BYTES }, (error, result) =>
        error ? reject(error) : resolve(result)
      )
    );
    return traceFromEnvelope<TTrace>(plain);
  });
}

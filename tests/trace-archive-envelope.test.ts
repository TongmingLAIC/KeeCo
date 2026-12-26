import { gzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import {
  decodeTraceArchive,
  decodeTraceArchiveAsync,
  encodeTraceArchive,
  encodeTraceArchiveAsync
} from '../packages/traces/src/codec.js';
import { traceArchiveKey } from '../packages/traces/src/keys.js';

it('decodes the same envelope through online and offline readers', async () => {
  const trace = { requestId: 'api:trace' };
  const { body } = encodeTraceArchive(trace);
  expect(decodeTraceArchive(body)).toEqual(trace);
  await expect(decodeTraceArchiveAsync(body)).resolves.toEqual(trace);
});

it.each([
  { schema: 'keeco.trace.v1', archivedAt: '2026-08-09T10:00:00Z' },
  { schema: 'keeco.trace.v1', archivedAt: 'invalid', trace: {} }
])('rejects incomplete v1 archives in both readers', async (value) => {
  const body = gzipSync(JSON.stringify(value));
  expect(() => decodeTraceArchive(body)).toThrow('Invalid trace archive envelope');
  await expect(decodeTraceArchiveAsync(body)).rejects.toThrow('Invalid trace archive envelope');
});

it.each(['', '../other', 'tenant/nested', 'tenant\\bad', '.', '..', 'a'.repeat(129)])(
  'rejects unsafe tenantId %j when building trace archive keys',
  (badTenant) => {
    expect(() => traceArchiveKey(badTenant, new Date('2026-12-09T00:00:00Z'), 'api:req-1')).toThrow(
      'Invalid tenant id for archive key'
    );
  }
);

it.each(['', '../escape', 'a/b', '.', '..'])(
  'rejects unsafe requestId %j when building trace archive keys',
  (badRequestId) => {
    expect(() =>
      traceArchiveKey('tenant-1', new Date('2026-12-09T00:00:00Z'), badRequestId)
    ).toThrow('Invalid request id for archive key');
  }
);

it('rejects gzip bombs exceeding MAX_TRACE_BYTES in both sync and async readers', async () => {
  const bomb = gzipSync(
    Buffer.from(
      JSON.stringify({
        schema: 'keeco.trace.v1',
        archivedAt: '2026-12-26T00:00:00Z',
        trace: { requestId: 'api:bomb', payload: 'A'.repeat(9 * 1024 * 1024) }
      }),
      'utf8'
    )
  );
  expect(() => decodeTraceArchive(bomb)).toThrow(
    /Cannot create a Buffer larger than|ERR_BUFFER_TOO_LARGE/
  );
  await expect(decodeTraceArchiveAsync(bomb)).rejects.toThrow(
    /Cannot create a Buffer larger than|ERR_BUFFER_TOO_LARGE/
  );
});

it('rejects oversized compressed inputs before zlib in both sync and async readers', async () => {
  const oversized = Buffer.alloc(8 * 1024 * 1024 + 1, 0x41);
  expect(() => decodeTraceArchive(oversized)).toThrow('trace_archive_size_exceeded');
  await expect(decodeTraceArchiveAsync(oversized)).rejects.toThrow('trace_archive_size_exceeded');
});

it('rejects oversized trace payloads in both sync and async encoders', async () => {
  const huge = { requestId: 'api:huge', payload: 'B'.repeat(8 * 1024 * 1024 + 1024) };
  expect(() => encodeTraceArchive(huge)).toThrow('trace_archive_size_exceeded');
  await expect(encodeTraceArchiveAsync(huge)).rejects.toThrow('trace_archive_size_exceeded');
});

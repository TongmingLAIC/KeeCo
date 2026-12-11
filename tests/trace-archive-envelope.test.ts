import { gzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import {
  decodeTraceArchive,
  decodeTraceArchiveAsync,
  encodeTraceArchive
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

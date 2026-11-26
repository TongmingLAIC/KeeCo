import { gzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import {
  decodeTraceArchive,
  decodeTraceArchiveAsync,
  encodeTraceArchive
} from '../packages/traces/src/codec.js';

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

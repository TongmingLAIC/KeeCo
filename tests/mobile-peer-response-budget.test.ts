import { describe, expect, it } from 'vitest';
import { boundedPeerSessionResponse } from '../apps/mobile/host/trusted-peer-entries.js';
import { validateTrustedSettlement } from '../apps/mobile/src/trusted-abi.js';

describe('mobile peer response settlement', () => {
  const deep = Array.from({ length: 20 }).reduce<object>((body) => ({ body }), {});
  const wide = { items: Array.from({ length: 4200 }, () => 1) };
  it.each([deep, wide])(
    'returns a deliverable 413 for a successful GET beyond the bridge budget',
    (body) => {
      const result = boundedPeerSessionResponse('GET', { status: 200, body });
      expect(result).toEqual({ status: 413, body: { code: 'peer_response_too_large' } });
      expect(
        validateTrustedSettlement({ kind: 'completion', callId: 'call', ok: true, result }).ok
      ).toBe(true);
    }
  );
  it('keeps small GET data, denials, and already-executed writes intact', () => {
    const part = { status: 206, body: { offset: 0, data: 'aGVsbG8=' } };
    const denial = { status: 403, body: { code: 'peer_resource_denied' } };
    const write = { status: 200, body: deep };
    expect(boundedPeerSessionResponse('GET', part)).toBe(part);
    expect(boundedPeerSessionResponse('GET', denial)).toBe(denial);
    expect(boundedPeerSessionResponse('POST', write)).toBe(write);
  });
});

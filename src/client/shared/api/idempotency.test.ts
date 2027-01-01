import { describe, expect, it, vi } from 'vitest';
import { createClientIdempotencyKey, createClientCorrelationToken } from './idempotency';

describe('createClientIdempotencyKey', () => {
  it('creates request keys without relying on crypto.randomUUID', () => {
    const first = createClientIdempotencyKey('oci-construction');
    const second = createClientIdempotencyKey('oci-construction');

    expect(first).toMatch(/^oci-construction:[0-9a-f]{32}$/);
    expect(second).not.toBe(first);
  });

  it('rejects an empty operation scope', () => {
    expect(() => createClientIdempotencyKey(' ')).toThrow('幂等操作是必填项。');
  });
});

describe('createClientCorrelationToken', () => {
  it('creates opaque correlation tokens, never UUIDs or domain resource IDs', () => {
    const randomUUID = globalThis.crypto?.randomUUID;
    const spy =
      typeof randomUUID === 'function' ? vi.spyOn(globalThis.crypto, 'randomUUID') : undefined;
    const first = createClientCorrelationToken();
    const second = createClientCorrelationToken();
    expect(first).toMatch(/^client:[0-9a-f]{32}$/);
    expect(second).not.toBe(first);
    expect(spy?.mock.calls ?? []).toHaveLength(0);
    spy?.mockRestore();
  });
});

import { describe, expect, it } from 'vitest';
import {
  CONNECTION_PUBLIC_PATHS,
  isLoopbackAddress,
  PROTECTED_API_PREFIXES
} from '../apps/api/src/composition/web/request-policy.js';

describe('request policy', () => {
  it('treats only loopback peers as local', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('::1')).toBe(true);
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackAddress(undefined)).toBe(true);
    expect(isLoopbackAddress('10.0.0.8')).toBe(false);
    expect(isLoopbackAddress('::ffff:10.0.0.8')).toBe(false);
  });

  it('keeps protected prefixes rooted and free of public families', () => {
    expect(PROTECTED_API_PREFIXES.length).toBeGreaterThan(100);
    for (const prefix of PROTECTED_API_PREFIXES) expect(prefix.startsWith('/')).toBe(true);
    expect(PROTECTED_API_PREFIXES).toContain('/api/v1/sessions');
    expect(PROTECTED_API_PREFIXES).toContain('/api/v1/office');
    expect(PROTECTED_API_PREFIXES).toContain('/api/v1/runtime-plugins');
    expect(PROTECTED_API_PREFIXES).toContain('/api/v1/runs');
    expect(PROTECTED_API_PREFIXES).toContain('/api/v1/models');
    expect(PROTECTED_API_PREFIXES).not.toContain('/api/v1/auth');
    expect(PROTECTED_API_PREFIXES).not.toContain('/health');
  });

  // These paths may sit under a protected prefix (e.g. /api/v1/connectors);
  // the session gate exempts them BEFORE the prefix check, so the set — not
  // disjointness — is the contract.
  it('lists the proof-carrying transport paths the session gate exempts first', () => {
    expect(new Set(CONNECTION_PUBLIC_PATHS).size).toBe(CONNECTION_PUBLIC_PATHS.size);
    for (const path of [
      '/api/v1/connectors/devices/pairing/invitations',
      '/api/v1/connectors/devices/pairing/consume',
      '/api/v1/connectors/devices/credentials/rotate',
      '/api/v1/connectors/devices/lease',
      '/api/v1/device-access/preview'
    ]) {
      expect(CONNECTION_PUBLIC_PATHS.has(path), path).toBe(true);
    }
  });
});

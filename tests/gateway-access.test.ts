import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  CURRENT_HASH_SCHEME,
  GatewayKeyError,
  GatewayKeyService,
  InMemoryGatewayApiKeyStore,
  SqlGatewayApiKeyStore,
  hashGatewayToken,
  legacySha256Hex,
  type GatewayApiKeyStore
} from '@keeco/model-gateway';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * P09 batch 2: gateway API key lifecycle. The same contract suite runs over
 * the in-memory store and (when .local/test-database.yaml exists) PostgreSQL
 * migration 0010. Security invariants under test: plaintext is returned
 * exactly once, only hashes are stored, verification rejects
 * revoked/expired/foreign tokens, and every mutation is tenant-scoped.
 */

function accessContract(name: string, make: () => Promise<GatewayApiKeyStore>): void {
  describe(`gateway key service (${name})`, () => {
    it('returns plaintext once; stores only the versioned hash', async () => {
      const service = new GatewayKeyService(await make());
      const { key, token } = await service.create({ tenantId: 't1', name: 'ci-bot' });
      expect(token).toMatch(/^keeco-sk-[0-9a-f]{48}$/);
      expect(key.tokenPreview).toBe(`${token.slice(0, 13)}…${token.slice(-4)}`);
      expect('tokenHash' in key).toBe(false);
      const stored = await service.list('t1');
      expect(stored).toHaveLength(1);
      expect(JSON.stringify(stored[0])).not.toContain(token);
      expect(hashGatewayToken(token).startsWith('v2:')).toBe(true);
    });

    it('verifies an active key and stamps last_used_at', async () => {
      const service = new GatewayKeyService(await make());
      const { key, token } = await service.create({ tenantId: 't1', name: 'app' });
      expect(key.lastUsedAt).toBeNull();
      const view = await service.verify(token);
      expect(view.id).toBe(key.id);
      expect(view.status).toBe('active');
      const [after] = await service.list('t1');
      expect(after?.lastUsedAt).not.toBeNull();
    });

    it('rejects unknown, malformed, revoked and expired tokens distinctly', async () => {
      const service = new GatewayKeyService(await make());
      const { key, token } = await service.create({ tenantId: 't1', name: 'app' });
      const expired = await service.create({
        tenantId: 't1',
        name: 'old',
        expiresAt: '2000-01-01T00:00:00.000Z'
      });

      await expect(service.verify(`keeco-sk-${'0'.repeat(48)}`)).rejects.toSatisfy(
        (e: unknown) => e instanceof GatewayKeyError && e.code === 'gateway_key_invalid'
      );
      await expect(service.verify('not-a-gateway-token')).rejects.toSatisfy(
        (e: unknown) => e instanceof GatewayKeyError && e.code === 'gateway_key_invalid'
      );
      await expect(service.verify(expired.token)).rejects.toSatisfy(
        (e: unknown) => e instanceof GatewayKeyError && e.code === 'gateway_key_expired'
      );

      await service.revoke('t1', key.id);
      await expect(service.verify(token)).rejects.toSatisfy(
        (e: unknown) => e instanceof GatewayKeyError && e.code === 'gateway_key_revoked'
      );
    });

    it('rotates in place: old token dies, new token works, id is stable', async () => {
      const service = new GatewayKeyService(await make());
      const { key, token } = await service.create({ tenantId: 't1', name: 'rotator' });
      const rotated = await service.rotate('t1', key.id);
      expect(rotated.key.id).toBe(key.id);
      expect(rotated.token).not.toBe(token);
      expect(rotated.token).toMatch(/^keeco-sk-[0-9a-f]{48}$/);
      await expect(service.verify(token)).rejects.toSatisfy(
        (e: unknown) => e instanceof GatewayKeyError && e.code === 'gateway_key_invalid'
      );
      expect((await service.verify(rotated.token)).id).toBe(key.id);
      expect(await service.list('t1')).toHaveLength(1);
    });

    it('upgrades hashScheme to CURRENT_HASH_SCHEME when rotating a legacy-hashed personal key', async () => {
      const store = await make();
      const now = '2026-01-01T00:00:00.000Z';
      await store.insert({
        id: 'legacy-key-1',
        tenantId: 't1',
        userId: 'user-1',
        name: 'imported-legacy',
        tokenPreview: 'lk_legacy…1234',
        tokenHash: legacySha256Hex('lk_legacy_imported_token_1234'),
        scopes: {},
        status: 'active',
        expiresAt: null,
        lastUsedAt: null,
        revokedAt: null,
        createdAt: now,
        updatedAt: now,
        serviceAccountId: null,
        purpose: 'general',
        appKind: 'api_key',
        rotationDueAt: null,
        replacementKeyId: null,
        hashScheme: 'legacy-sha256-hex'
      });
      const service = new GatewayKeyService(store);
      const rotated = await service.rotate('t1', 'legacy-key-1');
      expect(rotated.key.hashScheme).toBe(CURRENT_HASH_SCHEME);
      const verified = await service.verify(rotated.token);
      expect(verified.id).toBe('legacy-key-1');
      expect(verified.hashScheme).toBe(CURRENT_HASH_SCHEME);
    });

    it('scopes every operation to its tenant', async () => {
      const service = new GatewayKeyService(await make());
      const { key } = await service.create({ tenantId: 't1', name: 'mine' });
      await service.create({ tenantId: 't2', name: 'theirs' });

      expect(await service.list('t1')).toHaveLength(1);
      expect(await service.list('t2')).toHaveLength(1);
      await expect(service.revoke('t2', key.id)).rejects.toSatisfy(
        (e: unknown) => e instanceof GatewayKeyError && e.code === 'gateway_key_not_found'
      );
      await expect(service.rotate('t2', key.id)).rejects.toSatisfy(
        (e: unknown) => e instanceof GatewayKeyError && e.code === 'gateway_key_not_found'
      );
      // Untouched: the key is still active in its own tenant.
      const [still] = await service.list('t1');
      expect(still?.status).toBe('active');
    });

    it('carries scopes and optional expiry through create/list', async () => {
      const service = new GatewayKeyService(await make());
      const { key } = await service.create({
        tenantId: 't1',
        userId: 'user-9',
        name: 'scoped',
        scopes: { endpoints: ['chat'], models: ['model-a'] },
        expiresAt: '2999-01-01T00:00:00.000Z'
      });
      const [row] = await service.list('t1');
      expect(row?.scopes).toEqual({ endpoints: ['chat'], models: ['model-a'] });
      expect(row?.userId).toBe('user-9');
      expect(row?.expiresAt).toBe('2999-01-01T00:00:00.000Z');
      expect(key.expiresAt).toBe('2999-01-01T00:00:00.000Z');
    });
  });
}

accessContract('in-memory', async () => new InMemoryGatewayApiKeyStore());

const databaseConfig = resolve('.local/test-database.yaml');
if (existsSync(databaseConfig)) {
  let pool: Pool | null = null;
  let schema = '';
  afterEach(async () => {
    if (!pool) return;
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
      pool = null;
    }
  });
  const reset = async (): Promise<void> => {
    const config = await loadConfig(databaseConfig);
    if (!config.database) throw new Error('Integration database is not configured');
    schema = `gateway_access_${randomBytes(8).toString('hex')}`;
    pool = createPool({ ...config.database, schema }, () => {});
    await migrateTestSchema(pool, schema);
  };
  accessContract('PostgreSQL', async () => {
    await reset();
    return new SqlGatewayApiKeyStore(postgresEngine(pool!, { detached: true }));
  });
}

describe('gateway key service fail-closed guards (in-memory)', () => {
  it('fails closed when expiresAt or rotationDueAt is unparseable', async () => {
    const store = new InMemoryGatewayApiKeyStore();
    const service = new GatewayKeyService(store);
    const badExpiry = await service.create({
      tenantId: 't1',
      name: 'corrupt-expiry',
      expiresAt: 'not-a-timestamp'
    });
    await expect(service.verify(badExpiry.token)).rejects.toSatisfy(
      (e: unknown) => e instanceof GatewayKeyError && e.code === 'gateway_key_expired'
    );
    await expect(service.inspect('t1', badExpiry.key.id)).rejects.toSatisfy(
      (e: unknown) => e instanceof GatewayKeyError && e.code === 'gateway_key_expired'
    );

    const badRotation = await service.create({ tenantId: 't1', name: 'corrupt-rotation' });
    await store.update('t1', badRotation.key.id, {
      rotationDueAt: 'not-a-timestamp',
      updatedAt: '2026-01-01T00:00:00.000Z'
    });
    await expect(service.verify(badRotation.token)).rejects.toSatisfy(
      (e: unknown) => e instanceof GatewayKeyError && e.code === 'gateway_key_rotation_due'
    );
    await expect(service.inspect('t1', badRotation.key.id)).rejects.toSatisfy(
      (e: unknown) => e instanceof GatewayKeyError && e.code === 'gateway_key_rotation_due'
    );
  });

  it('fails closed in verifyRotationLink when held or proposed scopes are malformed', async () => {
    const store = new InMemoryGatewayApiKeyStore();
    const service = new GatewayKeyService(store);
    const now = '2026-01-01T00:00:00.000Z';
    await store.insert({
      id: 'proposed-unrestricted',
      tenantId: 't1',
      userId: null,
      name: 'proposed',
      tokenPreview: 'lkdg_prop…0002',
      tokenHash: hashGatewayToken('lkdg_prop_token_00000000000000000002'),
      scopes: {},
      status: 'active',
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
      serviceAccountId: 'sa-1',
      purpose: 'general',
      appKind: 'api_key',
      rotationDueAt: null,
      replacementKeyId: null,
      hashScheme: CURRENT_HASH_SCHEME
    });
    await store.insert({
      id: 'held-malformed',
      tenantId: 't1',
      userId: null,
      name: 'held',
      tokenPreview: 'lkdg_held…0001',
      tokenHash: hashGatewayToken('lkdg_held_token_00000000000000000001'),
      scopes: { endpoints: 'chat' },
      status: 'active',
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
      serviceAccountId: 'sa-1',
      purpose: 'general',
      appKind: 'api_key',
      rotationDueAt: null,
      replacementKeyId: 'proposed-unrestricted',
      hashScheme: CURRENT_HASH_SCHEME
    });
    const verdict = await service.verifyRotationLink({
      tenantId: 't1',
      subjectId: 'sa-1',
      heldCredentialId: 'held-malformed',
      proposedCredentialId: 'proposed-unrestricted'
    });
    expect(verdict).toEqual({
      ok: false,
      reason: 'scope_expansion',
      proposedCredentialId: 'proposed-unrestricted'
    });
  });
});

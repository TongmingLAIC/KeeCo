import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase } from '@keeco/storage';
import {
  openSqliteAccountIdentityStore,
  openSqliteDeviceTrustStore,
  type AccountUseCaseMetadata,
  type OutboundCredentialSealer
} from '@keeco/identity';
import {
  SecretsAccess,
  generateMasterKey,
  type HostMasterKeyProvider,
  type MasterKeyMaterial,
  type MasterKeyState
} from '@keeco/secrets';

/**
 * Batch 8 (user-inspection 03b): the OUTBOUND credential registry — the
 * initiator-side durable twin of a successful remote pairing consume, with
 * record/rotate/forget writes and the TWO read faces (three-answer
 * credential lookup + credential-agnostic enrollment-endpoint facts).
 * Sources only, never executed during development; one temporary owner
 * database per test, nothing touches the shared PostgreSQL schema.
 *
 * Acceptance anchors: 03b (persist/read/rotate/revoke of trusted outbound
 * credentials), H14 (expiry judged on floored effective time, row kept so
 * rotation can recover), A04's cloud scope resolution seam (endpointFor
 * states facts only; the tenant comparison belongs to the composition).
 *
 * P1 repair (2026-10-18): the usable key is SEALED at rest through the
 * injected host keyring (`OutboundCredentialSealer` over `SecretsAccess`).
 * These tests also pin the sealing edge cases: legacy plaintext refusal and
 * its audited idempotent migration, keyring rotation re-seal, tamper refusal
 * with rotation recovery, locked-vault refusal, and the no-keyring refusal —
 * always fail-closed, never a plaintext or dev-key fallback.
 */

const metadata = (deviceKey?: string): AccountUseCaseMetadata => ({
  ip: '127.0.0.1',
  userAgent: 'keeco-outbound-credential-test',
  deviceKey
});

/**
 * Minimal in-memory HostMasterKeyProvider for the sealing tests. It mirrors the
 * frozen OS-bridge port — state()/current()/historical() — and can report
 * `locked` so the fail-closed path is exercised without any production
 * fallback. Material is random per test (generateMasterKey); nothing here is a
 * shipped key or a dev-key path.
 */
class TestKeyProvider implements HostMasterKeyProvider {
  stateValue: MasterKeyState = 'available';
  constructor(
    readonly material: MasterKeyMaterial,
    private readonly retired: readonly MasterKeyMaterial[] = []
  ) {}
  async state(): Promise<MasterKeyState> {
    return this.stateValue;
  }
  async current(): Promise<MasterKeyMaterial> {
    return this.material;
  }
  async historical(keyId: string): Promise<MasterKeyMaterial | null> {
    return this.retired.find((entry) => entry.keyId === keyId) ?? null;
  }
  async retiredKeyIds(): Promise<readonly string[]> {
    return this.retired.map((entry) => entry.keyId);
  }
}

/**
 * The frozen composition adapter shape (A02/A01 interface request): the
 * identity package owns the neutral `OutboundCredentialSealer` port and no key
 * material; this thin projection over the host `SecretsAccess` supplies the
 * four members, AAD passed through untouched.
 */
function sealerOf(access: SecretsAccess): OutboundCredentialSealer {
  return {
    activeKeyId: async () => (await access.box()).activeKeyId,
    seal: (plaintext, aad) => access.seal(plaintext, aad),
    unseal: (ciphertext, aad) => access.unseal(ciphertext, aad),
    sealedByActiveKey: (ciphertext, aad) => access.sealedByActiveKey(ciphertext, aad)
  };
}

/** Master-key material named exactly as the host keyring would hand it over. */
function keyMaterialOf(masterKey: string, keyId = 'fixture-slot'): MasterKeyMaterial {
  return { keyId, key: new Uint8Array(Buffer.from(masterKey, 'base64')) };
}

async function openAuthority(options: { masterKey?: string; sealer?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-outbound-credential-'));
  const dbPath = join(directory, 'keeco.sqlite3');
  const db = await SqliteDatabase.open(dbPath);
  const masterKey = options.masterKey ?? generateMasterKey();
  let clock = new Date('2026-10-18T10:00:00.000Z');
  const now = () => clock;
  // The open applies the identity domain migrations (the trust store's tables
  // assume that schema on this owner file) and yields the account use case the
  // pairing-consume test drives. Real TTLs: `localDefault()` derives the
  // session expiry from `now + sessionTtlMs`, and an absent TTL yields NaN ⇒
  // `toISOString()` throws 'Invalid time value' (T1259 E-CRED-STORE twin of
  // the recovery fixture defect).
  const accounts = await openSqliteAccountIdentityStore(db, {
    sessionTtlMs: 60_000,
    rememberMeTtlMs: 600_000,
    now
  });
  const provider = new TestKeyProvider(keyMaterialOf(masterKey));
  const access = new SecretsAccess(provider);
  const trust = await openSqliteDeviceTrustStore(db, {
    now,
    ...(options.sealer === false ? {} : { outboundSealer: sealerOf(access) })
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await db.close();
  };
  const cleanup = async () => {
    try {
      await close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  return {
    db,
    dbPath,
    directory,
    masterKey,
    accounts,
    trust,
    provider,
    access,
    close,
    cleanup,
    now,
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms);
    }
  };
}

/** Reopens the SAME owner database under a caller-supplied host keyring —
 * the "close and reopen the host" shape, in-process (the cross-PROCESS twin
 * lives in A05's admission suite). */
async function reopenAuthority(dbPath: string, provider: TestKeyProvider, clock: () => Date) {
  const db = await SqliteDatabase.open(dbPath);
  const access = new SecretsAccess(provider);
  const trust = await openSqliteDeviceTrustStore(db, {
    now: clock,
    outboundSealer: sealerOf(access)
  });
  return { db, trust, access, close: () => db.close() };
}

const remoteConsume = (targetScope: string, overrides?: { expiresAt?: string | null }) => ({
  targetScope,
  deviceKey: 'outbound-key-1',
  generation: 1,
  expiresAt: overrides?.expiresAt ?? null,
  baseUrl: 'https://peer.example.test',
  targetTenantId: 'tenant-at-target'
});

describe('data: personal local outbound credential registry', () => {
  it('records after a remote consume and answers both read faces live', async () => {
    const ctx = await openAuthority();
    try {
      const recorded = await ctx.trust.recordOutboundCredential(remoteConsume('device:9f1d'));
      expect(recorded).toMatchObject({
        targetScope: 'device:9f1d',
        deviceKey: 'outbound-key-1',
        generation: 1,
        expiresAt: null,
        baseUrl: 'https://peer.example.test/',
        targetTenantId: 'tenant-at-target'
      });

      // Face 1 — three-answer lookup: ok carries the usable client material.
      const lookup = await ctx.trust.outboundCredentialOf('device:9f1d');
      expect(lookup).toMatchObject({ kind: 'ok', deviceKey: 'outbound-key-1' });

      // Face 2 — enrollment facts over the SAME row, {baseUrl, tenantId}.
      await expect(ctx.trust.endpointFor('device:9f1d')).resolves.toEqual({
        baseUrl: 'https://peer.example.test/',
        tenantId: 'tenant-at-target'
      });
      // Unknown scope is total null on both faces — no existence leak.
      expect(await ctx.trust.outboundCredentialOf('device:unknown')).toBeNull();
      expect(await ctx.trust.endpointFor('device:unknown')).toBeNull();

      // Host-level audit: the actor is the owner host, never a session.
      const audit = (
        await ctx.db.query(
          "SELECT actor_kind,actor_subject_id,action,resource_type,resource_id FROM identity_audit_log WHERE resource_type='outbound_credential'"
        )
      ).rows;
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        actor_kind: 'host',
        actor_subject_id: null,
        action: 'account.outbound_credential.record',
        resource_id: 'device:9f1d'
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it('rotates the credential while preserving the enrollment facts it learned', async () => {
    const ctx = await openAuthority();
    try {
      await ctx.trust.recordOutboundCredential(remoteConsume('cloud:tenant-x'));
      const first = await ctx.trust.outboundCredentialOf('cloud:tenant-x');
      if (first?.kind !== 'ok') throw new Error('expected a live enrollment');
      const learnedAt = first.learnedAt;

      ctx.advance(90_000);
      const rotated = await ctx.trust.rotateOutboundCredential({
        expected: first,
        targetScope: 'cloud:tenant-x',
        deviceKey: 'outbound-key-2',
        generation: 2,
        expiresAt: '2026-12-01T00:00:00.000Z'
      });
      expect(rotated.deviceKey).toBe('outbound-key-2');
      expect(rotated.generation).toBe(2);
      expect(rotated.expiresAt).toBe('2026-12-01T00:00:00.000Z');
      // Enrollment facts survive the credential swap (same target, same home).
      expect(rotated.baseUrl).toBe('https://peer.example.test/');
      expect(rotated.targetTenantId).toBe('tenant-at-target');
      expect(rotated.learnedAt).toBe(learnedAt);
      expect(rotated.updatedAt).toBeGreaterThan(learnedAt);

      const after = await ctx.trust.outboundCredentialOf('cloud:tenant-x');
      expect(after).toMatchObject({ kind: 'ok', deviceKey: 'outbound-key-2', generation: 2 });
      await expect(ctx.trust.endpointFor('cloud:tenant-x')).resolves.toEqual({
        baseUrl: 'https://peer.example.test/',
        tenantId: 'tenant-at-target'
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it('forgets (revokes) the enrollment on both faces, idempotently', async () => {
    const ctx = await openAuthority();
    try {
      await ctx.trust.recordOutboundCredential(remoteConsume('device:aa22'));
      await ctx.trust.forgetOutboundCredential('device:aa22');
      expect(await ctx.trust.outboundCredentialOf('device:aa22')).toBeNull();
      expect(await ctx.trust.endpointFor('device:aa22')).toBeNull();
      // Revocation audit names the retired generation.
      const audit = (
        await ctx.db.query(
          "SELECT action,payload FROM identity_audit_log WHERE resource_type='outbound_credential' AND action='account.outbound_credential.forget'"
        )
      ).rows;
      expect(JSON.parse(String(audit[0]?.['payload']))).toMatchObject({ generation: 1 });

      // Second forget of the same scope is a no-op, not an error.
      await expect(ctx.trust.forgetOutboundCredential('device:aa22')).resolves.toBeUndefined();
      const count = (
        await ctx.db.query(
          "SELECT COUNT(*) AS n FROM identity_audit_log WHERE resource_type='outbound_credential' AND action='account.outbound_credential.forget'"
        )
      ).rows[0];
      expect(Number(count?.['n'])).toBe(1);
    } finally {
      await ctx.cleanup();
    }
  });

  it('answers unavailable past the hard deadline but keeps the row for rotation (H14)', async () => {
    const ctx = await openAuthority();
    try {
      const expected = await ctx.trust.recordOutboundCredential(
        remoteConsume('device:expiring', {
          expiresAt: new Date(ctx.now().getTime() + 60_000).toISOString()
        })
      );
      ctx.advance(120_000);

      const expired = await ctx.trust.outboundCredentialOf('device:expiring');
      expect(expired).toMatchObject({ kind: 'unavailable' });

      // The row is deliberately kept on disk — rotation can still recover it.
      const kept = (
        await ctx.db.query(
          "SELECT COUNT(*) AS n FROM identity_outbound_target_credentials WHERE target_scope='device:expiring'"
        )
      ).rows[0];
      expect(Number(kept?.['n'])).toBe(1);

      // The endpoint face is credential-availability-AGNOSTIC: expiry refuses
      // at the credentials seam before any wire, it never hides the fact of
      // where the target lives.
      await expect(ctx.trust.endpointFor('device:expiring')).resolves.toEqual({
        baseUrl: 'https://peer.example.test/',
        tenantId: 'tenant-at-target'
      });

      // Rotation recovers the enrollment to a live credential.
      await ctx.trust.rotateOutboundCredential({
        expected,
        targetScope: 'device:expiring',
        deviceKey: 'outbound-key-2',
        generation: 2
      });
      await expect(ctx.trust.outboundCredentialOf('device:expiring')).resolves.toMatchObject({
        kind: 'ok',
        deviceKey: 'outbound-key-2',
        generation: 2
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it('refuses malformed records before any durable write, leaving nothing behind', async () => {
    const ctx = await openAuthority();
    try {
      // Registry-owned fields refuse as OUTBOUND_RECORD_INVALID…
      const invalidRecord: Array<Parameters<typeof ctx.trust.recordOutboundCredential>[0]> = [
        { ...remoteConsume('') },
        { ...remoteConsume('device:ok'), generation: 0 },
        { ...remoteConsume('device:ok'), generation: 1.5 },
        { ...remoteConsume('device:ok'), expiresAt: 'not-a-timestamp' },
        { ...remoteConsume('device:ok'), targetTenantId: '' }
      ];
      for (const input of invalidRecord) {
        await expect(ctx.trust.recordOutboundCredential(input)).rejects.toMatchObject({
          code: 'OUTBOUND_RECORD_INVALID',
          statusCode: 400
        });
      }
      // …while the baseUrl keeps the SHARED endpoint spelling gate (same
      // validator as setDeviceEndpoint — an unroutable or credential-
      // carrying base is refused with the endpoint vocabulary, 400 alike).
      const invalidBase: Array<Parameters<typeof ctx.trust.recordOutboundCredential>[0]> = [
        { ...remoteConsume('device:ok'), baseUrl: 'file:///etc/hosts' },
        { ...remoteConsume('device:ok'), baseUrl: 'https://user:pass@peer.example.test' }
      ];
      for (const input of invalidBase) {
        await expect(ctx.trust.recordOutboundCredential(input)).rejects.toMatchObject({
          code: 'ENDPOINT_INVALID',
          statusCode: 400
        });
      }
      const count = (
        await ctx.db.query('SELECT COUNT(*) AS n FROM identity_outbound_target_credentials')
      ).rows[0];
      expect(Number(count?.['n'])).toBe(0);
      // No audit either — a refused mirror never claims a remote success.
      const audit = (
        await ctx.db.query(
          "SELECT COUNT(*) AS n FROM identity_audit_log WHERE resource_type='outbound_credential'"
        )
      ).rows[0];
      expect(Number(audit?.['n'])).toBe(0);
    } finally {
      await ctx.cleanup();
    }
  });

  it('refuses to rotate an unregistered target and isolates sibling scopes', async () => {
    const ctx = await openAuthority();
    try {
      await expect(
        ctx.trust.rotateOutboundCredential({
          expected: undefined!,
          targetScope: 'device:never-paired',
          deviceKey: 'k',
          generation: 2
        })
      ).rejects.toMatchObject({ code: 'OUTBOUND_NOT_REGISTERED', statusCode: 404 });

      await ctx.trust.recordOutboundCredential(remoteConsume('device:first'));
      await expect(
        ctx.trust.rotateOutboundCredential({
          expected: undefined!,
          targetScope: 'device:second',
          deviceKey: 'k',
          generation: 2
        })
      ).rejects.toMatchObject({ code: 'OUTBOUND_NOT_REGISTERED' });
      // The registered sibling is untouched by the refused rotation.
      await expect(ctx.trust.outboundCredentialOf('device:first')).resolves.toMatchObject({
        kind: 'ok',
        generation: 1,
        deviceKey: 'outbound-key-1'
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it('completes the pairing-consume contract the registry mirrors (tenant + deadline)', async () => {
    const ctx = await openAuthority();
    try {
      const owner = await ctx.accounts.localDefault(metadata('local-issuer'));
      const issued = await ctx.trust.createPairingInvitation({
        token: owner.login.token,
        purpose: 'device-connect'
      });
      const consumed = await ctx.trust.consumePairingInvitation({
        code: issued.code,
        deviceKey: 'remote-initiator-key',
        metadata: metadata('remote-initiator-key'),
        endpointHint: 'https://initiator.example.test'
      });
      // Ruling (a): the consuming side learns the INVITING account's tenant —
      // derived from the invitation, never caller-supplied — so its outbound
      // record for this host can pre-check delegation scope mismatches.
      expect(consumed.tenantId).toBe(owner.tenantId);
      expect(consumed.tenantId).not.toBe('tenant-at-target');
      // This host's pairing issues no offline deadline today.
      expect(consumed.expiresAt).toBeNull();

      // The mirrored record built from those facts answers both faces.
      await ctx.trust.recordOutboundCredential({
        targetScope: 'local:this-host',
        deviceKey: 'remote-initiator-key',
        generation: consumed.generation,
        expiresAt: consumed.expiresAt,
        baseUrl: 'https://this-host.example.test',
        targetTenantId: consumed.tenantId
      });
      await expect(ctx.trust.endpointFor('local:this-host')).resolves.toEqual({
        baseUrl: 'https://this-host.example.test/',
        tenantId: owner.tenantId
      });

      // The DEVICE-side rotation this registry mirrors reports no deadline
      // either (DeviceCredentialRotated.expiresAt).
      const rotated = await ctx.trust.rotateDeviceCredential({
        token: owner.login.token,
        nextDeviceKey: 'local-issuer-next'
      });
      expect(rotated.expiresAt).toBeNull();
      expect(rotated.retiredGeneration).toBe(rotated.generation - 1);
    } finally {
      await ctx.cleanup();
    }
  });

  // ---- P1 repair (2026-10-18): sealed at rest, migration, rotation --------

  it('keeps the usable key sealed in the row and reopens it under the same host keyring', async () => {
    const ctx = await openAuthority();
    try {
      const secret = 'outbound-key-at-rest-1';
      await ctx.trust.recordOutboundCredential({
        ...remoteConsume('device:sealed'),
        deviceKey: secret
      });
      // The stored column is ciphertext + slot id, never the usable key.
      const row = (
        await ctx.db.query(
          "SELECT device_key,key_key_id FROM identity_outbound_target_credentials WHERE target_scope='device:sealed'"
        )
      ).rows[0];
      expect(String(row?.['device_key'])).not.toBe(secret);
      expect(String(row?.['device_key'])).not.toContain(secret);
      expect(typeof row?.['key_key_id']).toBe('string');
      expect(String(row?.['key_key_id']).length).toBeGreaterThan(0);

      // A host restart reconstructs the SAME keyring (same master key) and
      // still retrieves the secret; the endpoint face is untouched by sealing.
      await ctx.close();
      const reopened = await reopenAuthority(
        ctx.dbPath,
        new TestKeyProvider(keyMaterialOf(ctx.masterKey)),
        ctx.now
      );
      try {
        await expect(reopened.trust.outboundCredentialOf('device:sealed')).resolves.toMatchObject({
          kind: 'ok',
          deviceKey: secret
        });
        await expect(reopened.trust.endpointFor('device:sealed')).resolves.toEqual({
          baseUrl: 'https://peer.example.test/',
          tenantId: 'tenant-at-target'
        });
      } finally {
        await reopened.close();
      }
    } finally {
      await ctx.cleanup();
    }
  });

  it('seals legacy plaintext rows once, audited, and refuses them until migrated', async () => {
    const ctx = await openAuthority();
    try {
      const at = ctx.now().toISOString();
      // A pre-v8 row: plaintext credential, no keyring slot id.
      await ctx.db.query(
        `INSERT INTO identity_outbound_target_credentials
           (target_scope,device_key,generation,expires_at,base_url,target_tenant_id,learned_at,updated_at)
         VALUES (?,?,1,NULL,?,?,?,?)`,
        [
          'device:legacy',
          'legacy-plaintext-key-1',
          'https://legacy.example.test/',
          'tenant-legacy',
          at,
          at
        ]
      );
      // A row written through the live (already sealed) path counts as such.
      await ctx.trust.recordOutboundCredential(remoteConsume('device:live'));

      // Legacy plaintext is NEVER handed out as a usable key…
      await expect(ctx.trust.outboundCredentialOf('device:legacy')).rejects.toMatchObject({
        code: 'OUTBOUND_CREDENTIAL_UNSEALED',
        statusCode: 409
      });
      // …while the credential-agnostic endpoint face still answers.
      await expect(ctx.trust.endpointFor('device:legacy')).resolves.toEqual({
        baseUrl: 'https://legacy.example.test/',
        tenantId: 'tenant-legacy'
      });

      // One-shot audited migration: the plaintext is replaced, the row kept.
      await expect(ctx.trust.sealLegacyOutboundCredentials()).resolves.toEqual({
        sealed: 1,
        alreadySealed: 1
      });
      await expect(ctx.trust.outboundCredentialOf('device:legacy')).resolves.toMatchObject({
        kind: 'ok',
        deviceKey: 'legacy-plaintext-key-1'
      });
      const sealedRow = (
        await ctx.db.query(
          "SELECT device_key,key_key_id FROM identity_outbound_target_credentials WHERE target_scope='device:legacy'"
        )
      ).rows[0];
      expect(String(sealedRow?.['device_key'])).not.toContain('legacy-plaintext-key-1');
      expect(String(sealedRow?.['key_key_id'])).not.toBe('');

      // Idempotent rerun: nothing is rewritten and the counts converge.
      await expect(ctx.trust.sealLegacyOutboundCredentials()).resolves.toEqual({
        sealed: 0,
        alreadySealed: 2
      });
      const audits = (
        await ctx.db.query(
          "SELECT payload FROM identity_audit_log WHERE action='account.outbound_credential.seal'"
        )
      ).rows;
      expect(audits).toHaveLength(1);
      expect(JSON.parse(String(audits[0]?.['payload']))).toMatchObject({ generation: 1 });
    } finally {
      await ctx.cleanup();
    }
  });

  it('re-seals under the active rotation key while the retired slot stays readable', async () => {
    const ctx = await openAuthority();
    try {
      await ctx.trust.recordOutboundCredential(remoteConsume('device:rotating'));
      const retired = keyMaterialOf(ctx.masterKey, 'old-slot');
      const retiredSlotId = (await ctx.access.box()).activeKeyId;
      await ctx.close();

      const nextMasterKey = generateMasterKey();
      const during = await reopenAuthority(
        ctx.dbPath,
        new TestKeyProvider(keyMaterialOf(nextMasterKey, 'new-slot'), [retired]),
        ctx.now
      );
      const activeSlotId = (await during.access.box()).activeKeyId;
      try {
        // Rotation window: the retired slot is still readable…
        await expect(during.trust.outboundCredentialOf('device:rotating')).resolves.toMatchObject({
          kind: 'ok',
          deviceKey: 'outbound-key-1'
        });
        // …and the re-seal moves the row under the ACTIVE slot.
        await expect(during.trust.resealOutboundCredentials()).resolves.toEqual({
          resealed: 1,
          alreadyActive: 0
        });
        const row = (
          await during.db.query(
            "SELECT key_key_id FROM identity_outbound_target_credentials WHERE target_scope='device:rotating'"
          )
        ).rows[0];
        expect(String(row?.['key_key_id'])).toBe(activeSlotId);
        expect(String(row?.['key_key_id'])).not.toBe(retiredSlotId);
        await expect(during.trust.resealOutboundCredentials()).resolves.toEqual({
          resealed: 0,
          alreadyActive: 1
        });
      } finally {
        await during.close();
      }

      // With the retired slot GONE, only a genuine re-seal keeps the row
      // readable — proving the run above actually re-encrypted it.
      const after = await reopenAuthority(
        ctx.dbPath,
        new TestKeyProvider(keyMaterialOf(nextMasterKey, 'new-slot')),
        ctx.now
      );
      try {
        await expect(after.trust.outboundCredentialOf('device:rotating')).resolves.toMatchObject({
          kind: 'ok',
          deviceKey: 'outbound-key-1'
        });
        // The durable audit is read through the REOPENED owner: `ctx.db` was
        // deliberately closed at the start of the host-restart simulation, so
        // querying it here would be a stale-handle misuse, not evidence
        // (T′ C7 first signature: sqlite_owner_closed).
        const audits = (
          await after.db.query(
            "SELECT payload FROM identity_audit_log WHERE action='account.outbound_credential.reseal'"
          )
        ).rows;
        expect(audits).toHaveLength(1);
        expect(JSON.parse(String(audits[0]?.['payload']))).toMatchObject({
          fromKeyId: retiredSlotId,
          toKeyId: activeSlotId,
          generation: 1
        });
      } finally {
        await after.close();
      }
    } finally {
      await ctx.cleanup();
    }
  });

  it('refuses rotation of a tampered sealed row and requires a verified reenrollment', async () => {
    const ctx = await openAuthority();
    try {
      const expected = await ctx.trust.recordOutboundCredential(remoteConsume('device:tampered'));
      await ctx.db.query(
        "UPDATE identity_outbound_target_credentials SET device_key=? WHERE target_scope='device:tampered'",
        ['tampered-blob-not-a-ciphertext']
      );
      // Unauthenticated ciphertext is a typed refusal — never a plaintext or
      // empty-key fallback.
      await expect(ctx.trust.outboundCredentialOf('device:tampered')).rejects.toMatchObject({
        code: 'OUTBOUND_CREDENTIAL_UNREADABLE',
        statusCode: 409
      });
      // A rotation cannot prove which enrollment owns an unreadable old key.
      await expect(
        ctx.trust.rotateOutboundCredential({
          expected,
          targetScope: 'device:tampered',
          deviceKey: 'outbound-key-2',
          generation: 2
        })
      ).rejects.toMatchObject({ code: 'OUTBOUND_CREDENTIAL_UNREADABLE' });
      await ctx.trust.recordOutboundCredential({
        ...remoteConsume('device:tampered'),
        deviceKey: 'outbound-key-2',
        generation: 2
      });
      await expect(ctx.trust.outboundCredentialOf('device:tampered')).resolves.toMatchObject({
        kind: 'ok',
        deviceKey: 'outbound-key-2',
        generation: 2
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it('refuses every sealed read and write while the host keyring is locked', async () => {
    const ctx = await openAuthority();
    try {
      await ctx.trust.recordOutboundCredential(remoteConsume('device:locked'));
      ctx.provider.stateValue = 'locked';
      // Write refusal happens BEFORE any durable trace…
      await expect(
        ctx.trust.recordOutboundCredential(remoteConsume('device:locked-new'))
      ).rejects.toMatchObject({ code: 'OUTBOUND_SECRETS_UNAVAILABLE', statusCode: 409 });
      // …and reads of already-sealed rows refuse too.
      await expect(ctx.trust.outboundCredentialOf('device:locked')).rejects.toMatchObject({
        code: 'OUTBOUND_SECRETS_UNAVAILABLE'
      });
      await expect(ctx.trust.sealLegacyOutboundCredentials()).rejects.toMatchObject({
        code: 'OUTBOUND_SECRETS_UNAVAILABLE'
      });
      // Both migration entry points fail closed: zero rows to touch is not
      // evidence that the ring is usable (T′ C7 fix includes the reseal path).
      await expect(ctx.trust.resealOutboundCredentials()).rejects.toMatchObject({
        code: 'OUTBOUND_SECRETS_UNAVAILABLE'
      });
      const count = (
        await ctx.db.query(
          "SELECT COUNT(*) AS n FROM identity_outbound_target_credentials WHERE target_scope='device:locked-new'"
        )
      ).rows[0];
      expect(Number(count?.['n'])).toBe(0);

      // Unlock: the same rows become usable again — no re-pairing needed.
      ctx.provider.stateValue = 'available';
      await expect(ctx.trust.outboundCredentialOf('device:locked')).resolves.toMatchObject({
        kind: 'ok',
        deviceKey: 'outbound-key-1'
      });
      await expect(
        ctx.trust.recordOutboundCredential(remoteConsume('device:locked-new'))
      ).resolves.toMatchObject({ deviceKey: 'outbound-key-1' });
    } finally {
      await ctx.cleanup();
    }
  });

  it('refuses outbound writes and sealed reads with no host keyring at all', async () => {
    const ctx = await openAuthority({ sealer: false });
    try {
      await expect(
        ctx.trust.recordOutboundCredential(remoteConsume('device:no-sealer'))
      ).rejects.toMatchObject({ code: 'OUTBOUND_SECRETS_UNAVAILABLE', statusCode: 409 });
      await expect(ctx.trust.sealLegacyOutboundCredentials()).rejects.toMatchObject({
        code: 'OUTBOUND_SECRETS_UNAVAILABLE'
      });
      const at = ctx.now().toISOString();
      await ctx.db.query(
        `INSERT INTO identity_outbound_target_credentials
           (target_scope,device_key,generation,expires_at,base_url,target_tenant_id,learned_at,updated_at)
         VALUES (?,?,1,NULL,?,?,?,?)`,
        [
          'device:legacy-noseal',
          'unmigrated-plaintext',
          'https://legacy.example.test/',
          'tenant-legacy',
          at,
          at
        ]
      );
      // An unmigrated row is refused as unsealed without needing a keyring…
      await expect(ctx.trust.outboundCredentialOf('device:legacy-noseal')).rejects.toMatchObject({
        code: 'OUTBOUND_CREDENTIAL_UNSEALED'
      });
      // …and the credential-agnostic routing face still answers.
      await expect(ctx.trust.endpointFor('device:legacy-noseal')).resolves.toEqual({
        baseUrl: 'https://legacy.example.test/',
        tenantId: 'tenant-legacy'
      });
      const count = (
        await ctx.db.query(
          "SELECT COUNT(*) AS n FROM identity_outbound_target_credentials WHERE target_scope='device:no-sealer'"
        )
      ).rows[0];
      expect(Number(count?.['n'])).toBe(0);
    } finally {
      await ctx.cleanup();
    }
  });
});

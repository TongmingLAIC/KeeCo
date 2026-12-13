import { describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Context, type Fiber } from '@keeco/cordis';
import {
  createConnectionsPlugin,
  createConnectorPlugin,
  createInMemoryTestConnector
} from '@keeco/connections';
import { createCredentialsPlugin } from '@keeco/credentials';
import { CONNECTION_TRANSPORT_PROTOCOL_VERSION } from '@keeco/contracts';
import { SqliteDatabase } from '@keeco/storage';
import {
  openSqliteAccountIdentityStore,
  openSqliteDeviceTrustStore,
  type OutboundCredentialPort,
  type OutboundCredentialSealer
} from '@keeco/identity';
import { createDeviceConnectorPlugin } from '../packages/plugins/src/modules/connections/devices/index.js';
import { registerConnectionTransportRoutes } from '../apps/api/src/connection-transport.js';
import { registerOutboundEnrollmentRoutes } from '../apps/api/src/outbound-enrollment.js';
import { readSessionToken } from '../apps/api/src/session-auth.js';
import {
  SecretsAccess,
  SecretsBox,
  generateMasterKey,
  type HostMasterKeyProvider,
  type MasterKeyMaterial,
  type MasterKeyState
} from '@keeco/secrets';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

/**
 * A05 admission source for the user-inspection P1 on outbound credentials
 * (repair-priority-20261018.md, priority 1). It does NOT restate A02's
 * registry contract (tests/personal-local-outbound-credential-store.test.ts);
 * it asserts what that contract test cannot:
 *
 *   1. the credential is not retrievable as plaintext at rest (AGENTS.md):
 *      not in the row, not in free pages/WAL, not in a VACUUM INTO backup,
 *      and the host master key itself is not in the database either;
 *   2. a REAL second process (a host restart) can read, rotate and revoke it;
 *   3. a tampered secret cell fails closed and a newly verified enrollment
 *      restores access, and a
 *      ciphertext copied to another row fails its AAD;
 *   4. the keyring lock refuses reads and writes while endpoint facts (which
 *      never read the secret) keep working;
 *   5. the legacy plaintext migration is idempotent, audited, and leaves no
 *      plaintext in the file;
 *   6. the keyring rotation window keeps old ciphertext readable until the
 *      retired slot is dropped, and re-sealing moves the row forward;
 *   7. production code — not the test — calls the write side, and the
 *      production enrollment route refuses a cross-tenant target before it
 *      persists anything (8);
 *   8. the sync projection and exit-enumeration sources cannot carry
 *      credential material at all (static pre-gate for export honesty).
 *
 * A02 froze the sealed-store port on 2026-10-18 (option `outboundSealer`,
 * `OutboundCredentialSealer`, OUTBOUND_SECRETS_UNAVAILABLE /
 * OUTBOUND_CREDENTIAL_UNREADABLE / OUTBOUND_CREDENTIAL_UNSEALED, v8
 * `key_key_id`). The keyring fixture below is the same minimal
 * SecretsAccess projection the production composition uses, so these are
 * port-level assertions. A01 has since landed the consuming-side enrollment
 * (`apps/api/src/outbound-enrollment.ts`) AND the credential-proof rotation
 * leg (`connection-transport.ts`: a non-`acs_` Bearer is judged by
 * `rotateDeviceCredentialWithKey`), so the two-host loop below — pairing
 * entry, sealed record, restart, target rotation, durable rotation, local
 * revocation — is executable. Only the HTTP SOCKET is replaced by Fastify
 * `inject`; both ends run their production routes and real identity stores.
 * The real-socket, delegation-including loop is the isolated T-prime script's
 * job (A01's gate authorizes it), not this file's.
 *
 * Sources only; the isolated unified acceptance runs it (A01 gate required).
 * One temporary owner database per test, never the shared PostgreSQL schema.
 */

const repoRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/u, '');

const uniqueKey = (label: string) => `${label}-${randomBytes(16).toString('hex')}`;

const credentialInput = (scope: string, deviceKey: string, generation: number) => ({
  targetScope: scope,
  deviceKey,
  generation,
  expiresAt: null as string | null,
  baseUrl: 'https://peer.example.test',
  targetTenantId: 'tenant-at-target'
});

// ---------------------------------------------------------------- keyring ---

/**
 * Mirrors the production adapter A02 specified: four delegations to
 * SecretsAccess and nothing else — this package owns no key material.
 */
function sealerOf(access: SecretsAccess): OutboundCredentialSealer {
  return {
    activeKeyId: async () => (await access.box()).activeKeyId,
    seal: (plaintext, aad) => access.seal(plaintext, aad),
    unseal: (ciphertext, aad) => access.unseal(ciphertext, aad),
    sealedByActiveKey: (ciphertext, aad) => access.sealedByActiveKey(ciphertext, aad)
  };
}

/** Same slot-id derivation as SecretsBox: sha256 prefix, never key material. */
const keyIdOf = (encoded: string) =>
  createHash('sha256').update(Buffer.from(encoded, 'base64')).digest('hex').slice(0, 16);

interface KeyringFixture {
  readonly access: SecretsAccess;
  /** Rotate: the previous slot stays readable (retired, not dropped). */
  setCurrent(next: string): void;
  /** End the rotation window: old ciphertext must now be unreadable. */
  retireAll(): void;
  lock(): void;
  unlock(): void;
}

/**
 * Minimal OS-keyring stand-in with the exact HostMasterKeyProvider shape.
 * There is no dev-key or plaintext fallback anywhere in this path: a locked
 * provider throws SecretsError codes that the store maps to typed refusals.
 */
function keyringFixture(initial: string): KeyringFixture {
  let locked = false;
  let current = initial;
  let retired: string[] = [];
  const materialOf = (encoded: string): MasterKeyMaterial => ({
    keyId: keyIdOf(encoded),
    key: new Uint8Array(Buffer.from(encoded, 'base64'))
  });
  const provider: HostMasterKeyProvider = {
    id: 'a05-fixture-keyring',
    state: async (): Promise<MasterKeyState> => (locked ? 'locked' : 'available'),
    current: async () => materialOf(current),
    historical: async (keyId) => {
      const match = retired.find((encoded) => keyIdOf(encoded) === keyId);
      return match === undefined ? null : materialOf(match);
    },
    retiredKeyIds: async () => retired.map(keyIdOf)
  };
  return {
    access: new SecretsAccess(provider),
    setCurrent(next) {
      retired = [current, ...retired];
      current = next;
    },
    retireAll() {
      retired = [];
    },
    lock() {
      locked = true;
    },
    unlock() {
      locked = false;
    }
  };
}

// ------------------------------------------------------------ child process ---

type ChildCommand =
  | { action: 'read'; scope: string }
  | { action: 'record'; input: ReturnType<typeof credentialInput> }
  | { action: 'rotate'; input: ReturnType<typeof credentialInput> }
  | { action: 'forget'; scope: string };

interface ChildOutcome {
  ok: boolean;
  result?: unknown;
  error?: { name?: string; code?: string; message?: string };
}

/**
 * One real process = one real host lifetime. The child opens the SAME SQLite
 * file through the package entry points and receives its command on stdin, so
 * neither the test secret nor the master key enters argv, a URL or a fixture
 * file on disk. No in-process handle or cache can make a read pass; only
 * durable state can.
 */
function runProcess(dbPath: string, masterKey: string, command: ChildCommand): ChildOutcome {
  const script = `
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const config = JSON.parse(raw);
const { SqliteDatabase } = await import('@keeco/storage');
const { openSqliteAccountIdentityStore, openSqliteDeviceTrustStore } = await import('@keeco/identity');
const { SecretsAccess } = await import('@keeco/secrets');
const db = await SqliteDatabase.open(config.dbPath);
try {
  const now = () => new Date('2026-10-18T10:00:00.000Z');
  await openSqliteAccountIdentityStore(db, {
    now,
    sessionTtlMs: 60 * 60_000,
    rememberMeTtlMs: 24 * 60 * 60_000
  });
  const material = {
    keyId: 'a05-child-slot',
    key: new Uint8Array(Buffer.from(config.masterKey, 'base64'))
  };
  const access = new SecretsAccess({
    state: async () => 'available',
    current: async () => material,
    historical: async () => null
  });
  const outboundSealer = {
    activeKeyId: async () => (await access.box()).activeKeyId,
    seal: (plaintext, aad) => access.seal(plaintext, aad),
    unseal: (ciphertext, aad) => access.unseal(ciphertext, aad),
    sealedByActiveKey: (ciphertext, aad) => access.sealedByActiveKey(ciphertext, aad)
  };
  const trust = await openSqliteDeviceTrustStore(db, { now, outboundSealer });
  let result;
  if (config.command.action === 'read') {
    result = {
      lookup: await trust.outboundCredentialOf(config.command.scope),
      endpoint: await trust.endpointFor(config.command.scope)
    };
  } else if (config.command.action === 'forget') {
    await trust.forgetOutboundCredential(config.command.scope);
    result = {};
  } else if (config.command.action === 'record') {
    result = await trust.recordOutboundCredential(config.command.input);
  } else if (config.command.action === 'rotate') {
    const expected = await trust.outboundCredentialOf(config.command.input.targetScope);
    if (expected?.kind !== 'ok') throw new Error('Expected a live rotation snapshot');
    result = await trust.rotateOutboundCredential({ ...config.command.input, expected });
  } else {
    throw new Error('unknown child action');
  }
  process.stdout.write(JSON.stringify({ ok: true, result }));
} catch (error) {
  process.stdout.write(
    JSON.stringify({
      ok: false,
      error: {
        name: error && error.name,
        code: error && error.code,
        message: String((error && error.message) || error)
      }
    })
  );
  process.exitCode = 1;
} finally {
  await db.close();
}
`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repoRoot,
    input: JSON.stringify({ dbPath, masterKey, command }),
    encoding: 'utf8',
    timeout: 60_000
  });
  if (child.status !== 0 && child.stdout.trim() === '') {
    throw new Error(`child process failed: ${child.stderr.trim()}`);
  }
  const lines = child.stdout.trim().split('\n');
  return JSON.parse(lines[lines.length - 1] ?? '{}') as ChildOutcome;
}

// ---------------------------------------------------------------- helpers ---

async function openRoot() {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-outbound-admission-'));
  const dbPath = join(directory, 'keeco.sqlite3');
  return {
    directory,
    dbPath,
    cleanup: () => rm(directory, { recursive: true, force: true })
  };
}

const fixedNow = () => new Date('2026-10-18T10:00:00.000Z');

/** Bytes that may retain a retired value: the database and its sidecars. */
async function scanFiles(dbPath: string): Promise<Array<{ path: string; bytes: Buffer }>> {
  const files: Array<{ path: string; bytes: Buffer }> = [];
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const path = `${dbPath}${suffix}`;
    try {
      await stat(path);
    } catch {
      continue;
    }
    files.push({ path, bytes: await readFile(path) });
  }
  return files;
}

const appearsIn = (files: Array<{ path: string; bytes: Buffer }>, secret: string) =>
  files.filter((file) => file.bytes.includes(Buffer.from(secret, 'utf8'))).map((file) => file.path);

const masterKeyAppearsIn = (files: Array<{ path: string; bytes: Buffer }>, masterKey: string) => {
  const raw = Buffer.from(masterKey, 'base64');
  return files.filter((file) => file.bytes.includes(raw)).map((file) => file.path);
};

const quoteIdentifier = (name: string) => `"${name.replaceAll('"', '""')}"`;

describe('admission: personal local outbound credential secrecy and restart', () => {
  it('keeps the outbound secret out of retrievable plaintext, including backups', async () => {
    const root = await openRoot();
    try {
      const masterKey = generateMasterKey();
      const key = uniqueKey('outbound-key');
      const recorded = runProcess(root.dbPath, masterKey, {
        action: 'record',
        input: credentialInput('device:sealed', key, 1)
      });
      expect(recorded.ok, JSON.stringify(recorded.error)).toBe(true);

      // Durability first: a different process must still be able to USE it.
      const readBack = runProcess(root.dbPath, masterKey, {
        action: 'read',
        scope: 'device:sealed'
      });
      expect(readBack.ok, JSON.stringify(readBack.error)).toBe(true);
      expect(readBack.result).toMatchObject({
        lookup: { kind: 'ok', deviceKey: key },
        endpoint: { baseUrl: 'https://peer.example.test/', tenantId: 'tenant-at-target' }
      });

      // …but no raw byte of the store may carry the secret itself. Plaintext
      // here fails the AGENTS.md retrievable-secret baseline regardless of how
      // the read face is wired. The host master key is held by the keyring:
      // its material must not land in the database or a backup either.
      const db = await SqliteDatabase.open(root.dbPath);
      const backupPath = join(root.directory, 'backup.sqlite3');
      try {
        await db.query('PRAGMA wal_checkpoint(TRUNCATE)').catch(() => undefined);
        await db.query(`VACUUM INTO '${backupPath.replaceAll("'", "''")}'`);
      } finally {
        await db.close();
      }
      const files = await scanFiles(root.dbPath);
      const leaked = appearsIn(files, key);
      expect(leaked, `secret appears in plaintext in: ${leaked.join(', ')}`).toEqual([]);
      const leakedMasterKeys = masterKeyAppearsIn(files, masterKey);
      expect(
        leakedMasterKeys,
        `master key material appears in: ${leakedMasterKeys.join(', ')}`
      ).toEqual([]);
      const backup = await readFile(backupPath);
      expect(backup.includes(Buffer.from(key, 'utf8'))).toBe(false);
      expect(backup.includes(Buffer.from(masterKey, 'base64'))).toBe(false);
    } finally {
      await root.cleanup();
    }
  });

  it('survives a real process restart through record, rotate and forget', async () => {
    const root = await openRoot();
    try {
      const masterKey = generateMasterKey();
      const first = uniqueKey('outbound-key');
      const second = uniqueKey('rotated-key');

      expect(
        runProcess(root.dbPath, masterKey, {
          action: 'record',
          input: credentialInput('device:rr', first, 1)
        }).ok
      ).toBe(true);

      // Restart #1: rotate from a fresh process.
      const rotated = runProcess(root.dbPath, masterKey, {
        action: 'rotate',
        input: credentialInput('device:rr', second, 2)
      });
      expect(rotated.ok, JSON.stringify(rotated.error)).toBe(true);

      const afterRotate = runProcess(root.dbPath, masterKey, {
        action: 'read',
        scope: 'device:rr'
      });
      expect(afterRotate.result).toMatchObject({
        lookup: { kind: 'ok', deviceKey: second, generation: 2 },
        endpoint: { tenantId: 'tenant-at-target' }
      });

      // Restart #2: revoke; both read faces and a second idempotent forget
      // must survive on their own.
      expect(runProcess(root.dbPath, masterKey, { action: 'forget', scope: 'device:rr' }).ok).toBe(
        true
      );
      const afterForget = runProcess(root.dbPath, masterKey, {
        action: 'read',
        scope: 'device:rr'
      });
      expect(afterForget.result).toEqual({ lookup: null, endpoint: null });
      expect(runProcess(root.dbPath, masterKey, { action: 'forget', scope: 'device:rr' }).ok).toBe(
        true
      );

      // Retired values must not be resurrected by a later process, nor left
      // readable in the file.
      const later = runProcess(root.dbPath, masterKey, { action: 'read', scope: 'device:rr' });
      expect(later.result).toEqual({ lookup: null, endpoint: null });
      const files = await scanFiles(root.dbPath);
      expect(appearsIn(files, first)).toEqual([]);
      expect(appearsIn(files, second)).toEqual([]);
    } finally {
      await root.cleanup();
    }
  });

  it('fails closed on a tampered secret cell and recovers by verified reenrollment', async () => {
    const root = await openRoot();
    try {
      const masterKey = generateMasterKey();
      const live = uniqueKey('outbound-key');
      const next = uniqueKey('recovered-key');
      const db = await SqliteDatabase.open(root.dbPath);
      try {
        await openSqliteAccountIdentityStore(db, {
          now: fixedNow,
          sessionTtlMs: 60 * 60_000,
          rememberMeTtlMs: 24 * 60 * 60_000
        });
        const trust = await openSqliteDeviceTrustStore(db, {
          now: fixedNow,
          outboundSealer: sealerOf(keyringFixture(masterKey).access)
        });
        const first = await trust.recordOutboundCredential(
          credentialInput('device:tamper', live, 1)
        );
        const second = await trust.rotateOutboundCredential({
          ...credentialInput('device:tamper', uniqueKey('rotated-key'), 2),
          expected: first
        });

        // Find the cell(s) carrying the secret WITHOUT knowing the sealed
        // format: the columns that change when only the credential changes.
        const info = await db.query('PRAGMA table_info(identity_outbound_target_credentials)');
        const columns = info.rows.map((row) => String(row['name']));
        const rowOf = async () =>
          (
            await db.query(
              'SELECT * FROM identity_outbound_target_credentials WHERE target_scope=?',
              ['device:tamper']
            )
          ).rows[0];
        const before = await rowOf();
        await trust.rotateOutboundCredential({
          ...credentialInput('device:tamper', uniqueKey('rotated-key'), 3),
          expected: second
        });
        const after = await rowOf();
        const stable = new Set(['generation', 'expires_at', 'updated_at']);
        const carriers = columns.filter(
          (column) => !stable.has(column) && String(before?.[column]) !== String(after?.[column])
        );
        expect(carriers.length, 'no credential-bearing column changed on rotation').toBeGreaterThan(
          0
        );

        for (const column of carriers) {
          const value = after?.[column];
          const tampered =
            value instanceof Uint8Array
              ? Buffer.from([0x00, 0x01, 0x02, 0x03])
              : typeof value === 'number'
                ? -1
                : 'a05-tampered-secret';
          await db.query(
            `UPDATE identity_outbound_target_credentials SET ${quoteIdentifier(column)}=? WHERE target_scope=?`,
            [tampered, 'device:tamper']
          );
        }
      } finally {
        await db.close();
      }

      // A tampered blob must refuse loudly — never come back as a credential.
      const tamperedRead = runProcess(root.dbPath, masterKey, {
        action: 'read',
        scope: 'device:tamper'
      });
      expect(tamperedRead.ok).toBe(false);
      expect(['OUTBOUND_CREDENTIAL_UNREADABLE', 'OUTBOUND_SECRETS_UNAVAILABLE']).toContain(
        tamperedRead.error?.code
      );

      // Recovery requires a newly verified enrollment, not a blind rotation.
      const recovered = runProcess(root.dbPath, masterKey, {
        action: 'record',
        input: credentialInput('device:tamper', next, 4)
      });
      expect(recovered.ok, JSON.stringify(recovered.error)).toBe(true);
      const readBack = runProcess(root.dbPath, masterKey, {
        action: 'read',
        scope: 'device:tamper'
      });
      expect(readBack.result).toMatchObject({ lookup: { kind: 'ok', deviceKey: next } });
      expect(appearsIn(await scanFiles(root.dbPath), next)).toEqual([]);
    } finally {
      await root.cleanup();
    }
  });

  it('refuses a ciphertext copied to another target row (AAD binds the row)', async () => {
    const root = await openRoot();
    try {
      const masterKey = generateMasterKey();
      const db = await SqliteDatabase.open(root.dbPath);
      try {
        await openSqliteAccountIdentityStore(db, {
          now: fixedNow,
          sessionTtlMs: 60 * 60_000,
          rememberMeTtlMs: 24 * 60 * 60_000
        });
        const trust = await openSqliteDeviceTrustStore(db, {
          now: fixedNow,
          outboundSealer: sealerOf(keyringFixture(masterKey).access)
        });
        await trust.recordOutboundCredential(credentialInput('device:aad-a', uniqueKey('a'), 1));
        await trust.recordOutboundCredential(credentialInput('device:aad-b', uniqueKey('b'), 1));
        const rowA = (
          await db.query(
            'SELECT device_key,key_key_id FROM identity_outbound_target_credentials WHERE target_scope=?',
            ['device:aad-a']
          )
        ).rows[0];
        // A blob moved between rows must not authenticate: the AAD carries the
        // targetScope, so this is a typed refusal, not the wrong peer's key.
        await db.query(
          'UPDATE identity_outbound_target_credentials SET device_key=?,key_key_id=? WHERE target_scope=?',
          [String(rowA?.['device_key']), String(rowA?.['key_key_id']), 'device:aad-b']
        );
        await expect(trust.outboundCredentialOf('device:aad-b')).rejects.toMatchObject({
          code: 'OUTBOUND_CREDENTIAL_UNREADABLE'
        });
        // The source row is untouched.
        await expect(trust.outboundCredentialOf('device:aad-a')).resolves.toMatchObject({
          kind: 'ok',
          targetScope: 'device:aad-a'
        });
      } finally {
        await db.close();
      }
    } finally {
      await root.cleanup();
    }
  });

  it('refuses sealed reads and writes while the keyring is locked, and recovers on unlock', async () => {
    const root = await openRoot();
    try {
      const masterKey = generateMasterKey();
      const keyring = keyringFixture(masterKey);
      const db = await SqliteDatabase.open(root.dbPath);
      try {
        await openSqliteAccountIdentityStore(db, {
          now: fixedNow,
          sessionTtlMs: 60 * 60_000,
          rememberMeTtlMs: 24 * 60 * 60_000
        });
        const trust = await openSqliteDeviceTrustStore(db, {
          now: fixedNow,
          outboundSealer: sealerOf(keyring.access)
        });
        const key = uniqueKey('outbound-key');
        const expected = await trust.recordOutboundCredential(
          credentialInput('device:locked', key, 1)
        );

        keyring.lock();
        const lockedKey = uniqueKey('locked-key');
        await expect(
          trust.recordOutboundCredential(credentialInput('device:locked-new', lockedKey, 1))
        ).rejects.toMatchObject({ code: 'OUTBOUND_SECRETS_UNAVAILABLE' });
        await expect(
          trust.rotateOutboundCredential({
            ...credentialInput('device:locked', uniqueKey('rot'), 2),
            expected
          })
        ).rejects.toMatchObject({ code: 'OUTBOUND_SECRETS_UNAVAILABLE' });
        await expect(trust.outboundCredentialOf('device:locked')).rejects.toMatchObject({
          code: 'OUTBOUND_SECRETS_UNAVAILABLE'
        });
        // A locked keyring leaves no trace: the seal happens before any write.
        const rows = await db.query(
          'SELECT COUNT(*) AS n FROM identity_outbound_target_credentials WHERE target_scope=?',
          ['device:locked-new']
        );
        expect(Number(rows.rows[0]?.['n'])).toBe(0);
        // endpointFor never reads the secret; facts stay available so routing
        // can still resolve while the host is locked (A02 frozen semantics).
        await expect(trust.endpointFor('device:locked')).resolves.toEqual({
          baseUrl: 'https://peer.example.test/',
          tenantId: 'tenant-at-target'
        });

        // Same store, same keyring object: unlock needs no reopen and no
        // re-pairing, and the original secret is still there.
        keyring.unlock();
        await expect(trust.outboundCredentialOf('device:locked')).resolves.toMatchObject({
          kind: 'ok',
          deviceKey: key
        });
      } finally {
        await db.close();
      }
    } finally {
      await root.cleanup();
    }
  });

  it('seals legacy plaintext rows on migration, idempotently and audited', async () => {
    const root = await openRoot();
    try {
      const masterKey = generateMasterKey();
      const legacy = uniqueKey('legacy-plaintext');
      const db = await SqliteDatabase.open(root.dbPath);
      try {
        await openSqliteAccountIdentityStore(db, {
          now: fixedNow,
          sessionTtlMs: 60 * 60_000,
          rememberMeTtlMs: 24 * 60 * 60_000
        });
        const trust = await openSqliteDeviceTrustStore(db, {
          now: fixedNow,
          outboundSealer: sealerOf(keyringFixture(masterKey).access)
        });
        // A pre-v8 row: plaintext in device_key, key_key_id null.
        await db.query(
          `INSERT INTO identity_outbound_target_credentials
             (target_scope,device_key,generation,expires_at,base_url,target_tenant_id,learned_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?)`,
          [
            'device:legacy',
            legacy,
            1,
            null,
            'https://legacy.example.test',
            'tenant-legacy',
            '2026-10-17T09:00:00.000Z',
            '2026-10-17T09:00:00.000Z'
          ]
        );
        // Legacy plaintext is never handed out as if it were sealed.
        await expect(trust.outboundCredentialOf('device:legacy')).rejects.toMatchObject({
          code: 'OUTBOUND_CREDENTIAL_UNSEALED'
        });
        await expect(trust.sealLegacyOutboundCredentials()).resolves.toEqual({
          sealed: 1,
          alreadySealed: 0
        });
        await expect(trust.outboundCredentialOf('device:legacy')).resolves.toMatchObject({
          kind: 'ok',
          deviceKey: legacy,
          generation: 1
        });
        // Idempotent: a rerun counts, never rewrites.
        await expect(trust.sealLegacyOutboundCredentials()).resolves.toEqual({
          sealed: 0,
          alreadySealed: 1
        });
        const audit = await db.query(
          "SELECT COUNT(*) AS n FROM identity_audit_log WHERE action='account.outbound_credential.seal'"
        );
        expect(Number(audit.rows[0]?.['n'])).toBe(1);
        // Provenance is recorded; nothing else about the row moved.
        const row = (
          await db.query(
            'SELECT generation,base_url,target_tenant_id,key_key_id FROM identity_outbound_target_credentials WHERE target_scope=?',
            ['device:legacy']
          )
        ).rows[0];
        expect(row).toMatchObject({
          generation: 1,
          base_url: 'https://legacy.example.test',
          target_tenant_id: 'tenant-legacy'
        });
        expect(String(row?.['key_key_id']).length).toBeGreaterThan(0);

        // Only after the migration's logical replacement is folded into the
        // file (checkpoint + rebuild) may the old plaintext bytes be gone;
        // SQLite keeps the replaced page until then (A02 frozen semantics).
        await db.query('PRAGMA wal_checkpoint(TRUNCATE)').catch(() => undefined);
        await db.query('VACUUM');
      } finally {
        await db.close();
      }
      const leaked = appearsIn(await scanFiles(root.dbPath), legacy);
      expect(leaked, `legacy plaintext remains in: ${leaked.join(', ')}`).toEqual([]);
    } finally {
      await root.cleanup();
    }
  });

  it('keeps a rotated-out key readable, reseals under the active key, then retires it', async () => {
    const root = await openRoot();
    try {
      const first = generateMasterKey();
      const second = generateMasterKey();
      const keyring = keyringFixture(first);
      const secret = uniqueKey('outbound-key');
      const db = await SqliteDatabase.open(root.dbPath);
      try {
        await openSqliteAccountIdentityStore(db, {
          now: fixedNow,
          sessionTtlMs: 60 * 60_000,
          rememberMeTtlMs: 24 * 60 * 60_000
        });
        const trust = await openSqliteDeviceTrustStore(db, {
          now: fixedNow,
          outboundSealer: sealerOf(keyring.access)
        });
        await trust.recordOutboundCredential(credentialInput('device:rekey', secret, 1));

        // Rotation window: the old slot is retired but still readable.
        keyring.setCurrent(second);
        await expect(trust.outboundCredentialOf('device:rekey')).resolves.toMatchObject({
          kind: 'ok',
          deviceKey: secret
        });
        await expect(trust.resealOutboundCredentials()).resolves.toEqual({
          resealed: 1,
          alreadyActive: 0
        });
        const audit = await db.query(
          "SELECT COUNT(*) AS n FROM identity_audit_log WHERE action='account.outbound_credential.reseal'"
        );
        expect(Number(audit.rows[0]?.['n'])).toBe(1);
        // Dropping the retired slot must not lose the enrollment: the row now
        // authenticates under the ACTIVE key only.
        keyring.retireAll();
        await expect(trust.outboundCredentialOf('device:rekey')).resolves.toMatchObject({
          kind: 'ok',
          deviceKey: secret
        });
        await expect(trust.resealOutboundCredentials()).resolves.toEqual({
          resealed: 0,
          alreadyActive: 1
        });
      } finally {
        await db.close();
      }
      const files = await scanFiles(root.dbPath);
      expect(appearsIn(files, secret)).toEqual([]);
      expect(masterKeyAppearsIn(files, first)).toEqual([]);
      expect(masterKeyAppearsIn(files, second)).toEqual([]);
    } finally {
      await root.cleanup();
    }
  });

  it('admission pre-gate (not final acceptance): production code calls the registry writes', async () => {
    // P1-2 admission: a successful production pairing must register the
    // outbound credential. Definitions and test-only seeding do not count.
    // A pass here is necessary but NOT sufficient: the executable end-to-end
    // loop is the blocked two-host assertion below plus the T-prime script.
    const files: string[] = [];
    const walk = async (directory: string) => {
      const entries = await readdir(directory, { withFileTypes: true }).catch(() => null);
      if (entries === null) return;
      for (const entry of entries) {
        if (entry.name === 'dist' || entry.name === 'node_modules') continue;
        const path = join(directory, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (entry.name.endsWith('.ts')) files.push(path);
      }
    };
    await walk(join(repoRoot, 'apps'));
    await walk(join(repoRoot, 'packages'));
    const sources = await Promise.all(
      files.map(async (path) => ({ path, text: await readFile(path, 'utf8') }))
    );
    const callSites = (method: string) =>
      sources.filter((source) => new RegExp(`\\.${method}\\s*\\(`, 'u').test(source.text));
    const relative = (path: string) => path.slice(repoRoot.length + 1);

    for (const method of [
      'recordOutboundCredential',
      'rotateOutboundCredential',
      'forgetOutboundCredential'
    ]) {
      expect(
        callSites(method).map((site) => relative(site.path)),
        `${method} has no production call site (tests/ are excluded by construction)`
      ).not.toEqual([]);
    }
    // The write side must be reached from the API composition, not only from
    // another package.
    expect(
      callSites('recordOutboundCredential').some((site) =>
        site.path.startsWith(join(repoRoot, 'apps') + '/')
      ),
      'recordOutboundCredential is not called from apps/'
    ).toBe(true);
    // The read faces are already wired at the composition root; a rename or a
    // dropped reference here would silently disconnect the pair.
    const appsText = sources
      .filter((source) => source.path.startsWith(join(repoRoot, 'apps') + '/'))
      .map((source) => source.text)
      .join('\n');
    for (const face of ['outboundCredentialOf', 'endpointFor']) {
      expect(
        new RegExp(`\\b${face}\\b`, 'u').test(appsText),
        `${face} lost its production consumer`
      ).toBe(true);
    }
  });

  it('sync projections and exit enumerations carry no credential material (static pre-gate)', async () => {
    // A03's static audit (2026-10-18) found the sync model projection takes
    // ids/facts only and the exit enumeration selects ids only. That is a
    // property of these two sources, so pin it here rather than trusting it
    // to survive: the day either names the outbound secret or a provider
    // credentialRef, a page or an exit payload could start carrying it.
    const syncRoot = join(repoRoot, 'packages/plugins/src/modules/sessions/service/src/sync');
    const projections = await Promise.all(
      ['model-domain.ts', 'exit-resources.ts'].map(
        async (name) => [name, await readFile(join(syncRoot, name), 'utf8')] as const
      )
    );
    for (const [name, text] of projections) {
      const lowered = text.toLowerCase();
      for (const forbidden of ['credential_ref', 'credentialref', 'api_key', 'apikey', 'secret']) {
        expect(lowered, `${name} names ${forbidden}`).not.toContain(forbidden);
      }
    }
    const modelDomain = projections[0]![1];
    const catalog = /const CATALOG = `([^`]*)`;/u.exec(modelDomain)?.[1];
    expect(catalog, 'model-domain CATALOG projection moved or widened').toBeTruthy();
    expect(catalog).not.toMatch(/credential|secret|token|api_?key/iu);
    expect(catalog, 'model-domain CATALOG selects whole catalog rows').not.toMatch(/\*/u);
  });

  it('refuses a cross-tenant target after its answer and before any durable write', async () => {
    // Executable over A01's REAL production route
    // (POST /api/v1/connectors/devices/enrollments), with the wire faked: the
    // policy under test is the route's, not a store's. The tenant check sits
    // where A01 put it — after the target consumed the invitation (that burn
    // is unavoidable) and BEFORE recordOutboundCredential. A cross-tenant
    // answer must never become a durable row, and the response must say the
    // invitation was spent remotely rather than implying a clean failure.
    const apps: FastifyInstance[] = [];
    type RecordInput = Parameters<OutboundCredentialPort['recordOutboundCredential']>[0];
    const records: RecordInput[] = [];
    const credentials: Pick<
      OutboundCredentialPort,
      | 'recordOutboundCredential'
      | 'rotateOutboundCredential'
      | 'forgetOutboundCredential'
      | 'outboundCredentialOf'
    > = {
      recordOutboundCredential: async (input) => {
        records.push(input);
        return { ...input, expiresAt: input.expiresAt ?? null, learnedAt: 1, updatedAt: 1 };
      },
      rotateOutboundCredential: async () => {
        throw new Error('enrollment must not reach rotate');
      },
      forgetOutboundCredential: async () => {
        throw new Error('enrollment must not reach forget');
      },
      outboundCredentialOf: async () => null
    };

    const makeTarget = (status: number, body: unknown) => {
      const wires: Array<{ url: string; init: RequestInit }> = [];
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        wires.push({ url: String(input), init: init ?? {} });
        return new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' }
        });
      }) as unknown as typeof fetch;
      return { fetchImpl, wires };
    };

    const mount = (fetchImpl: typeof fetch) => {
      const app = Fastify({ logger: false });
      registerOutboundEnrollmentRoutes(app, {
        credentials,
        localOrigin: 'http://127.0.0.1:4310',
        fetchImpl,
        timeoutMs: 2_000
      });
      apps.push(app);
      return app;
    };

    const enrolled = (payload: Record<string, unknown>) => ({
      method: 'POST' as const,
      url: '/api/v1/connectors/devices/enrollments',
      payload
    });
    const enrolledBody = (overrides: Record<string, unknown> = {}) => ({
      targetScope: 'cloud:tenant-a',
      targetBaseUrl: 'https://peer.example.test',
      code: 'pair-1',
      ...overrides
    });
    // Exactly what the target's pairing/consume answers.
    const pairedInto = (tenantId: string) => ({
      accountId: 'account-at-target',
      tenantId,
      deviceId: 'device-at-target',
      expiresAt: '2026-11-01T00:00:00.000Z',
      generation: 1
    });

    try {
      // 1. The target is a different tenant than the scope names: refuse with
      //    the target's own consumption already burned, and persist NOTHING.
      const mismatch = makeTarget(200, pairedInto('tenant-b'));
      const mismatchAnswer = await mount(mismatch.fetchImpl).inject(enrolled(enrolledBody()));
      expect(mismatchAnswer.statusCode).toBe(409);
      expect(mismatchAnswer.json()).toMatchObject({
        error: {
          code: 'outbound_enrollment_tenant_mismatch',
          remoteConsumed: true,
          enrolled: false
        }
      });
      expect(records).toEqual([]);
      expect(mismatch.wires).toHaveLength(1);

      // 2. Matching tenant: the row records the TARGET's facts, the generated
      //    key, and the normalized base URL; the caller supplies none of them.
      const happy = makeTarget(200, pairedInto('tenant-a'));
      const happyAnswer = await mount(happy.fetchImpl).inject(enrolled(enrolledBody()));
      expect(happyAnswer.statusCode).toBe(200);
      expect(happyAnswer.json()).toEqual({
        state: 'enrolled',
        targetScope: 'cloud:tenant-a',
        tenantId: 'tenant-a',
        deviceId: 'device-at-target',
        generation: 1,
        expiresAt: '2026-11-01T00:00:00.000Z',
        baseUrl: 'https://peer.example.test/'
      });
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        targetScope: 'cloud:tenant-a',
        generation: 1,
        expiresAt: '2026-11-01T00:00:00.000Z',
        baseUrl: 'https://peer.example.test/',
        targetTenantId: 'tenant-a'
      });
      expect(records[0]?.deviceKey.length).toBeGreaterThan(20);
      expect(happy.wires).toHaveLength(1);
      const wire = happy.wires[0]!;
      expect(wire.url).toBe('https://peer.example.test/api/v1/connectors/devices/pairing/consume');
      // Enrollment is pre-credential: no Bearer rides the pairing call.
      expect(new Headers(wire.init.headers).get('authorization')).toBeNull();
      const sent = JSON.parse(String(wire.init.body)) as Record<string, unknown>;
      expect(sent).toMatchObject({
        protocolVersion: CONNECTION_TRANSPORT_PROTOCOL_VERSION,
        code: 'pair-1',
        deviceKey: records[0]?.deviceKey,
        endpointHint: 'http://127.0.0.1:4310'
      });

      // 3. A device: scope names a device this host already knows from its
      //    inbound registry; pairing cannot derive it. Refuse before any wire.
      const scope = makeTarget(200, pairedInto('tenant-a'));
      const scopeAnswer = await mount(scope.fetchImpl).inject(
        enrolled(enrolledBody({ targetScope: 'device:abc' }))
      );
      expect(scopeAnswer.statusCode).toBe(400);
      expect(scopeAnswer.json().error.code).toBe('outbound_enrollment_scope_unsupported');
      expect(scope.wires).toEqual([]);
      expect(records).toHaveLength(1);

      // 4. A target answer this host cannot verify is refused as a protocol
      //    failure, never partially recorded.
      const drifted = makeTarget(200, { ...pairedInto('tenant-a'), unexpected: true });
      const driftedAnswer = await mount(drifted.fetchImpl).inject(enrolled(enrolledBody()));
      expect(driftedAnswer.statusCode).toBe(502);
      expect(driftedAnswer.json().error.code).toBe('outbound_pairing_protocol_invalid');
      expect(records).toHaveLength(1);

      // 5. The target's own refusal code rides through (the real reason, not a
      //    flattened 500) and nothing is recorded.
      const refused = makeTarget(410, { error: { code: 'PAIRING_EXPIRED', message: 'gone' } });
      const refusedAnswer = await mount(refused.fetchImpl).inject(enrolled(enrolledBody()));
      expect(refusedAnswer.statusCode).toBe(410);
      expect(refusedAnswer.json().error.code).toBe('PAIRING_EXPIRED');
      expect(records).toHaveLength(1);
    } finally {
      await Promise.all(apps.map((app) => app.close()));
    }
  });

  it('runs the two-host loop: pairing entry → sealed record → restart → target rotation → durable rotation → revocation', async () => {
    // FINAL-facing acceptance for 03b/E-OCRED/E-OCRED-STORE, over production
    // code on both ends: the TARGET runs A01's real connection routes
    // (pairing invitations/consume, credential rotate/status) over A02's real
    // DeviceTrustStore; the SOURCE runs A01's real enrollment routes
    // (enroll/rotate/revoke) over its own real sealed store. The two hosts
    // are separate SQLite files, and each "restart" is a fresh database
    // handle + store, so only durable state can make the loop pass.
    //
    // Transport honesty: `fetchImpl` forwards to the target's Fastify
    // `inject` instead of a socket. The request/response bytes, routes,
    // schemas, status codes and identity decisions are the production ones;
    // the real-socket run (plus the delegation leg and 401/403 wire detail)
    // is the T-prime script's assertion, run under A01's written gate.
    const targetRoot = await openRoot();
    const sourceRoot = await openRoot();
    const context = new Context();
    const fibers: Fiber[] = [];
    const apps: FastifyInstance[] = [];
    const databases: Array<{ close(): Promise<void> }> = [];
    try {
      // ---- target host -------------------------------------------------
      const targetDb = await SqliteDatabase.open(targetRoot.dbPath);
      databases.push(targetDb);
      const targetAccounts = await openSqliteAccountIdentityStore(targetDb, {
        sessionTtlMs: 60 * 60_000,
        rememberMeTtlMs: 24 * 60 * 60_000,
        now: fixedNow
      });
      const targetTrust = await openSqliteDeviceTrustStore(targetDb, { now: fixedNow });
      const bootstrap = await targetAccounts.localDefault({
        ip: '127.0.0.1',
        userAgent: 'a05-admission-target'
      });
      const targetTenantId = bootstrap.tenantId;
      const accountId = bootstrap.login.principal.authentication.accountId;
      const cookieAuth = { cookie: `keeco_session=${bootstrap.login.token}` };

      const credentialsStore = await openSqliteCredentialStore(
        targetDb,
        new SecretsBox({ masterKey: generateMasterKey() })
      );
      const mount = async (plugin: Parameters<Context['plugin']>[0]) => {
        const fiber = context.plugin(plugin);
        fibers.push(fiber);
        await fiber;
      };
      await mount(createCredentialsPlugin(credentialsStore));
      await mount(createConnectionsPlugin({ resolveAccountId: async () => accountId }));
      await mount(
        createDeviceConnectorPlugin(
          targetTrust,
          async (proof) => (await targetAccounts.resolve(proof))?.authentication.accountId ?? null
        )
      );
      await mount(createConnectorPlugin(createInMemoryTestConnector().adapter));
      const connections = context.connections.service;

      const targetApp = Fastify({ logger: false });
      apps.push(targetApp);
      const readToken = (request: import('fastify').FastifyRequest) => {
        const header = request.headers.authorization;
        if (typeof header === 'string' && header.startsWith('Bearer '))
          return header.slice('Bearer '.length);
        return readSessionToken(request.headers.cookie, 'keeco_session');
      };
      registerConnectionTransportRoutes(targetApp, { connections, readToken });
      await targetApp.ready();

      const issued = await targetApp.inject({
        method: 'POST',
        url: '/api/v1/connectors/devices/pairing/invitations',
        headers: cookieAuth,
        payload: { purpose: 'device-connect' }
      });
      expect(issued.statusCode).toBe(200);
      const invitation = issued.json() as { code: string; invitationId: string };
      expect(invitation.code.length).toBeGreaterThan(10);

      // In-process wire: production bytes both ways, no socket.
      const targetFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, key) => {
          headers[key] = value;
        });
        const injected = await targetApp.inject({
          method: (init?.method ?? 'GET') as 'POST',
          url: `${url.pathname}${url.search}`,
          headers,
          ...(init?.body === undefined ? {} : { payload: String(init.body) })
        });
        return new Response(injected.body, {
          status: injected.statusCode,
          headers: {
            'content-type': String(injected.headers['content-type'] ?? 'application/json')
          }
        });
      }) as typeof fetch;

      // ---- source host: one owner database, reopened per restart ------
      const masterKey = generateMasterKey();
      const keyring = keyringFixture(masterKey);
      const sealer = sealerOf(keyring.access);
      const openSource = async () => {
        const db = await SqliteDatabase.open(sourceRoot.dbPath);
        databases.push(db);
        // Schema owner first (the child-process fixture does the same).
        await openSqliteAccountIdentityStore(db, {
          sessionTtlMs: 60 * 60_000,
          rememberMeTtlMs: 24 * 60 * 60_000,
          now: fixedNow
        });
        const trust = await openSqliteDeviceTrustStore(db, {
          now: fixedNow,
          outboundSealer: sealer
        });
        const app = Fastify({ logger: false });
        apps.push(app);
        registerOutboundEnrollmentRoutes(app, {
          credentials: trust,
          localOrigin: 'http://127.0.0.1:4310',
          fetchImpl: targetFetch,
          timeoutMs: 2_000
        });
        await app.ready();
        return {
          trust,
          app,
          close: async () => {
            await app.close().catch(() => undefined);
            await db.close().catch(() => undefined);
          }
        };
      };

      const targetScope = `cloud:${targetTenantId}`;

      // 1. Pairing entry: the source generates the key, the target binds it,
      //    and the SOURCE records the target's facts (never its own guess).
      const source1 = await openSource();
      const enrolled = await source1.app.inject({
        method: 'POST',
        url: '/api/v1/connectors/devices/enrollments',
        payload: {
          targetScope,
          targetBaseUrl: 'https://peer.example.test',
          code: invitation.code
        }
      });
      expect(enrolled.statusCode, enrolled.body).toBe(200);
      expect(enrolled.json()).toMatchObject({
        state: 'enrolled',
        targetScope,
        tenantId: targetTenantId,
        generation: 1
      });
      const firstLookup = await source1.trust.outboundCredentialOf(targetScope);
      if (firstLookup?.kind !== 'ok') throw new Error('the enrollment row is not readable');
      const firstKey = firstLookup.deviceKey;
      expect(firstLookup).toMatchObject({
        generation: 1,
        targetTenantId: targetTenantId,
        baseUrl: 'https://peer.example.test/'
      });

      // 2. Restart #1: the sealed row is readable from a fresh process-equivalent
      //    (new database handle, new store) with NO in-memory carry-over.
      await source1.close();
      const source2 = await openSource();
      await expect(source2.trust.outboundCredentialOf(targetScope)).resolves.toMatchObject({
        kind: 'ok',
        deviceKey: firstKey,
        generation: 1
      });

      // 3. Rotation: the source's production route presents the stored device
      //    key as its Bearer proof. This is exactly the leg A01 unblocked —
      //    a 401 here means the credential twin stopped accepting the key the
      //    pairing flow issued.
      const rotated = await source2.app.inject({
        method: 'POST',
        url: '/api/v1/connectors/devices/enrollments/rotate',
        payload: { targetScope }
      });
      expect(rotated.statusCode, rotated.body).toBe(200);
      expect(rotated.json()).toMatchObject({ state: 'rotated', targetScope, generation: 2 });
      const secondLookup = await source2.trust.outboundCredentialOf(targetScope);
      if (secondLookup?.kind !== 'ok') throw new Error('the rotated row is not readable');
      const secondKey = secondLookup.deviceKey;
      expect(secondKey).not.toBe(firstKey);
      expect(secondLookup).toMatchObject({ generation: 2 });

      // 4. The target retired the previous generation: replaying it is a typed
      //    401, and the new key is eligible for the next generation.
      const replay = await targetApp.inject({
        method: 'POST',
        url: '/api/v1/connectors/devices/credentials/rotate',
        headers: { authorization: `Bearer ${firstKey}` },
        payload: { nextDeviceKey: uniqueKey('kdk-replay') }
      });
      expect(replay.statusCode).toBe(401);
      expect(replay.json().error.code).toBe('DEVICE_AUTH_REQUIRED');
      const eligible = await targetApp.inject({
        method: 'POST',
        url: '/api/v1/connectors/devices/credentials/status',
        payload: { deviceKey: secondKey }
      });
      expect(eligible.statusCode).toBe(200);
      expect(eligible.json()).toMatchObject({ state: 'eligible', generation: 2 });

      // 5. Restart #2: the rotation itself is durable on the source side.
      await source2.close();
      const source3 = await openSource();
      await expect(source3.trust.outboundCredentialOf(targetScope)).resolves.toMatchObject({
        kind: 'ok',
        deviceKey: secondKey,
        generation: 2
      });

      // 6. Local revocation is local and idempotent by the port's contract:
      //    the sealed row is gone, the target keeps its own record. What must
      //    never be true is a live local credential after the operator said
      //    revoke — that is the fact delegation dispatch reads.
      const revoked = await source3.app.inject({
        method: 'POST',
        url: '/api/v1/connectors/devices/enrollments/revoke',
        payload: { targetScope }
      });
      expect(revoked.statusCode, revoked.body).toBe(200);
      expect(revoked.json()).toEqual({ state: 'revoked', targetScope });
      await expect(source3.trust.outboundCredentialOf(targetScope)).resolves.toBeNull();

      // 7. Neither device key, nor the master key, is retrievable from the
      //    source database files at rest (the sealed store's whole promise).
      const files = await scanFiles(sourceRoot.dbPath);
      expect(appearsIn(files, firstKey)).toEqual([]);
      expect(appearsIn(files, secondKey)).toEqual([]);
      expect(masterKeyAppearsIn(files, masterKey)).toEqual([]);
    } finally {
      for (const app of apps) await app.close().catch(() => undefined);
      for (const fiber of fibers.reverse()) await fiber.dispose();
      for (const database of databases) await database.close().catch(() => undefined);
      await targetRoot.cleanup();
      await sourceRoot.cleanup();
    }
  });
});

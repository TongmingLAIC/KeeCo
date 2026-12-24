import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { applyIdentitySqliteMigrations, openSqliteAuthorityCeilingSource } from '@keeco/identity';

/**
 * Trusted source for A03's SessionAcceptInput.authorityCeiling (EC-05 seam).
 * Identity derives the authority facts from the authenticated subject —
 * account, bound login device, or service account — with typed fail-closed
 * refusals, the offline hard deadline carried as a fact (enforced only in
 * strict mode), and the service account's allowed_workspaces as the one place workspace
 * authority is actually validated. Sources only, never executed during
 * development; one temporary owner database per test.
 */

async function world(options: { enforceOfflineDeadline?: boolean; clock?: Date } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-authority-ceiling-'));
  const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
  await applyIdentitySqliteMigrations(db);
  let clock = options.clock ?? new Date('2026-10-17T12:00:00.000Z');
  const source = await openSqliteAuthorityCeilingSource(db, {
    now: () => clock,
    ...(options.enforceOfflineDeadline === undefined
      ? {}
      : { enforceOfflineDeadline: options.enforceOfflineDeadline })
  });
  const tenantId = newEntityId();
  const userId = newEntityId();
  const accountId = newEntityId();
  const deviceId = newEntityId();
  await db.transaction([
    {
      sql: "INSERT INTO identity_tenants(id,name,kind,status,created_at) VALUES (?,'ceil-org','organization','active',?)",
      params: [tenantId, '2026-10-17T10:00:00.000Z']
    },
    {
      sql: "INSERT INTO identity_users(id,tenant_id,email,display_name,created_at,updated_at) VALUES (?,?, 'ceil@keeco.test','Ceil Owner',?,?)",
      params: [userId, tenantId, '2026-10-17T10:00:00.000Z', '2026-10-17T10:00:00.000Z']
    },
    {
      sql: "INSERT INTO identity_accounts(id,owner_user_id,status,created_at) VALUES (?,?,'active',?)",
      params: [accountId, userId, '2026-10-17T10:00:00.000Z']
    },
    {
      sql: 'INSERT INTO identity_login_devices(id,account_id,first_login_at,last_login_at,last_seen_at) VALUES (?,?,?,?,?)',
      params: [
        deviceId,
        accountId,
        '2026-10-17T10:00:00.000Z',
        '2026-10-17T11:00:00.000Z',
        '2026-10-17T11:00:00.000Z'
      ]
    }
  ]);
  const auditCount = async (action: string) =>
    Number(
      (await db.query('SELECT COUNT(*) AS n FROM identity_audit_log WHERE action=?', [action]))
        .rows[0]?.['n'] ?? 0
    );
  const seedServiceAccount = (
    overrides: {
      workspaceScope?: string;
      status?: string;
      deleted?: number;
    } = {}
  ) => {
    const id = newEntityId();
    return db
      .transaction([
        {
          sql: "INSERT INTO identity_service_accounts(id,tenant_id,owner_user_id,name,allowed_workspaces,status,deleted,created_at,updated_at) VALUES (?,?,?,'ceil-workload',?,?,?,?,?)",
          params: [
            id,
            tenantId,
            userId,
            overrides.workspaceScope ?? '[]',
            overrides.status ?? 'active',
            overrides.deleted ?? 0,
            '2026-10-17T10:00:00.000Z',
            '2026-10-17T10:00:00.000Z'
          ]
        }
      ])
      .then(() => id);
  };
  const seedCacheRow = (
    expiresAt: string,
    scopeKey = 'ceil:scope',
    allowed: 0 | 1 = 1,
    reason = allowed === 1 ? 'granted' : 'denied'
  ) =>
    db.transaction([
      {
        sql: 'INSERT INTO identity_device_authorization_cache(id,device_id,scope_key,allowed,reason,issued_at,expires_at) VALUES (?,?,?,?,?,?,?)',
        params: [
          newEntityId(),
          deviceId,
          scopeKey,
          allowed,
          reason,
          '2026-10-17T10:00:00.000Z',
          expiresAt
        ]
      }
    ]);
  const cleanup = async () => {
    try {
      await db.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  return {
    db,
    source,
    clock: () => clock,
    setClock: (next: Date) => {
      clock = next;
    },
    ids: { tenantId, userId, accountId, deviceId },
    auditCount,
    seedServiceAccount,
    seedCacheRow,
    cleanup
  };
}

describe('data: personal local authority ceiling trusted source', () => {
  it('resolves an account subject to its owner tenant with no audit row (read-mostly)', async () => {
    const ctx = await world();
    try {
      const outcome = await ctx.source.ceiling({
        subject: { kind: 'account', accountId: ctx.ids.accountId }
      });
      expect(outcome).toMatchObject({
        ok: true,
        facts: {
          tenantId: ctx.ids.tenantId,
          workspaceId: null,
          onBehalfOf: null,
          authorityExpiresAt: null,
          subject: { kind: 'user', userId: ctx.ids.userId, accountId: ctx.ids.accountId }
        }
      });
      expect(await ctx.auditCount('authority.ceiling.resolved')).toBe(0);
      expect(await ctx.auditCount('authority.ceiling.refused')).toBe(0);
    } finally {
      await ctx.cleanup();
    }
  });

  it('refuses unknown and inactive account subjects with typed codes and audit rows', async () => {
    const ctx = await world();
    try {
      const unknown = await ctx.source.ceiling({
        subject: { kind: 'account', accountId: newEntityId() }
      });
      expect(unknown).toMatchObject({ ok: false, code: 'authority_subject_unknown' });
      await ctx.db.transaction([
        {
          sql: "UPDATE identity_accounts SET status='disabled' WHERE id=?",
          params: [ctx.ids.accountId]
        }
      ]);
      const inactive = await ctx.source.ceiling({
        subject: { kind: 'account', accountId: ctx.ids.accountId }
      });
      expect(inactive).toMatchObject({ ok: false, code: 'authority_subject_inactive' });
      expect(await ctx.auditCount('authority.ceiling.refused')).toBe(2);
    } finally {
      await ctx.cleanup();
    }
  });

  it('refuses an account whose owner user or tenant is not active (fail-closed tenant facts)', async () => {
    const ctx = await world();
    try {
      await ctx.db.transaction([
        { sql: "UPDATE identity_users SET status='disabled' WHERE id=?", params: [ctx.ids.userId] }
      ]);
      const outcome = await ctx.source.ceiling({
        subject: { kind: 'account', accountId: ctx.ids.accountId }
      });
      expect(outcome).toMatchObject({ ok: false, code: 'authority_tenant_inactive' });
    } finally {
      await ctx.cleanup();
    }
  });

  it('resolves a device subject through its bound account and carries the offline deadline', async () => {
    const ctx = await world();
    try {
      await ctx.seedCacheRow('2026-10-17T18:00:00.000Z');
      const outcome = await ctx.source.ceiling({
        subject: { kind: 'device', deviceId: ctx.ids.deviceId }
      });
      expect(outcome).toMatchObject({
        ok: true,
        facts: {
          tenantId: ctx.ids.tenantId,
          authorityExpiresAt: '2026-10-17T18:00:00.000Z',
          subject: { kind: 'device', deviceId: ctx.ids.deviceId, accountId: ctx.ids.accountId }
        }
      });
      expect(await ctx.auditCount('authority.ceiling.resolved')).toBe(1);
    } finally {
      await ctx.cleanup();
    }
  });

  it('enforces the offline hard deadline only in strict mode (authority_cache_expired)', async () => {
    const factsMode = await world();
    try {
      await factsMode.seedCacheRow('2026-10-17T11:00:00.000Z'); // already past
      const carried = await factsMode.source.ceiling({
        subject: { kind: 'device', deviceId: factsMode.ids.deviceId }
      });
      expect(carried).toMatchObject({
        ok: true,
        facts: { authorityExpiresAt: '2026-10-17T11:00:00.000Z' }
      });
    } finally {
      await factsMode.cleanup();
    }
    const strict = await world({ enforceOfflineDeadline: true });
    try {
      await strict.seedCacheRow('2026-10-17T11:00:00.000Z');
      const refused = await strict.source.ceiling({
        subject: { kind: 'device', deviceId: strict.ids.deviceId }
      });
      expect(refused).toMatchObject({ ok: false, code: 'authority_cache_expired' });
      expect(await strict.auditCount('authority.ceiling.refused')).toBe(1);
      // Within the deadline the same strict source still resolves.
      await strict.seedCacheRow('2026-10-17T23:59:00.000Z', 'ceil:scope-live');
      const within = await strict.source.ceiling({
        subject: { kind: 'device', deviceId: strict.ids.deviceId }
      });
      expect(within).toMatchObject({
        ok: true,
        facts: { authorityExpiresAt: '2026-10-17T23:59:00.000Z' }
      });
    } finally {
      await strict.cleanup();
    }
  });

  it('refuses a blocked device (authority_subject_inactive)', async () => {
    const ctx = await world();
    try {
      await ctx.db.transaction([
        {
          sql: 'UPDATE identity_login_devices SET blocked_at=? WHERE id=?',
          params: ['2026-10-17T11:30:00.000Z', ctx.ids.deviceId]
        }
      ]);
      const outcome = await ctx.source.ceiling({
        subject: { kind: 'device', deviceId: ctx.ids.deviceId }
      });
      expect(outcome).toMatchObject({ ok: false, code: 'authority_subject_inactive' });
    } finally {
      await ctx.cleanup();
    }
  });

  it('scopes a service account workspace against its allowed workspaces', async () => {
    const ctx = await world();
    try {
      const scoped = await ctx.seedServiceAccount({
        workspaceScope: JSON.stringify(['ws-allowed'])
      });
      const allowed = await ctx.source.ceiling({
        subject: { kind: 'service_account', serviceAccountId: scoped },
        workspaceId: 'ws-allowed'
      });
      expect(allowed).toMatchObject({
        ok: true,
        facts: {
          tenantId: ctx.ids.tenantId,
          workspaceId: 'ws-allowed',
          subject: {
            kind: 'service_account',
            serviceAccountId: scoped,
            ownerUserId: ctx.ids.userId
          }
        }
      });
      const denied = await ctx.source.ceiling({
        subject: { kind: 'service_account', serviceAccountId: scoped },
        workspaceId: 'ws-other'
      });
      expect(denied).toMatchObject({ ok: false, code: 'authority_workspace_out_of_scope' });
      const unscoped = await ctx.seedServiceAccount({});
      const passthrough = await ctx.source.ceiling({
        subject: { kind: 'service_account', serviceAccountId: unscoped },
        workspaceId: 'ws-any'
      });
      expect(passthrough).toMatchObject({ ok: true, facts: { workspaceId: 'ws-any' } });
    } finally {
      await ctx.cleanup();
    }
  });

  it('refuses deleted and disabled service accounts (unknown vs inactive)', async () => {
    const ctx = await world();
    try {
      const deletedId = await ctx.seedServiceAccount({ deleted: 1 });
      const disabledId = await ctx.seedServiceAccount({ status: 'disabled' });
      const deleted = await ctx.source.ceiling({
        subject: { kind: 'service_account', serviceAccountId: deletedId }
      });
      expect(deleted).toMatchObject({ ok: false, code: 'authority_subject_unknown' });
      const disabled = await ctx.source.ceiling({
        subject: { kind: 'service_account', serviceAccountId: disabledId }
      });
      expect(disabled).toMatchObject({ ok: false, code: 'authority_subject_inactive' });
    } finally {
      await ctx.cleanup();
    }
  });

  it('validates onBehalfOf representatives fail-closed', async () => {
    const ctx = await world();
    try {
      const valid = await ctx.source.ceiling({
        subject: { kind: 'account', accountId: ctx.ids.accountId },
        onBehalfOf: { userId: ctx.ids.userId }
      });
      expect(valid).toMatchObject({ ok: true, facts: { onBehalfOf: { userId: ctx.ids.userId } } });
      // A represented actor is a delegated shape: audited as resolved.
      expect(await ctx.auditCount('authority.ceiling.resolved')).toBe(1);
      const forged = await ctx.source.ceiling({
        subject: { kind: 'account', accountId: ctx.ids.accountId },
        onBehalfOf: { userId: newEntityId() }
      });
      expect(forged).toMatchObject({ ok: false, code: 'authority_on_behalf_of_unknown' });
    } finally {
      await ctx.cleanup();
    }
  });

  it('refuses cross-tenant onBehalfOf representatives while allowing same-tenant users', async () => {
    const ctx = await world();
    try {
      const sameTenantUserId = newEntityId();
      const foreignTenantId = newEntityId();
      const foreignUserId = newEntityId();
      await ctx.db.transaction([
        {
          sql: "INSERT INTO identity_users(id,tenant_id,email,display_name,created_at,updated_at) VALUES (?,?, 'peer@keeco.test','Same Tenant Peer',?,?)",
          params: [
            sameTenantUserId,
            ctx.ids.tenantId,
            '2026-10-17T10:00:00.000Z',
            '2026-10-17T10:00:00.000Z'
          ]
        },
        {
          sql: "INSERT INTO identity_tenants(id,name,kind,status,created_at) VALUES (?,'foreign-org','organization','active',?)",
          params: [foreignTenantId, '2026-10-17T10:00:00.000Z']
        },
        {
          sql: "INSERT INTO identity_users(id,tenant_id,email,display_name,created_at,updated_at) VALUES (?,?, 'foreign@keeco.test','Foreign User',?,?)",
          params: [
            foreignUserId,
            foreignTenantId,
            '2026-10-17T10:00:00.000Z',
            '2026-10-17T10:00:00.000Z'
          ]
        }
      ]);
      const serviceAccountId = await ctx.seedServiceAccount({});
      const crossTenant = await ctx.source.ceiling({
        subject: { kind: 'service_account', serviceAccountId },
        onBehalfOf: { userId: foreignUserId }
      });
      expect(crossTenant).toMatchObject({ ok: false, code: 'authority_on_behalf_of_unknown' });
      expect(await ctx.auditCount('authority.ceiling.refused')).toBe(1);
      expect(await ctx.auditCount('authority.ceiling.resolved')).toBe(0);

      const sameTenant = await ctx.source.ceiling({
        subject: { kind: 'service_account', serviceAccountId },
        onBehalfOf: { userId: sameTenantUserId }
      });
      expect(sameTenant).toMatchObject({
        ok: true,
        facts: {
          tenantId: ctx.ids.tenantId,
          onBehalfOf: { userId: sameTenantUserId }
        }
      });
      expect(await ctx.auditCount('authority.ceiling.resolved')).toBe(1);
    } finally {
      await ctx.cleanup();
    }
  });

  it('pins the A03 consumption shape: tenantId/workspaceId/onBehalfOf.userId survive verbatim', async () => {
    const ctx = await world();
    try {
      const outcome = await ctx.source.ceiling({
        subject: { kind: 'account', accountId: ctx.ids.accountId },
        workspaceId: 'ws-session',
        onBehalfOf: { userId: ctx.ids.userId }
      });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      // Exactly the fields A03's session service casts today (service.ts
      // onBehalfOf?.userId, session-members/genui tenantId) — the seam this
      // port makes typed. If either side drifts, this pin fails.
      const represented = (outcome.facts as { onBehalfOf?: { userId?: string } } | null)
        ?.onBehalfOf;
      expect(represented?.userId).toBe(ctx.ids.userId);
      expect(outcome.facts.tenantId).toBe(ctx.ids.tenantId);
      expect(outcome.facts.workspaceId).toBe('ws-session');
    } finally {
      await ctx.cleanup();
    }
  });

  it('ignores denied cache rows and fails closed on unparseable offline deadlines', async () => {
    const strict = await world({ enforceOfflineDeadline: true });
    try {
      await strict.seedCacheRow('2026-10-17T11:00:00.000Z', 'ceil:expired-grant', 1);
      await strict.seedCacheRow('2026-10-17T23:59:00.000Z', 'ceil:later-denial', 0);
      const deniedIgnored = await strict.source.ceiling({
        subject: { kind: 'device', deviceId: strict.ids.deviceId }
      });
      expect(deniedIgnored).toMatchObject({ ok: false, code: 'authority_cache_expired' });
      expect(await strict.auditCount('authority.ceiling.refused')).toBe(1);
    } finally {
      await strict.cleanup();
    }

    const malformed = await world({ enforceOfflineDeadline: true });
    try {
      await malformed.seedCacheRow('not-a-timestamp', 'ceil:corrupt-expiry', 1);
      const refused = await malformed.source.ceiling({
        subject: { kind: 'device', deviceId: malformed.ids.deviceId }
      });
      expect(refused).toMatchObject({ ok: false, code: 'authority_cache_expired' });
      expect(await malformed.auditCount('authority.ceiling.refused')).toBe(1);
    } finally {
      await malformed.cleanup();
    }
  });

  it('refuses service account workspace access fail-closed when workspace_scope is malformed', async () => {
    const ctx = await world();
    try {
      for (const badScope of ['{invalid-json', '{"allow":"ws-1"}', '"ws-1"', '[123]']) {
        const id = await ctx.seedServiceAccount({ workspaceScope: badScope });
        const outcome = await ctx.source.ceiling({
          subject: { kind: 'service_account', serviceAccountId: id },
          workspaceId: 'ws-1'
        });
        expect(outcome).toMatchObject({ ok: false, code: 'authority_workspace_out_of_scope' });
      }
      expect(await ctx.auditCount('authority.ceiling.refused')).toBe(4);
      expect(await ctx.auditCount('authority.ceiling.resolved')).toBe(0);
    } finally {
      await ctx.cleanup();
    }
  });
});

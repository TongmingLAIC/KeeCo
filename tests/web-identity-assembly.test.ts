import { describe, expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import type { Context } from '@keeco/cordis';
import type { IdentityService } from '@keeco/identity';
import type { Composition } from '@keeco/plugins';
import type { createPool } from '@keeco/storage';
import {
  assembleIdentity,
  loadAccountMemberships,
  loadAccountProfile
} from '../apps/api/src/composition/web/identity-assembly.js';

type Pool = ReturnType<typeof createPool>;

const config = configSchema.parse({
  identity: { cookieName: 'test_session' },
  logging: { level: 'silent' }
});

function fakePool(rows: Array<Record<string, unknown>> = []) {
  const queries: Array<{ text: string; params: unknown[] }> = [];
  const pool = {
    query: async (text: string, params: unknown[] = []) => {
      queries.push({ text, params });
      return { rows };
    }
  } as unknown as Pool;
  return { pool, queries };
}

describe('loadAccountProfile', () => {
  it('falls back to the generic display name without a pool or a row', async () => {
    expect(await loadAccountProfile(null, 'acc-1')).toEqual({
      displayName: '账号用户',
      email: null
    });
    const { pool } = fakePool([]);
    expect(await loadAccountProfile(pool, 'acc-1')).toEqual({
      displayName: '账号用户',
      email: null
    });
  });

  it('maps the owner row and binds the account id', async () => {
    const { pool, queries } = fakePool([{ display_name: '张三', email: 'z@example.com' }]);
    expect(await loadAccountProfile(pool, 'acc-9')).toEqual({
      displayName: '张三',
      email: 'z@example.com'
    });
    expect(queries).toHaveLength(1);
    expect(queries[0]!.params).toEqual(['acc-9']);
    expect(queries[0]!.text).toContain("a.status='active'");
  });
});

describe('loadAccountMemberships', () => {
  it('returns an empty list without a pool', async () => {
    expect(await loadAccountMemberships(null, 'acc-1')).toEqual([]);
  });

  it('maps rows with honest defaults', async () => {
    const { pool, queries } = fakePool([
      { tenant_id: 't-1', tenant_name: 'Acme', role: 'admin' },
      { tenant_id: 't-2', tenant_name: null, role: null }
    ]);
    expect(await loadAccountMemberships(pool, 'acc-9')).toEqual([
      { tenantId: 't-1', tenantName: 'Acme', role: 'admin', state: 'active' },
      { tenantId: 't-2', tenantName: 't-2', role: 'member', state: 'active' }
    ]);
    expect(queries[0]!.params).toEqual(['acc-9']);
    expect(queries[0]!.text).toContain("m.status='linked'");
  });
});

describe('assembleIdentity', () => {
  function fakeComposition() {
    const mounts: Array<{ name: string }> = [];
    const composition = {
      mount: async (registration: { name: string }) => {
        mounts.push(registration);
        return { dispose: async () => {} };
      }
    } as unknown as Composition;
    return { composition, mounts };
  }

  const context = {
    accountIdentity: { accounts: { marker: 'accounts' } },
    teamSpaces: { teams: { marker: 'teams' } }
  } as unknown as Context;

  it('stays fully null without a database and mounts nothing', async () => {
    const { composition, mounts } = fakeComposition();
    const assembly = await assembleIdentity({
      pool: null,
      identityOverride: undefined,
      config,
      composition,
      context
    });
    expect(assembly.identityStore).toBeNull();
    expect(assembly.identity).toBeNull();
    expect(assembly.accountParticipation).toBeNull();
    expect(assembly.accountIdentity).toBeNull();
    expect(assembly.teamSpaces).toBeNull();
    expect(assembly.sessionGuard).toBeNull();
    expect(assembly.accountIdentityFiber).toBeNull();
    expect(assembly.teamSpaceFiber).toBeNull();
    expect(assembly.deviceTrustForPrincipal.current).toBeNull();
    expect(assembly.scope).toEqual({
      tenantId: config.runtime.tenantId,
      workspaceId: config.runtime.workspaceId
    });
    expect(mounts).toEqual([]);
  });

  it('honors an identity override without a database', async () => {
    const { composition, mounts } = fakeComposition();
    const override = { marker: 'override' } as unknown as IdentityService;
    const assembly = await assembleIdentity({
      pool: null,
      identityOverride: override,
      config,
      composition,
      context
    });
    expect(assembly.identity).toBe(override);
    expect(assembly.sessionGuard).not.toBeNull();
    expect(mounts).toEqual([]);
  });

  it('mounts account identity, team spaces and the principal plugin with a pool', async () => {
    const { pool } = fakePool([]);
    const { composition, mounts } = fakeComposition();
    const assembly = await assembleIdentity({
      pool,
      identityOverride: undefined,
      config,
      composition,
      context
    });
    expect(assembly.identityStore).not.toBeNull();
    expect(assembly.identity).not.toBeNull();
    expect(assembly.accountParticipation).not.toBeNull();
    expect(assembly.sessionGuard).not.toBeNull();
    expect(assembly.accountIdentity).toBe(context.accountIdentity.accounts);
    expect(assembly.teamSpaces).toBe(context.teamSpaces.teams);
    expect(assembly.accountIdentityFiber).not.toBeNull();
    expect(assembly.teamSpaceFiber).not.toBeNull();
    expect(mounts.map((mount) => mount.name)).toEqual([
      '@keeco/identity/account-identity',
      '@keeco/identity/team-spaces',
      '@keeco/identity/principal'
    ]);
  });
});

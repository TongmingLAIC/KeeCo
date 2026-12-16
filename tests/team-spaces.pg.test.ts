import { temporaryConsoleSource } from './helpers/console-plugins.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Context } from '@keeco/cordis';
import { afterEach, describe, expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { createTeamSpacesPlugin, TeamSpaceService } from '@keeco/identity';
import { managementCookie } from './helpers/account-world.js';
import { buildApp } from '../apps/api/src/app.js';

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function world() {
  const loaded = await loadConfig(databaseConfig);
  if (!loaded.database) throw new Error('Integration database is not configured');
  const schema = `team_spaces_${randomBytes(8).toString('hex')}`;
  const database = boundedTestDatabase(loaded.database, schema);
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrateTestSchema(pool, schema);
  const { app } = await buildApp(
    configSchema.parse({
      consolePlugins: await temporaryConsoleSource(cleanup),
      database,
      logging: { level: 'silent' },
      secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' }
    })
  );
  cleanup.push(() => app.close());
  async function register(name: string) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: `${name}@example.test`,
        displayName: name,
        password: 'fixture-password-123'
      }
    });
    expect(response.statusCode, response.body).toBe(201);
    const header = response.headers['set-cookie'];
    const cookie = (Array.isArray(header) ? header[0]! : header!).split(';')[0]!;
    const contexts = (
      await app.inject({ url: '/api/v1/account/contexts', headers: { cookie } })
    ).json();
    return {
      cookie,
      sourceId: contexts.contexts[0].id as string,
      accountId: contexts.accountId as string
    };
  }
  return { pool, app, register, service: new TeamSpaceService(pool) };
}

describePg('independent team spaces', () => {
  it('creates from personal use, shares models, transfers ownership and rejoins without inheriting old owner privileges', async () => {
    const { app, pool, register } = await world();
    const alice = await register('alice');
    const bob = await register('bob');
    const outsider = await register('outsider');
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/team-spaces',
      headers: { cookie: alice.cookie },
      payload: { name: 'Research' }
    });
    expect(created.statusCode, created.body).toBe(201);
    const team = created.json();
    expect(team).toMatchObject({ name: 'Research', organizationId: null, version: '1' });
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS count FROM identity_tenants WHERE kind='organization'"
        )
      ).rows[0].count
    ).toBe(0);
    const target = '?resourceTenantId=' + encodeURIComponent(team.id);
    const owner = { cookie: alice.cookie };
    const manage = async (cookie: string) => ({
      cookie: await managementCookie(app, cookie, 'fixture-password-123', team.id),
      'x-keeco-credential-audience': 'management'
    });
    const manager = await manage(alice.cookie);
    const contexts = (
      await app.inject({ url: '/api/v1/account/contexts', headers: { cookie: alice.cookie } })
    ).json();
    expect(contexts.contexts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'team', id: team.contextId, state: 'active' })
      ])
    );
    // Team governance cannot be bypassed with old organization admin routes.
    expect((await app.inject({ url: '/api/v1/users', headers: owner })).json().error.code).toBe(
      'management_session_required'
    );
    const legacyRole = await app.inject({
      method: 'POST',
      url: `/api/v1/users/roles/update?id=${team.contextId}`,
      headers: owner,
      payload: { roles: ['member'] }
    });
    expect(legacyRole.statusCode, legacyRole.body).toBe(403);
    const invite = await app.inject({
      method: 'POST',
      url: `/api/v1/team-spaces/${team.id}/invitations`,
      headers: { cookie: alice.cookie },
      payload: {}
    });
    expect(invite.statusCode, invite.body).toBe(201);
    const invitation = invite.json();
    const stored = (
      await pool.query('SELECT token_hash FROM identity_team_invitations WHERE id=$1', [
        invitation.id
      ])
    ).rows[0];
    expect(stored.token_hash).not.toBe(invitation.token);
    expect(stored.token_hash).toHaveLength(64);
    const accept = () =>
      app.inject({
        method: 'POST',
        url: '/api/v1/team-spaces/invitations/accept',
        headers: { cookie: bob.cookie },
        payload: { token: invitation.token }
      });
    const accepted = await Promise.all([accept(), accept()]);
    expect(accepted.map((response) => response.statusCode)).toEqual([200, 200]);
    const memberId = accepted[0]!.json().contextId as string;
    const bypass = await app.inject({
      method: 'POST',
      url: `/api/v1/users/roles/update?id=${memberId}`,
      headers: owner,
      payload: { roles: ['tenant_admin'] }
    });
    expect(bypass.statusCode, bypass.body).toBe(403);
    expect(bypass.json().error.code).toBe('management_session_required');
    expect(accepted[1]!.json().contextId).toBe(memberId);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/team-spaces/invitations/accept',
          headers: { cookie: outsider.cookie },
          payload: { token: invitation.token }
        })
      ).statusCode
    ).toBe(409);
    const member = { cookie: bob.cookie };
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/team-spaces/${team.id}/invitations`,
          headers: { cookie: bob.cookie },
          payload: {}
        })
      ).statusCode
    ).toBe(403);
    const provider = await app.inject({
      method: 'POST',
      url: '/api/v1/model-providers' + target,
      headers: manager,
      payload: {
        providerKey: 'team',
        name: 'Team provider',
        baseUrl: 'https://example.invalid/v1',
        apiKey: 'fixture-key'
      }
    });
    expect(provider.statusCode, provider.body).toBe(201);
    expect(provider.json().data).toMatchObject({ ownerUserId: null });
    expect(
      (
        await pool.query('SELECT tenant_id,owner_user_id FROM model_providers WHERE id=$1', [
          provider.json().data.id
        ])
      ).rows[0]
    ).toEqual({ tenant_id: team.id, owner_user_id: null });
    const model = await app.inject({
      method: 'POST',
      url: '/api/v1/models' + target,
      headers: manager,
      payload: {
        providerId: provider.json().data.id,
        modelId: 'team-model',
        upstreamModelId: 'upstream',
        name: 'Team model'
      }
    });
    expect(model.statusCode, model.body).toBe(201);
    expect(
      (await app.inject({ url: '/api/v1/models/available', headers: member })).json().data
    ).toEqual([]);
    const grant = await app.inject({
      method: 'POST',
      url: '/api/v1/model-grants' + target,
      headers: manager,
      payload: { modelCatalogId: model.json().data.id, scope: 'user', subjectId: memberId }
    });
    expect(grant.statusCode, grant.body).toBe(201);

    expect(
      (await app.inject({ url: '/api/v1/models/available', headers: member })).json().data
    ).toEqual(expect.arrayContaining([expect.objectContaining({ modelId: 'team-model' })]));
    expect((await app.inject({ url: '/api/v1/model-providers', headers: member })).statusCode).toBe(
      403
    );
    expect(
      (
        await app.inject({ url: '/api/v1/models/available', headers: { cookie: outsider.cookie } })
      ).json().data
    ).toEqual([]);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/account/contexts/leave',
          headers: { cookie: alice.cookie },
          payload: { contextId: team.contextId }
        })
      ).statusCode
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/team-spaces/${team.id}/members/${team.contextId}/role`,
          headers: { cookie: alice.cookie },
          payload: { role: 'member' }
        })
      ).statusCode
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/team-spaces/${team.id}/members/${memberId}/role`,
          headers: { cookie: alice.cookie },
          payload: { role: 'owner' }
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/account/contexts/leave',
          headers: { cookie: alice.cookie },
          payload: { contextId: team.contextId }
        })
      ).statusCode
    ).toBe(200);
    expect(
      (await app.inject({ url: '/api/v1/models/available', headers: owner })).json().data
    ).toEqual([]);
    expect(
      (await app.inject({ url: '/api/v1/model-providers' + target, headers: manager })).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          url: '/api/v1/model-providers' + target,
          headers: await manage(bob.cookie)
        })
      ).json().data
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: provider.json().data.id, ownerUserId: null })
      ])
    );
    expect(
      (await app.inject({ url: '/api/v1/models/available', headers: { cookie: alice.cookie } }))
        .statusCode
    ).toBe(200);
    // Legacy/imported custom grants cannot resurrect after a fresh invitation.
    await pool.query(
      "INSERT INTO identity_tenant_roles(id,tenant_id,name,permission_template,status) VALUES ('old-team-admin',$1,'Old admin','tenant_admin','active')",
      [team.id]
    );
    await pool.query(
      "INSERT INTO identity_tenant_role_assignments(tenant_id,user_id,role_id,scope,status) VALUES ($1,$2,'old-team-admin','tenant','active')",
      [team.id, team.contextId]
    );
    const nextInvite = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/team-spaces/${team.id}/invitations`,
        headers: { cookie: bob.cookie },
        payload: {}
      })
    ).json();
    const rejoined = await app.inject({
      method: 'POST',
      url: '/api/v1/team-spaces/invitations/accept',
      headers: { cookie: alice.cookie },
      payload: { token: nextInvite.token }
    });
    expect(rejoined.statusCode, rejoined.body).toBe(200);
    expect(rejoined.json().contextId).toBe(team.contextId);
    expect((await app.inject({ url: '/api/v1/model-providers', headers: owner })).statusCode).toBe(
      403
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/team-spaces/${team.id}/members/${team.contextId}/remove`,
          headers: { cookie: bob.cookie }
        })
      ).statusCode
    ).toBe(200);
    expect(
      (await app.inject({ url: '/api/v1/models/available', headers: owner })).json().data
    ).toEqual([]);
    expect(
      (await app.inject({ url: '/api/v1/model-providers' + target, headers: manager })).statusCode
    ).toBe(403);
    const events = (
      await pool.query("SELECT action FROM identity_audit_log WHERE resource_type='team_space'")
    ).rows.map((row) => row.action);
    expect(events).toEqual(
      expect.arrayContaining([
        'team_space.create',
        'team_space.join',
        'team_space.member.role',
        'team_space.member.remove'
      ])
    );
  }, 60_000);

  it('serializes two owners leaving so one valid owner remains', async () => {
    const { app, register, service } = await world();
    const alice = await register('alice');
    const bob = await register('bob');
    const team = await service.create(alice.sourceId, 'Race');
    const invitation = await service.invite(alice.sourceId, team.id);
    const joined = await service.accept(bob.sourceId, invitation.token);
    await service.setRole(alice.sourceId, team.id, joined.contextId, 'owner');
    const results = await Promise.all(
      [
        [alice.cookie, team.contextId],
        [bob.cookie, joined.contextId]
      ].map(([cookie, contextId]) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/account/contexts/leave',
          headers: { cookie: cookie! },
          payload: { contextId }
        })
      )
    );
    expect(results.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    const remaining = results[0]!.statusCode === 409 ? alice : bob;
    expect(await service.members(remaining.sourceId, team.id)).toHaveLength(1);
    expect((await service.members(remaining.sourceId, team.id))[0]!.role).toBe('owner');
  }, 60_000);

  it('rejects revoked, expired, unauthorized issuer and same-email identity takeover attempts', async () => {
    const { pool, register, service } = await world();
    const alice = await register('alice');
    const bob = await register('bob');
    const eve = await register('eve');
    const team = await service.create(alice.sourceId, 'Boundaries');
    const revoked = await service.invite(alice.sourceId, team.id);
    await service.revokeInvitation(alice.sourceId, team.id, revoked.id);
    await expect(service.accept(bob.sourceId, revoked.token)).rejects.toMatchObject({
      code: 'invitation_unavailable'
    });
    const expired = await service.invite(alice.sourceId, team.id);
    await pool.query(
      "UPDATE identity_team_invitations SET expires_at=now()-interval '1 second' WHERE id=$1",
      [expired.id]
    );
    await expect(service.accept(bob.sourceId, expired.token)).rejects.toMatchObject({
      code: 'invitation_unavailable'
    });
    const valid = await service.invite(alice.sourceId, team.id);
    const joined = await service.accept(bob.sourceId, valid.token);
    await service.setRole(alice.sourceId, team.id, joined.contextId, 'owner');
    const stale = await service.invite(alice.sourceId, team.id);
    await service.setRole(bob.sourceId, team.id, team.contextId, 'member');
    await expect(service.accept(eve.sourceId, stale.token)).rejects.toMatchObject({
      code: 'invitation_unavailable'
    });
    const foreign = await register('legacy-bob');
    // Imported identities can have colliding emails; that is never a link proof.
    await pool.query("UPDATE identity_users SET email='bob@example.test' WHERE id=$1", [
      foreign.sourceId
    ]);
    const collision = await service.invite(bob.sourceId, team.id);
    await expect(service.accept(foreign.sourceId, collision.token)).rejects.toMatchObject({
      code: 'identity_conflict'
    });
    await service.accept(eve.sourceId, collision.token); // Failed acceptance did not consume the invitation.
    expect(await service.members(bob.sourceId, team.id)).toHaveLength(3);
    const other = await service.create(eve.sourceId, 'Other team');
    await expect(
      service.setRole(bob.sourceId, team.id, other.contextId, 'owner')
    ).rejects.toMatchObject({ code: 'team_unavailable' });
  }, 60_000);

  it('Cordis disposal drains admitted transactions and rejects later creation', async () => {
    const { pool, register } = await world();
    const alice = await register('alice');
    const ctx = new Context();
    const fiber = ctx.plugin(createTeamSpacesPlugin(pool));
    await fiber;
    const service = ctx.teamSpaces.teams;
    const lock = await pool.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT id FROM identity_accounts WHERE id=$1 FOR UPDATE', [
        alice.accountId
      ]);
      const pending = service.create(alice.sourceId, 'Finishes before disposal');
      let disposed = false;
      const disposal = fiber.dispose().then(() => {
        disposed = true;
      });
      await new Promise((done) => setImmediate(done));
      expect(disposed).toBe(false);
      await expect(service.create(alice.sourceId, 'Too late')).rejects.toMatchObject({
        code: 'team_unavailable'
      });
      await lock.query('COMMIT');
      expect((await pending).name).toBe('Finishes before disposal');
      await disposal;
      expect(disposed).toBe(true);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
      await fiber.dispose();
    }
  }, 60_000);
});

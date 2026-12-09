import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { buildApp } from '../apps/api/src/app.js';
import { canUseSessionAuthoring } from '../packages/execution-plane/src/session-authoring-access.js';

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'offers all four commands without organization roles and rejects inactive or mismatched identities',
  async () => {
    const base = await loadConfig('.local/test-database.yaml');
    const schema = `authoring_access_${randomBytes(8).toString('hex')}`;
    const directory = await mkdtemp(join(tmpdir(), 'keeco-authoring-access-'));
    const database = boundedTestDatabase(base.database!, schema);
    const pool = createPool(database, () => {});
    let app: Awaited<ReturnType<typeof buildApp>>['app'] | undefined;
    try {
      await migrateTestSchema(pool, schema);
      app = (
        await buildApp(
          configSchema.parse({
            database,
            artifacts: { directory },
            identity: { cookieName: `keeco_${schema}` },
            secrets: { masterKey: randomBytes(32).toString('base64') },
            logging: { level: 'silent' }
          })
        )
      ).app;
      const users = [];
      for (const name of ['owner', 'peer']) {
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email: `${name}@example.test`, password: 'Authoring-isolated-123' }
        });
        expect(response.statusCode, response.body).toBe(201);
        const raw = response.headers['set-cookie'];
        const cookie = (Array.isArray(raw) ? raw[0]! : raw!).split(';')[0]!;
        const me = (await app.inject({ url: '/api/v1/me', headers: { cookie } })).json();
        users.push({ cookie, tenantId: me.tenantId as string, userId: me.id as string });
      }
      const [person, peer] = users as [(typeof users)[number], (typeof users)[number]];
      const teamResponse = await app.inject({
        method: 'POST',
        url: '/api/v1/team-spaces',
        headers: { cookie: peer.cookie },
        payload: { name: 'Authoring organization' }
      });
      expect(teamResponse.statusCode, teamResponse.body).toBeLessThan(300);
      const team = teamResponse.json();
      const invitation = (
        await app.inject({
          method: 'POST',
          url: `/api/v1/team-spaces/${team.id}/invitations`,
          headers: { cookie: peer.cookie },
          payload: {}
        })
      ).json();
      const joined = await app.inject({
        method: 'POST',
        url: '/api/v1/team-spaces/invitations/accept',
        headers: { cookie: person.cookie },
        payload: { token: invitation.token }
      });
      expect(joined.statusCode, joined.body).toBeLessThan(300);
      const owner = {
        cookie: person.cookie,
        tenantId: team.id as string,
        userId: joined.json().contextId as string
      };
      await pool.query("UPDATE identity_tenants SET kind='organization' WHERE id=$1", [
        owner.tenantId
      ]);
      await pool.query('DELETE FROM identity_user_roles WHERE user_id=$1', [owner.userId]);
      await pool.query("UPDATE identity_users SET roles='[]'::jsonb WHERE id=$1", [owner.userId]);
      // Two distinct active users share this organization: no singleton-personal-space assumption.
      expect(await canUseSessionAuthoring(pool, owner)).toBe(true);
      expect(
        await canUseSessionAuthoring(pool, { tenantId: owner.tenantId, userId: team.contextId })
      ).toBe(true);
      expect(
        await canUseSessionAuthoring(pool, { tenantId: peer.tenantId, userId: owner.userId })
      ).toBe(false);
      const commands = await app.inject({
        url: '/api/v1/session-commands',
        headers: { cookie: owner.cookie }
      });
      expect(commands.statusCode, commands.body).toBe(200);
      expect(
        commands
          .json()
          .commands.map((c: { command: string }) => c.command)
          .sort()
      ).toEqual(['/agent-creator', '/agent-optimize', '/skill-creator', '/skill-optimize']);
      await pool.query("UPDATE identity_users SET status='suspended' WHERE id=$1", [owner.userId]);
      expect(await canUseSessionAuthoring(pool, owner)).toBe(false);
      await pool.query("UPDATE identity_users SET status='active' WHERE id=$1", [owner.userId]);
      await pool.query(
        "UPDATE identity_account_memberships SET status='left', left_at=now() WHERE user_id=$1",
        [owner.userId]
      );
      expect(await canUseSessionAuthoring(pool, owner)).toBe(false);
      await pool.query(
        "UPDATE identity_account_memberships SET status='linked', left_at=NULL WHERE user_id=$1",
        [owner.userId]
      );
      await pool.query("UPDATE identity_tenants SET status='suspended' WHERE id=$1", [
        owner.tenantId
      ]);
      expect(await canUseSessionAuthoring(pool, owner)).toBe(false);
    } finally {
      await app?.close();
      await dropTestSchema(pool, schema);
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  },
  60000
);

import { randomBytes } from 'node:crypto';
import { postgresEngine } from '@keeco/storage';
import { existsSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { isEntityId, newEntityId } from '@keeco/ids';
import type { InvocationContext } from '@keeco/agent-protocol';
import { SqlAppStoreCatalog } from '@keeco/plugin-platform/resources';
import { accountCookie, accountWorld } from './helpers/account-world.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it.skipIf(!existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'))(
  'keeps a current authenticated account on the homepage and fences owner resources and input requests',
  async () => {
    const world = await accountWorld(cleanup, 'account_home', {
      secrets: { masterKey: randomBytes(32).toString('base64') }
    });
    const registration = await world.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'account-home@example.test', password: 'Isolated-account-login-123' }
    });
    expect(registration.statusCode, registration.body).toBe(201);
    const accountId = registration.json().accountId as string;
    expect(isEntityId(accountId)).toBe(true);
    const owner = (
      await world.pool.query<{ user_id: string; tenant_id: string }>(
        `SELECT u.id AS user_id,u.tenant_id FROM identity_accounts a
         JOIN identity_users u ON u.id=a.owner_user_id WHERE a.id=$1`,
        [accountId]
      )
    ).rows[0]!;
    const userId = owner.user_id;
    const tenantId = owner.tenant_id;
    const cookie = accountCookie(registration);
    const paths = [
      '/api/v1/me',
      '/api/v1/personal-todos',
      '/api/v1/running-agents',
      '/api/v1/session-attention',
      '/api/v1/meeting-agenda',
      '/api/v1/notifications?limit=20',
      '/api/v1/projects',
      '/api/v1/sessions',
      '/api/self/v1/models/default',
      '/api/v1/plugin-resources/items',
      '/api/v1/plugin-resources/updates',
      '/api/v1/mcp/input-requests'
    ];
    for (const url of paths) {
      const response = await world.app.inject({ url, headers: { cookie } });
      expect.soft(response.statusCode, `${url}: ${response.body}`).toBe(200);
    }
    const mailbox = world.built.mcpInputDecisions!;
    const abort = new AbortController();
    cleanup.push(async () => {
      abort.abort();
    });
    const scopes = [
      { tenantId, workspaceId: 'default', subjectId: userId },
      { tenantId, workspaceId: 'default', subjectId: newEntityId() },
      { tenantId, workspaceId: 'elsewhere', subjectId: userId },
      { tenantId: newEntityId(), workspaceId: 'default', subjectId: userId }
    ];
    const pending = scopes.map((scope, index) =>
      mailbox.decide({
        invocation: {
          runId: newEntityId(),
          sessionId: newEntityId(),
          principal: {
            ...scope,
            subjectKind: 'user',
            source: 'http-session'
          }
        } as InvocationContext,
        connectionId: 'isolated-connection',
        intentId: `isolated-${index}`,
        round: 0,
        nonce: `isolated-${index}`,
        request: { params: { message: 'Enter a value' } },
        signal: abort.signal
      })
    );
    cleanup.push(async () => {
      abort.abort();
      await Promise.all(pending);
    });
    const rows = await Promise.all(
      scopes.map(async (scope) => {
        await expect
          .poll(
            async () =>
              (await mailbox.list(scope.tenantId, scope.workspaceId, scope.subjectId)).length
          )
          .toBe(1);
        return (await mailbox.list(scope.tenantId, scope.workspaceId, scope.subjectId))[0]!;
      })
    );
    const inputs = await world.app.inject({
      url: '/api/v1/mcp/input-requests',
      headers: { cookie }
    });
    expect(inputs.statusCode).toBe(200);
    expect(inputs.json().data.map((row: { requestId: string }) => row.requestId)).toEqual([
      rows[0]!.requestId
    ]);
    const decide = (requestId: string) =>
      world.app.inject({
        method: 'POST',
        url: '/api/v1/mcp/input-requests/decide',
        headers: { cookie },
        payload: { requestId, action: 'accept', content: { answer: 'provided' } }
      });
    for (const row of rows.slice(1)) expect((await decide(row.requestId)).statusCode).toBe(404);
    expect((await decide(rows[0]!.requestId)).statusCode).toBe(200);
    await expect(pending[0]).resolves.toEqual({
      nonce: 'isolated-0',
      action: 'accept',
      content: { answer: 'provided' }
    });
    expect((await decide(rows[0]!.requestId)).statusCode).toBe(404);
    expect((await world.app.inject('/api/v1/mcp/input-requests')).statusCode).toBe(401);
    expect(
      (await world.app.inject({ url: '/api/v1/mcp/approvals', headers: { cookie } })).statusCode
    ).toBe(200);
    abort.abort();
    await Promise.all(pending);
    // Shipped plugins no longer create duplicate resource-catalog entries on login.
    // Create an actual account-owned resource to verify its identity and access.
    const item = await new SqlAppStoreCatalog(postgresEngine(world.pool)).createItem(
      { kind: 'account', id: accountId },
      {
        kind: 'skill',
        name: 'Private account resource',
        summary: '',
        publisherName: 'Owner',
        visibility: 'owner'
      }
    );
    const resource = await world.app.inject({
      url: `/api/v1/plugin-resources/management/items/${item.id}`,
      headers: { cookie }
    });
    expect(resource.statusCode, resource.body).toBe(200);
    expect(resource.json().item).toEqual(item);
    const owned = await world.pool.query(
      'SELECT id,owner_id FROM plugin_resource_items WHERE owner_kind=$1 AND owner_id=$2',
      ['account', accountId]
    );
    expect(owned.rows).toContainEqual({ id: item.id, owner_id: accountId });
    expect(owned.rows.every((row) => isEntityId(row.id) && row.owner_id === accountId)).toBe(true);
    // Current allocation never accepts caller-invented historical identity strings.
    await expect(
      world.pool.query("INSERT INTO identity_accounts(id) VALUES('acct:usr_new_forbidden')")
    ).rejects.toThrow();
    expect((await world.app.inject('/api/v1/plugin-resources/updates')).statusCode).toBe(401);
    const session = await world.pool.query(
      'SELECT revoked_at FROM identity_account_sessions WHERE account_id=$1',
      [accountId]
    );
    expect(session.rows).toEqual([{ revoked_at: null }]);
    await world.pool.query(
      'UPDATE identity_account_sessions SET revoked_at=now() WHERE account_id=$1',
      [accountId]
    );
    expect(
      (await world.app.inject({ url: '/api/v1/plugin-resources/updates', headers: { cookie } }))
        .statusCode
    ).toBe(401);
    expect(
      (await world.app.inject({ url: '/api/v1/mcp/input-requests', headers: { cookie } }))
        .statusCode
    ).toBe(401);
  },
  60_000
);

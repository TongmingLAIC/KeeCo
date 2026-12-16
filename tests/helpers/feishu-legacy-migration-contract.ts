import { expect, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { credentialKey, type CredentialReader, type CredentialStore } from '@keeco/credentials';
import type { Principal } from '@keeco/contracts';
import {
  ConnectionsHost,
  ConnectionAuthService,
  EgressService,
  createOAuthPkceAuthMethod,
  type SqlConnectionCoreStore
} from '@keeco/connections';
import { feishuProviderDefinition } from '../../packages/plugins/src/modules/feishu/provider/provider.js';
import { createFeishuNativeCalendarConnector } from '../../packages/plugins/src/modules/feishu/provider/calendar.js';

/** Same actual service/auth/transaction contract on isolated SQLite and PostgreSQL.
 * OAuth exchange and user_info use isolated protocol data; no model is invoked. */
export async function assertFeishuLegacyMigrationContract(input: {
  core: SqlConnectionCoreStore;
  credentials: CredentialStore;
  principal: Extract<Principal, { kind: 'account' }>;
  resolveAccountId(
    tenantId: string,
    userId: string,
    reader?: CredentialReader
  ): Promise<string | null>;
  query(
    sql: string,
    params?: (string | number | null)[]
  ): Promise<{ rows: Record<string, unknown>[] }>;
  rejectIndexInsert(): Promise<void>;
  allowIndexInsert(): Promise<void>;
}) {
  const { core, credentials, principal, query } = input;
  const scope = principal.scope;
  const context = new Context();
  const egress = new EgressService(context);
  const hostFacts = {
    profile: 'web',
    platform: 'linux',
    arch: 'x64',
    publicIngress: true,
    loopbackCallback: false,
    keystore: 'server-kms',
    clis: {}
  } as const;
  const host = new ConnectionsHost(context, {
    coreStore: core,
    store: credentials,
    egress,
    hostFacts,
    resolveAccountId: input.resolveAccountId,
    authorization: {
      authorize: async () => ({
        effect: 'allow',
        decisionId: newEntityId(),
        policyVersion: 'isolated',
        expiresAt: null,
        obligations: []
      })
    }
  });
  const state = { subject: 'original-subject' };
  host.registry.provider({
    ...feishuProviderDefinition(),
    transport: {
      async prepare() {
        return {
          async send(request) {
            if (request.url === 'https://accounts.feishu.cn/oauth/v3/token') {
              const params = new URLSearchParams(await request.text());
              expect(params.get('grant_type')).toBe('authorization_code');
              expect(params.get('client_id')).toBe('cli_original');
              expect(params.get('client_secret')).toBe('isolated-original-app-secret');
              expect(params.get('code_verifier')).toBeTruthy();
              return Response.json({
                code: 0,
                access_token: 'isolated-renewed-token',
                token_type: 'Bearer',
                expires_in: 3600,
                scope: 'calendar:calendar:read'
              });
            }
            expect(request.url).toBe('https://open.feishu.cn/open-apis/authen/v1/user_info');
            expect(request.headers.get('authorization')).toBe('Bearer isolated-renewed-token');
            return Response.json({
              code: 0,
              data: {
                open_id: state.subject,
                tenant_key: 'original-tenant',
                name: 'Original owner'
              }
            });
          }
        };
      }
    }
  });
  host.registry.connector(createFeishuNativeCalendarConnector());
  host.registry.authMethod(createOAuthPkceAuthMethod());
  const auth = new ConnectionAuthService({
    store: core,
    credentials,
    registry: host.registry,
    hostFacts,
    egress
  });
  const make = async (clientId: string) => {
    const connectionId = newEntityId();
    const payload = {
      connectionId,
      connectorId: 'feishu-calendar',
      ownerAccountId: principal.accountId,
      visibility: 'personal',
      accountLabel: 'Original owner',
      grantedOperations: ['list-calendars'],
      status: 'active',
      authorizationMethod: 'oauth',
      connectedAt: '2026-10-20T00:00:00.000Z',
      credentialRevision: 3,
      credential: {
        clientId,
        clientSecret: 'isolated-original-app-secret',
        accessToken: 'isolated-original-token',
        refreshToken: 'isolated-original-refresh',
        expiresAt: 1792458000000,
        refreshExpiresAt: 1792544400000,
        subject: 'original-subject',
        tenant: 'original-tenant',
        label: 'Original owner',
        scopes: ['calendar:calendar:read'],
        tokenVersion: 'v3'
      }
    };
    await credentials.modifyRecord(
      scope.tenantId,
      credentialKey('connection', connectionId),
      () => payload
    );
    const sealed = (
      await query(
        "SELECT sealed_payload FROM credential_records WHERE tenant_id=? AND scope='connection' AND record_id=?",
        [scope.tenantId, connectionId]
      )
    ).rows[0]!.sealed_payload;
    return { connectionId, payload, sealed };
  };
  try {
    const first = await make('cli_original');
    await input.rejectIndexInsert();
    await expect(
      host.legacyMigration!.migrate(principal, first.connectionId)
    ).rejects.toBeDefined();
    for (const table of [
      'connection_provider_apps',
      'connection_external_accounts',
      'connection_legacy_migrations',
      'connections'
    ])
      expect((await query(`SELECT * FROM ${table}`)).rows).toEqual([]);
    expect(
      (await query("SELECT * FROM credential_records WHERE scope='provider-app'")).rows
    ).toEqual([]);
    expect(
      await credentials.readRecord(scope.tenantId, credentialKey('connection', first.connectionId))
    ).toEqual(first.payload);
    await input.allowIndexInsert();
    const migrated = await host.legacyMigration!.migrate(principal, first.connectionId);
    expect(migrated).toMatchObject({
      connectionId: first.connectionId,
      status: 'reauth_required',
      credentialRevision: 3,
      grantedScopes: [],
      enabledOperations: ['list-calendars']
    });
    const app = await core.appOf(migrated.providerAppId!);
    expect(app).toMatchObject({
      appType: 'personal',
      clientType: 'confidential',
      owner: { kind: 'account', id: principal.accountId }
    });
    expect(
      await credentials.readRecord(scope.tenantId, credentialKey('provider-app', app!.appId))
    ).toEqual({ clientSecret: 'isolated-original-app-secret' });
    // Register this test application's callback before renewing its migrated grant.
    await core.saveApp({
      ...app!,
      redirectUris: ['https://keeco.example/api/v1/connections/callback']
    });
    const begin = () =>
      auth.begin({
        providerId: 'feishu',
        appId: app!.appId,
        connectionId: first.connectionId,
        authMethod: 'oauth-pkce',
        principal,
        scope,
        initiatorKind: 'account',
        requestedScopes: ['calendar:calendar:read']
      });
    const complete = async (attempt: Awaited<ReturnType<typeof begin>>) => {
      if (attempt.step.kind !== 'open-url') throw new Error('Expected OAuth redirect');
      return auth.continue(attempt.attemptId, scope, {
        kind: 'callback',
        query: {
          code: 'isolated-renewal-code',
          state: new URL(attempt.step.url).searchParams.get('state')!
        }
      });
    };
    state.subject = 'another-subject';
    const wrong = await begin();
    await expect(complete(wrong)).rejects.toBeDefined();
    expect(await core.connectionOf(first.connectionId)).toMatchObject({
      status: 'reauth_required',
      externalAccountId: migrated.externalAccountId,
      credentialRevision: 3
    });
    expect(
      await credentials.readRecord(scope.tenantId, credentialKey('connection', first.connectionId))
    ).toEqual(first.payload);
    state.subject = 'original-subject';
    const right = await begin();
    expect((await complete(right)).completed).toBe(true);
    expect(await core.connectionOf(first.connectionId)).toMatchObject({
      status: 'active',
      credentialRevision: 4,
      externalAccountId: migrated.externalAccountId,
      enabledOperations: ['list-calendars'],
      grantedScopes: ['calendar:calendar:read']
    });
    expect(
      (
        await query(
          'SELECT source_sealed_payload FROM connection_legacy_migrations WHERE connection_id=?',
          [first.connectionId]
        )
      ).rows
    ).toEqual([{ source_sealed_payload: first.sealed }]);
    expect(await host.legacyMigration!.migrate(principal, first.connectionId)).toMatchObject({
      status: 'active',
      credentialRevision: 4
    });
    // Reuse the original app/subject without replacing its identity or secret.
    const second = await make('cli_original');
    expect(await host.legacyMigration!.migrate(principal, second.connectionId)).toMatchObject({
      providerAppId: app!.appId,
      externalAccountId: migrated.externalAccountId,
      status: 'reauth_required'
    });
    expect(await core.listApps({ providerId: 'feishu' })).toHaveLength(1);
    const third = await make('cli_original');
    const appKey = credentialKey('provider-app', app!.appId);
    const readRecord = credentials.readRecord.bind(credentials);
    const spy = vi
      .spyOn(credentials, 'readRecord')
      .mockImplementation(async (tenant, key, reader) => {
        const result = await readRecord(tenant, key, reader);
        if (reader && key === appKey) {
          spy.mockRestore();
          // PG has three pool slots: the migration holds its lock session and
          // its transaction, so this write still gets a connection.
          await credentials.modifyRecord(tenant, key, () => ({
            clientSecret: 'rotated-during-migration'
          }));
        }
        return result;
      });
    try {
      await expect(
        host.legacyMigration!.migrate(principal, third.connectionId)
      ).rejects.toMatchObject({ code: 'migration_conflict' });
      expect(await core.connectionOf(third.connectionId)).toBeNull();
      expect((await query('SELECT * FROM connection_legacy_migrations')).rows).toHaveLength(2);
      expect(await credentials.readRecord(scope.tenantId, appKey)).toEqual({
        clientSecret: 'rotated-during-migration'
      });
    } finally {
      spy.mockRestore();
    }
  } finally {
    await auth.close();
    await context.fiber.dispose();
  }
}

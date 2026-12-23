import { AsyncResource } from 'node:async_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { credentialKey } from '@keeco/credentials';
import {
  openSqliteAppStoreCatalog,
  openSqliteAppStoreCredentialReferences
} from '@keeco/plugin-platform/resources';
import {
  openSqliteConnectionCoreStore,
  ConnectionManagementGate,
  ConnectorRegistry
} from '@keeco/connections';
import { feishuAppDescription } from '@keeco/plugins/composition/bindings/calendar.installation';
import { FeishuCalendarSource } from '../../packages/plugins/dist/modules/feishu/calendar-source.js';
import type { Principal } from '@keeco/contracts';
import { feishuProviderDefinition } from '../../packages/plugins/dist/modules/feishu/provider/provider.js';
import { LocalPluginCredentialAuthority } from '../../apps/api/src/plugin-credential-authority.js';
import { ExternalAppData } from '../../apps/api/src/external-app-data.js';
import { openSqliteExternalAppDataStorage } from '../../apps/api/src/external-app-data-storage.js';
import { openTestLocalOwner } from './local-owner.js';
import { openSqliteCredentialStore } from './local-stores.js';

// Real identity/core/reference/crypto stores. Platform authentication is seeded
// protocol evidence here, not a successful live Feishu authorization.
export async function credentialConsumptionFixture() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-credential-consumption-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  const outside = new AsyncResource('independent-credential-revocation');
  const registry = new ConnectorRegistry();
  const withdraw = registry.provider(feishuProviderDefinition());
  try {
    const owners = await openTestLocalOwner(db);
    const local = await owners.ensure();
    const owner = { kind: 'local-owner' as const, id: local.ownerId };
    const principal: Extract<Principal, { kind: 'local-owner' }> = {
      kind: 'local-owner',
      ownerId: owner.id,
      deviceId: local.deviceId,
      scope: { tenantId: local.tenantId, userId: local.userId },
      proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: new Date().toISOString() }
    };
    const core = await openSqliteConnectionCoreStore(db);
    const catalog = await openSqliteAppStoreCatalog(db);
    await new FeishuCalendarSource(catalog).ensure(owner);
    const item = (await catalog.reserveSource(owner, feishuAppDescription())).item;
    const references = await openSqliteAppStoreCredentialReferences(db);
    const box = new SecretsBox({ masterKey: generateMasterKey() });
    let beforeCommit: (() => Promise<void>) | undefined;
    const credentials = await openSqliteCredentialStore(db, async () => {
      const change = beforeCommit;
      beforeCommit = undefined;
      if (change) await outside.runInAsyncScope(change);
      return box;
    });
    const management = new ConnectionManagementGate({
      store: core,
      registry,
      authorization: {
        async authorize(request) {
          expect(request.principal).toEqual(principal);
          return {
            effect: 'allow',
            decisionId: newEntityId(),
            policyVersion: 'isolated',
            expiresAt: null,
            obligations: []
          };
        }
      }
    });
    const authority = new LocalPluginCredentialAuthority(
      Object.assign(
        {
          store: references,
          credentials,
          core,
          catalog,
          registry,
          management,
          principal: async () => {
            const current = await owners.current();
            return current?.ownerId === local.ownerId && current.deviceId === local.deviceId
              ? principal
              : null;
          }
        },
        { database: db }
      )
    );
    const app = await core.saveApp({
      providerId: 'feishu',
      appType: 'personal',
      clientType: 'confidential',
      clientId: 'cli_isolated',
      tenantId: local.tenantId,
      owner,
      redirectUris: []
    });
    const account = await core.upsertExternalAccount({
      providerId: 'feishu',
      providerAppId: app.appId,
      subject: 'ou_isolated',
      tenantKey: 'isolated-tenant',
      label: 'Isolated user'
    });
    const connection = await core.insertConnection({
      connectionId: newEntityId(),
      tenantId: local.tenantId,
      userId: local.userId,
      providerId: 'feishu',
      providerAppId: app.appId,
      externalAccountId: account.id,
      authMethod: 'oauth-pkce',
      grantedScopes: ['calendar:calendar:read'],
      enabledOperations: [],
      status: 'active',
      credentialRevision: 1,
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    });
    await credentials.modifyRecord(
      local.tenantId,
      credentialKey('connection', connection.connectionId),
      () => ({ token: 'isolated-platform-credential' })
    );
    const issued = await authority.issue(principal, item.id, connection.connectionId);
    const use = { itemId: item.id, configurationKey: 'credential', secretRef: issued.secretRef };
    const consume = <T>(task: () => Promise<T>) => authority.consume(owner, use, task);
    const binding = {
      owner,
      tenantId: local.tenantId,
      installationId: newEntityId(),
      providerAppId: app.appId,
      externalAccountId: account.id
    };
    const data = new ExternalAppData(
      credentials,
      await openSqliteExternalAppDataStorage(db),
      async (_binding, _action, _scope, reader) => {
        if (!reader) await authority.resolve(owner, use);
      },
      (_binding, _action, _scope, reader, task) =>
        reader
          ? task()
          : consume(async () => {
              await authority.resolve(owner, use);
              return task();
            })
    );
    const key = credentialKey('external-app-data-key', binding.installationId);
    return {
      db,
      owner,
      local,
      core,
      catalog,
      item,
      app,
      account,
      connection,
      references,
      credentials,
      authority,
      principal,
      use,
      binding,
      data,
      key,
      consume,
      withdraw,
      beforeCommit(change: () => Promise<void>) {
        beforeCommit = change;
      },
      async close() {
        withdraw();
        outside.emitDestroy();
        await db.close();
        await rm(root, { recursive: true, force: true });
      }
    };
  } catch (error) {
    withdraw();
    outside.emitDestroy();
    await db.close();
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

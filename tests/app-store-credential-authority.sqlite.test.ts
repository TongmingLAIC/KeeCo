import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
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
import { httpAppDescription } from './fixtures/retired-http-application.js';
import { feishuAppDescription } from '../packages/plugins/dist/modules/feishu/calendar-releases.js';
import { feishuProviderDefinition } from '../packages/plugins/dist/modules/feishu/provider/provider.js';
import type { Principal, AppStoreOwner } from '@keeco/contracts';
import { LocalPluginCredentialAuthority } from '../apps/api/src/plugin-credential-authority.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

it('fixes Feishu user/app identities to their original owned app and account without decrypting', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-feishu-reference-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  const owner = { kind: 'local-owner' as const, id: newEntityId() };
  const principal: Extract<Principal, { kind: 'local-owner' }> = {
    kind: 'local-owner',
    ownerId: owner.id,
    deviceId: newEntityId(),
    scope: { tenantId: newEntityId(), userId: newEntityId() },
    proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: new Date().toISOString() }
  };
  const core = await openSqliteConnectionCoreStore(db);
  const catalog = await openSqliteAppStoreCatalog(db);
  const source = feishuAppDescription();
  const reserved = await catalog.reserveSource(owner, source);
  const item = reserved.item;
  const http = (await catalog.reserveSource(owner, httpAppDescription())).item;
  const references = await openSqliteAppStoreCredentialReferences(db);
  const box = new SecretsBox({ masterKey: generateMasterKey() });
  const credentials = await openSqliteCredentialStore(db, box);
  const registry = new ConnectorRegistry();
  let withdraw = registry.provider(feishuProviderDefinition());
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
  let current = true;
  const refresh = vi.fn(async () => null);
  const authority = new LocalPluginCredentialAuthority(
    Object.assign(
      {
        store: references,
        credentials,
        core,
        catalog,
        management,
        refresh,
        principal: async (requested: AppStoreOwner) =>
          current && requested.kind === owner.kind && requested.id === owner.id ? principal : null
      },
      { registry }
    )
  );
  try {
    const app = await core.saveApp({
      providerId: 'feishu',
      appType: 'personal',
      clientType: 'confidential',
      clientId: 'cli_isolated',
      tenantId: principal.scope.tenantId,
      owner,
      redirectUris: []
    });
    const user = await core.upsertExternalAccount({
      providerId: 'feishu',
      providerAppId: app.appId,
      subject: 'ou_isolated',
      tenantKey: 'external-tenant',
      label: 'Isolated user'
    });
    const appAccount = await core.upsertExternalAccount({
      providerId: 'feishu',
      providerAppId: app.appId,
      subject: 'app:cli_isolated',
      tenantKey: 'external-tenant',
      label: 'Isolated app'
    });
    const expiry = new Date(Date.now() + 60_000).toISOString();
    const create = async (externalAccountId: string, authMethod: string) => {
      const connection = await core.insertConnection({
        connectionId: newEntityId(),
        ...principal.scope,
        providerId: 'feishu',
        providerAppId: app.appId,
        externalAccountId,
        authMethod,
        grantedScopes: ['tenant:tenant:readonly', 'calendar:calendar:read'],
        enabledOperations: [],
        status: 'active',
        credentialRevision: 1,
        expiresAt: expiry
      });
      await credentials.modifyRecord(
        principal.scope.tenantId,
        credentialKey('connection', connection.connectionId),
        () => ({ token: 'isolated-feishu-secret' })
      );
      return connection;
    };
    const userConnection = await create(user.id, 'oauth-pkce');
    const appConnection = await create(appAccount.id, 'client-credentials');
    const another = await core.upsertExternalAccount({
      providerId: 'feishu',
      providerAppId: app.appId,
      subject: 'ou_another',
      tenantKey: 'external-tenant',
      label: 'Another user'
    });
    const manualAccount = await core.upsertExternalAccount({
      providerId: 'feishu',
      providerAppId: app.appId,
      subject: 'ou_manual',
      tenantKey: 'external-tenant',
      label: 'Manual user'
    });
    const manual = await create(manualAccount.id, 'secret-input');
    const reads = vi.spyOn(credentials, 'readRecord'),
      decrypt = vi.spyOn(box, 'decrypt');
    const ref = await authority.issue(principal, item.id, userConnection.connectionId);
    const use = { itemId: item.id, configurationKey: 'credential', secretRef: ref.secretRef };
    expect(await authority.resolve(owner, use)).toMatchObject({
      externalIdentity: {
        providerId: 'feishu',
        providerAppId: app.appId,
        externalAccountId: user.id,
        identityKind: 'user'
      }
    });
    const appRef = await authority.issue(principal, item.id, appConnection.connectionId);
    const appUse = { ...use, secretRef: appRef.secretRef };
    expect(await authority.resolve(owner, appUse)).toMatchObject({
      externalIdentity: { identityKind: 'app' }
    });
    expect(
      (await authority.list(principal, item.id)).find(
        (row) => row.externalAuthorizationId === manual.connectionId
      )?.available
    ).toBe(false);
    await expect(authority.issue(principal, item.id, manual.connectionId)).rejects.toThrow();
    await expect(
      authority.issue(principal, http.id, userConnection.connectionId)
    ).rejects.toThrow();
    await core.updateConnection(userConnection.connectionId, { externalAccountId: another.id });
    await expect(authority.resolve(owner, use)).rejects.toThrow();
    expect(
      (await authority.optionsFor(principal, item.id, 'credential', ref.secretRef)).selected
        ?.available
    ).toBe(false);
    await core.updateConnection(userConnection.connectionId, { externalAccountId: user.id });
    await core.updateConnection(appConnection.connectionId, { externalAccountId: another.id });
    await expect(authority.resolve(owner, appUse)).rejects.toThrow();
    await core.updateConnection(appConnection.connectionId, { externalAccountId: appAccount.id });
    for (const [field, bad, good] of [
      ['owner_id', newEntityId(), owner.id],
      ['status', 'retired', 'active'],
      ['client_id', 'cli_changed', app.clientId]
    ]) {
      await db.query(`UPDATE connection_provider_apps SET ${field}=? WHERE id=?`, [
        bad!,
        app.appId
      ]);
      await expect(authority.resolve(owner, appUse)).rejects.toThrow();
      await db.query(`UPDATE connection_provider_apps SET ${field}=? WHERE id=?`, [
        good!,
        app.appId
      ]);
    }
    await core.updateConnection(userConnection.connectionId, { expiresAt: null });
    await expect(authority.resolve(owner, use)).rejects.toThrow();
    const expired = new Date(Date.now() - 1_000).toISOString();
    await core.updateConnection(userConnection.connectionId, { expiresAt: expired });
    await core.updateConnection(appConnection.connectionId, { expiresAt: expired });
    // Both have a provider refresh hook. Only the application already has
    // the lifecycle scope for its method. Listing cannot open either grant.
    const options = await authority.optionsFor(principal, item.id, 'credential', ref.secretRef);
    expect(options.selected?.available).toBe(false);
    expect(
      options.options.find((row) => row.externalAuthorizationId === appConnection.connectionId)
    ).toMatchObject({ available: true });
    await expect(authority.resolve(owner, use)).rejects.toThrow();
    expect(await authority.authorization(principal, use)).toMatchObject({
      connectionId: userConnection.connectionId,
      expiresAt: expired
    });
    expect(refresh).not.toHaveBeenCalled();
    await core.updateConnection(userConnection.connectionId, { expiresAt: expiry });
    await core.updateConnection(appConnection.connectionId, { expiresAt: expiry });
    withdraw();
    await expect(authority.resolve(owner, use)).rejects.toThrow();
    withdraw = registry.provider(feishuProviderDefinition());
    expect(await authority.resolve(owner, use)).toMatchObject({
      recordId: userConnection.connectionId
    });
    current = false;
    await expect(authority.resolve(owner, use)).rejects.toThrow();
    current = true;
    await authority.revoke(principal, ref.secretRef, item.id);
    await expect(authority.resolve(owner, use)).rejects.toThrow();
    expect(reads).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
  } finally {
    withdraw();
    vi.restoreAllMocks();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

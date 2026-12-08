import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { assertRevocationContract } from './helpers/connection-revocation-contract.js';
import {
  assertAuthCommitContract,
  assertAppLessAuthCommitContract
} from './helpers/connection-auth-commit-contract.js';
import { assertRefreshContract } from './helpers/connection-refresh-contract.js';
import { assertExternalAccountBinding } from './helpers/connection-external-account-contract.js';
import { createPool, migrate, postgresIsolatedEngine } from '@keeco/storage';
import { SqlConnectionCoreStore, type ProviderAppOwner } from '@keeco/connections';
import { SqlCredentialStore, credentialKey } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

/**
 * 连接核心存储（PG 端）跑与 SQLite 端相同的行为断言（§4.4/§5）：
 * 两端同语义，秘密本体永不落库。隔离 schema，绝不碰日常库。个人应用
 * 所有者（2026-10-30 计划）在第二个测试里验证 0335→0336 分阶段升级与
 * 三类隔离键。配置路径可经 KEECO_TEST_DATABASE_CONFIG 指向独立临时库
 * （监督者的 pg-isolated-runner.mjs 用法），默认仍是本仓库测试配置。
 */
const TEST_DATABASE_CONFIG = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const test = existsSync(TEST_DATABASE_CONFIG) ? it : it.skip;

test('PostgreSQL connections core store matches the SQLite contract', async () => {
  const config = await loadConfig(TEST_DATABASE_CONFIG);
  if (!config.database) throw new Error('Isolated test database required');
  const schema = `connections_core_${randomBytes(6).toString('hex')}`;
  const pool = createPool(boundedTestDatabase(config.database, schema), () => {});
  try {
    await migrate(pool, resolve('migrations'), schema);
    const store = new SqlConnectionCoreStore(postgresIsolatedEngine(pool));
    await assertExternalAccountBinding(
      store,
      async (id) =>
        (
          await pool.query(`SELECT * FROM "${schema}".connection_external_accounts WHERE id=$1`, [
            id
          ])
        ).rows[0]!
    );
    await assertRevocationContract(store);
    const credentials = new SqlCredentialStore(
      postgresIsolatedEngine(pool),
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const key = credentialKey('connection', newEntityId());
    await credentials.modifyRecord('revocation-tenant', key, () => ({ token: 'isolated' }));
    expect(await credentials.deleteRecordIf('revocation-tenant', key, () => false)).toBe(false);
    expect(await credentials.readRecord('revocation-tenant', key)).toEqual({ token: 'isolated' });
    // A concurrent writer may win the CAS; either ordering preserves its new value.
    let writing!: Promise<unknown>;
    await credentials.deleteRecordIf('revocation-tenant', key, () => {
      writing = credentials.modifyRecord('revocation-tenant', key, () => ({
        token: 'replacement'
      }));
      return true;
    });
    await writing;
    expect(await credentials.readRecord('revocation-tenant', key)).toEqual({
      token: 'replacement'
    });
    expect(await credentials.deleteRecordIf('revocation-tenant', key, () => true)).toBe(true);
    expect(await credentials.deleteRecordIf('revocation-tenant', key, () => true)).toBe(true);
    const parallel = pool.options.max ?? 10;
    const cleanupKeys = Array.from({ length: parallel }, () =>
      credentialKey('connection', newEntityId())
    );
    for (const cleanupKey of cleanupKeys)
      await credentials.modifyRecord('revocation-tenant', cleanupKey, () => ({ token: 'cleanup' }));
    let entered = 0;
    let release!: () => void;
    const allEntered = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cleaned = await Promise.allSettled(
      cleanupKeys.map((cleanupKey) =>
        credentials.deleteRecordIf('revocation-tenant', cleanupKey, async () => {
          if (++entered === parallel) release();
          await allEntered;
          // The real revocation guard queries its lease using this same pool.
          await pool.query('SELECT 1');
          return true;
        })
      )
    );
    expect(cleaned).toEqual(cleanupKeys.map(() => ({ status: 'fulfilled', value: true })));
    const connIds = [newEntityId(), newEntityId(), newEntityId()] as const;
    const attemptIds = [newEntityId(), newEntityId()] as const;

    // 提供方应用：幂等登记、租户作用域、秘密只落引用。
    const conf = await store.saveApp({
      providerId: 'github',
      appType: 'enterprise',
      clientType: 'confidential',
      clientId: 'conf-1',
      tenantId: 'tenant-1',
      redirectUris: ['https://app.example/cb']
    });
    expect(conf.appId).toMatch(/^[0-9a-f]{8}-/);
    expect(conf.secretRef).toBe(`provider-app/${conf.appId}`);
    const confAgain = await store.saveApp({
      providerId: 'github',
      appType: 'enterprise',
      clientType: 'confidential',
      clientId: 'conf-1',
      tenantId: 'tenant-1',
      redirectUris: ['https://app.example/cb-2']
    });
    expect(confAgain.appId).toBe(conf.appId);
    expect(confAgain.redirectUris).toEqual(['https://app.example/cb-2']);

    const platformApp = await store.saveApp({
      providerId: 'github',
      appType: 'product',
      clientType: 'public',
      clientId: 'pub-1',
      tenantId: null,
      redirectUris: []
    });
    expect(platformApp.secretRef).toBeNull();
    const tenantSameClient = await store.saveApp({
      providerId: 'github',
      appType: 'enterprise',
      clientType: 'public',
      clientId: 'pub-1',
      tenantId: 'tenant-1',
      redirectUris: []
    });
    expect(tenantSameClient.appId).not.toBe(platformApp.appId);

    const listed = await store.listApps({ providerId: 'github', tenantId: 'tenant-1' });
    expect(listed.filter((app) => app.clientId === 'conf-1')).toHaveLength(1);
    expect(await store.appOf(platformApp.appId)).toMatchObject({ clientId: 'pub-1' });
    expect(await store.appOf('app-none')).toBeNull();

    // 外部账号按 (应用, subject) 去重。
    const accountFirst = await store.upsertExternalAccount({
      providerId: 'github',
      providerAppId: conf.appId,
      subject: 'octocat-1',
      tenantKey: null,
      label: 'Octocat'
    });
    const accountAgain = await store.upsertExternalAccount({
      providerId: 'github',
      providerAppId: conf.appId,
      subject: 'octocat-1',
      tenantKey: null,
      label: '改名之后'
    });
    expect(accountAgain.id).toBe(accountFirst.id);
    expect(accountAgain.label).toBe('改名之后');

    // 连接索引：归属过滤、唯一活动约束、补丁更新。
    const connection = await store.insertConnection({
      connectionId: connIds[0],
      tenantId: 'tenant-1',
      userId: 'user-1',
      providerId: 'github',
      providerAppId: conf.appId,
      externalAccountId: accountFirst.id,
      authMethod: 'device-code',
      grantedScopes: ['repo'],
      enabledOperations: [],
      status: 'active',
      credentialRevision: 1,
      expiresAt: null
    });
    expect(connection.status).toBe('active');
    expect(
      (await store.listConnections('tenant-1', 'user-1', { providerId: 'github' })).map(
        (row) => row.connectionId
      )
    ).toContain(connIds[0]);
    expect(await store.listConnections('tenant-1', 'user-2')).toEqual([]);

    const revoked = await store.updateConnection(connIds[0], {
      status: 'revoked',
      credentialRevision: 2
    });
    expect(revoked.status).toBe('revoked');
    await store.insertConnection({
      connectionId: connIds[1],
      tenantId: 'tenant-1',
      userId: 'user-1',
      providerId: 'github',
      providerAppId: conf.appId,
      externalAccountId: accountFirst.id,
      authMethod: 'device-code',
      grantedScopes: [],
      enabledOperations: [],
      status: 'active',
      credentialRevision: 1,
      expiresAt: null
    });
    await expect(
      store.insertConnection({
        connectionId: connIds[2],
        tenantId: 'tenant-1',
        userId: 'user-1',
        providerId: 'github',
        providerAppId: conf.appId,
        externalAccountId: accountFirst.id,
        authMethod: 'device-code',
        grantedScopes: [],
        enabledOperations: [],
        status: 'active',
        credentialRevision: 1,
        expiresAt: null
      })
    ).rejects.toThrow(/connections_one_active|duplicate key|unique/i);

    // 授权尝试：状态步骤、state 散列只匹配 pending、租约 CAS。
    await store.insertAttempt({
      attemptId: attemptIds[0],
      tenantId: 'tenant-1',
      userId: 'user-1',
      initiatorKind: 'account',
      providerId: 'github',
      providerAppId: conf.appId,
      authMethod: 'device-code',
      connectionId: null,
      requestedScopes: ['repo'],
      stateHash: 'hash-pg-1',
      returnTo: { kind: 'settings' },
      status: 'pending',
      failureCode: null,
      lastStep: {
        kind: 'show-code',
        userCode: 'ABCD',
        verificationUri: 'https://gh/device',
        intervalSec: 5,
        expiresAt: '2026-10-30T01:00:00Z'
      },
      leaseOwner: null,
      leaseUntil: null,
      expiresAt: null
    });
    const attempt = await store.attemptOf(attemptIds[0]);
    expect(attempt?.lastStep).toMatchObject({ kind: 'show-code', userCode: 'ABCD' });
    expect(attempt?.returnTo).toEqual({ kind: 'settings' });
    expect((await store.findPendingAttemptByState('hash-pg-1'))?.attemptId).toBe(attemptIds[0]);
    await store.updateAttempt(attemptIds[0], { status: 'completed' });
    expect(await store.findPendingAttemptByState('hash-pg-1')).toBeNull();

    const future = new Date(Date.now() + 60_000).toISOString();
    expect(await store.tryAcquireAttemptLease(attemptIds[0], 'owner-a', future)).toBe(false);
    await store.insertAttempt({
      attemptId: attemptIds[1],
      tenantId: 'tenant-1',
      userId: 'user-1',
      initiatorKind: 'account',
      providerId: 'github',
      providerAppId: conf.appId,
      authMethod: 'device-code',
      connectionId: null,
      requestedScopes: [],
      stateHash: null,
      returnTo: null,
      status: 'pending',
      failureCode: null,
      lastStep: null,
      leaseOwner: null,
      leaseUntil: null,
      expiresAt: null
    });
    expect(await store.tryAcquireAttemptLease(attemptIds[1], 'owner-a', future)).toBe(true);
    expect(await store.tryAcquireAttemptLease(attemptIds[1], 'owner-b', future)).toBe(false);
    expect(await store.tryAcquireAttemptLease(attemptIds[1], 'owner-a', future)).toBe(true);
    await store.updateAttempt(attemptIds[1], {
      leaseUntil: new Date(Date.now() - 60_000).toISOString()
    });
    expect(await store.tryAcquireAttemptLease(attemptIds[1], 'owner-b', future)).toBe(true);

    await store.updateAttempt(attemptIds[0], { status: 'cancelled' });
    const recovered = await new SqlConnectionCoreStore(
      postgresIsolatedEngine(pool)
    ).listPendingAttempts();
    expect(recovered.map((row) => row.attemptId)).toEqual([attemptIds[1]]);

    const expired = await store.markExpiredAttempts(new Date().toISOString());
    expect(expired).toBeGreaterThanOrEqual(0);

    // 偏好读写。
    await store.setPreference({
      tenantId: 'tenant-1',
      userId: 'user-1',
      level: 'session',
      refId: 'session-9',
      connectorId: 'github-repos',
      connectionId: connIds[1]
    });
    expect(
      await store.preferenceOf({
        tenantId: 'tenant-1',
        userId: 'user-1',
        level: 'session',
        refId: 'session-9',
        connectorId: 'github-repos'
      })
    ).toMatchObject({ connectionId: connIds[1] });
    expect(
      await store.preferenceOf({
        tenantId: 'tenant-1',
        userId: 'user-1',
        level: 'global',
        refId: 'global',
        connectorId: 'github-repos'
      })
    ).toBeNull();
    await assertAuthCommitContract(store, credentials);
    await assertAppLessAuthCommitContract(store, credentials);
    await assertRefreshContract(store, credentials);
  } finally {
    await dropTestSchema(pool, schema);
    await pool.end();
  }
}, 120_000);

test('PostgreSQL personal provider app owners: 0336 migration and class isolation', async () => {
  const config = await loadConfig(TEST_DATABASE_CONFIG);
  if (!config.database) throw new Error('Isolated test database required');
  const schema = `connections_owner_${randomBytes(6).toString('hex')}`;
  const pool = createPool(boundedTestDatabase(config.database, schema), () => {});
  try {
    // 分阶段升级：先停在 0335（v1 表结构 + 表级唯一约束），落进历史数据，
    // 再跑完整迁移让 0336 追加所有者列——验证升级本身不因旧行失败。
    await migrate(pool, resolve('migrations'), schema, { throughVersion: '0335' });
    await pool.query(
      `INSERT INTO connection_provider_apps
        (id, provider_id, app_type, client_type, tenant_id, tenant_scope, client_id,
         secret_ref, redirect_uris, status, created_at, updated_at)
       VALUES
        ($1,'feishu','personal','public','tenant-legacy','tenant-legacy','legacy-p',
         'provider-app/legacy','[]'::jsonb,'active',now(),now()),
        ($2,'feishu','product','public','tenant-a','tenant-a','legacy-shared',
         NULL,'[]'::jsonb,'active',now(),now()),
        ($3,'feishu','product','public','tenant-b','tenant-b','legacy-shared',
         NULL,'[]'::jsonb,'active',now(),now())`,
      [newEntityId(), newEntityId(), newEntityId()]
    );
    await migrate(pool, resolve('migrations'), schema);
    const store = new SqlConnectionCoreStore(postgresIsolatedEngine(pool));
    const ownerA: ProviderAppOwner = { kind: 'account', id: newEntityId() };
    const ownerB: ProviderAppOwner = { kind: 'local-owner', id: newEntityId() };

    // 0336：0335 的表级唯一约束按列集合找到并删除（不猜自动命名），三个
    // 类别隔离的部分唯一索引就位。
    const uniqueConstraints = (
      await pool.query(
        `SELECT c.conname FROM pg_constraint c
         WHERE c.conrelid = $1::regclass AND c.contype = 'u'`,
        [`${schema}.connection_provider_apps`]
      )
    ).rows.map((row) => String(row['conname']));
    expect(uniqueConstraints).toHaveLength(0);
    const indexes = (
      await pool.query(
        `SELECT indexname FROM pg_indexes
         WHERE schemaname=$1 AND tablename='connection_provider_apps'`,
        [schema]
      )
    ).rows.map((row) => String(row['indexname']));
    for (const name of [
      'connection_provider_apps_product_ident',
      'connection_provider_apps_enterprise_ident',
      'connection_provider_apps_personal_ident'
    ]) {
      expect(indexes).toContain(name);
    }

    // 历史无主 personal 与异常 tenant 化 product（同 provider/clientId 跨
    // 租户两行，0335 旧键下合法）升级后必须原样保留，不被认领或删除。
    const legacyPersonal = await store.listApps({
      providerId: 'feishu',
      tenantId: 'tenant-legacy'
    });
    expect(legacyPersonal).toHaveLength(1);
    expect(legacyPersonal[0]!.owner).toBeNull();
    expect(legacyPersonal[0]!.clientId).toBe('legacy-p');
    for (const tenant of ['tenant-a', 'tenant-b']) {
      const anomalous = await store.listApps({ providerId: 'feishu', tenantId: tenant });
      expect(anomalous).toHaveLength(1);
      expect(anomalous[0]!).toMatchObject({
        appType: 'product',
        clientId: 'legacy-shared',
        owner: null
      });
    }
    // 异常 product 行不构成当前有效产品：合法全局产品与它们同 clientId
    // 也能登记，且互不覆盖。
    const legitimate = await store.saveApp({
      providerId: 'feishu',
      appType: 'product',
      clientType: 'public',
      clientId: 'legacy-shared',
      tenantId: null,
      redirectUris: []
    });
    expect(legitimate.tenantId).toBeNull();
    expect(
      (await store.listApps({ providerId: 'feishu', tenantId: null })).map((app) => app.appId)
    ).toEqual([legitimate.appId]);

    // personal 无 owner / 坏 owner / 非 personal 带 owner 一律拒绝。
    await expect(
      store.saveApp({
        providerId: 'feishu',
        appType: 'personal',
        clientType: 'public',
        clientId: 'p-bad',
        tenantId: 'tenant-1',
        redirectUris: []
      })
    ).rejects.toMatchObject({ code: 'connection_core_invalid' });
    await expect(
      store.saveApp({
        providerId: 'feishu',
        appType: 'personal',
        clientType: 'public',
        clientId: 'p-bad',
        tenantId: 'tenant-1',
        redirectUris: [],
        owner: { kind: 'account', id: 'not-a-uuid' }
      })
    ).rejects.toMatchObject({ code: 'connection_core_invalid' });
    await expect(
      store.saveApp({
        providerId: 'feishu',
        appType: 'enterprise',
        clientType: 'public',
        clientId: 'p-bad',
        tenantId: 'tenant-1',
        redirectUris: [],
        owner: ownerA
      })
    ).rejects.toMatchObject({ code: 'connection_core_invalid' });
    // product 新写必须全局；enterprise 新写必须锚定非空租户。
    await expect(
      store.saveApp({
        providerId: 'feishu',
        appType: 'product',
        clientType: 'public',
        clientId: 'p-bad',
        tenantId: 'tenant-1',
        redirectUris: []
      })
    ).rejects.toMatchObject({ code: 'connection_core_invalid' });
    await expect(
      store.saveApp({
        providerId: 'feishu',
        appType: 'enterprise',
        clientType: 'public',
        clientId: 'p-bad',
        tenantId: null,
        redirectUris: []
      })
    ).rejects.toMatchObject({ code: 'connection_core_invalid' });

    // 归属锚定 + 跨租户稳定 appId + 凭据分区保留首次 tenant。
    const first = await store.saveApp({
      providerId: 'feishu',
      appType: 'personal',
      clientType: 'confidential',
      clientId: 'p-1',
      tenantId: 'tenant-1',
      redirectUris: ['https://app.example/cb'],
      owner: ownerA
    });
    expect(first.owner).toEqual(ownerA);
    expect(first.secretRef).toBe(`provider-app/${first.appId}`);
    const again = await store.saveApp({
      providerId: 'feishu',
      appType: 'personal',
      clientType: 'confidential',
      clientId: 'p-1',
      tenantId: 'tenant-2',
      redirectUris: ['https://app.example/cb-2'],
      owner: ownerA
    });
    expect(again.appId).toBe(first.appId);
    expect(again.tenantId).toBe('tenant-1');
    expect(again.secretRef).toBe(`provider-app/${first.appId}`);

    // 同租户同 clientId 不同 owner：互不覆盖；三类应用同 clientId 并存。
    const otherOwner = await store.saveApp({
      providerId: 'feishu',
      appType: 'personal',
      clientType: 'public',
      clientId: 'p-1',
      tenantId: 'tenant-1',
      redirectUris: [],
      owner: ownerB
    });
    expect(otherOwner.appId).not.toBe(first.appId);
    const enterprise = await store.saveApp({
      providerId: 'feishu',
      appType: 'enterprise',
      clientType: 'public',
      clientId: 'p-1',
      tenantId: 'tenant-1',
      redirectUris: []
    });
    const product = await store.saveApp({
      providerId: 'feishu',
      appType: 'product',
      clientType: 'public',
      clientId: 'p-1',
      tenantId: null,
      redirectUris: []
    });
    expect(new Set([first.appId, otherOwner.appId, enterprise.appId, product.appId]).size).toBe(4);

    // owner 过滤是交集；无主历史行不匹配任何 owner，也不被删除。
    const mine = await store.listApps({
      providerId: 'feishu',
      tenantId: 'tenant-1',
      owner: ownerA
    });
    expect(mine.map((app) => app.appId)).toEqual([first.appId]);
    const legacy = await store.listApps({ providerId: 'feishu', tenantId: 'tenant-legacy' });
    expect(legacy).toHaveLength(1);
    expect(legacy[0]!.owner).toBeNull();

    // 并发保存同一 app：部分唯一索引拒绝后来者，收敛到同一权威 appId。
    const ownerC: ProviderAppOwner = { kind: 'account', id: newEntityId() };
    const saves = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        store.saveApp({
          providerId: 'feishu',
          appType: 'personal',
          clientType: 'public',
          clientId: 'p-race',
          tenantId: 'tenant-race',
          redirectUris: [`https://app.example/cb-${index}`],
          owner: ownerC
        })
      )
    );
    expect(new Set(saves.map((record) => record.appId)).size).toBe(1);
    expect(
      (await store.listApps({ providerId: 'feishu', owner: ownerC })).filter(
        (app) => app.clientId === 'p-race'
      )
    ).toHaveLength(1);
  } finally {
    await dropTestSchema(pool, schema);
    await pool.end();
  }
}, 120_000);

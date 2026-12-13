import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  openSqliteConnectionCoreStore,
  ConnectionAuthService,
  ConnectorRegistry,
  EgressService,
  createSecretInputAuthMethod
} from '@keeco/connections';
import { credentialKey } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { assertLegacyMigrationContract } from './helpers/connection-legacy-migration-contract.js';
import { httpRequestProviderDefinition } from './helpers/http-request-connector.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

it('SQLite legacy migration atomically retains ciphertext, identity, restricted operations and an idempotent receipt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-legacy-migration-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    const core = await openSqliteConnectionCoreStore(db);
    const credentials = await openSqliteCredentialStore(
      db,
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const migrated = await assertLegacyMigrationContract({
      core,
      credentials,
      query: (sql, params = []) => db.query(sql, params),
      rejectIndexInsert: async () => {
        await db.query(
          "CREATE TRIGGER reject_migration BEFORE INSERT ON connections BEGIN SELECT RAISE(ABORT, 'isolated_failure'); END",
          []
        );
      },
      allowIndexInsert: async () => {
        await db.query('DROP TRIGGER reject_migration', []);
      }
    });
    const context = new Context();
    const registry = new ConnectorRegistry();
    registry.provider(httpRequestProviderDefinition());
    registry.authMethod(createSecretInputAuthMethod());
    const auth = new ConnectionAuthService({
      registry,
      credentials,
      store: core,
      egress: new EgressService(context),
      hostFacts: {
        profile: 'desktop',
        platform: 'darwin',
        arch: 'arm64',
        publicIngress: false,
        loopbackCallback: true,
        keystore: 'keychain',
        clis: {}
      }
    });
    try {
      const attempt = await auth.begin({
        providerId: 'http-request',
        connectionId: migrated.connectionId,
        scope: migrated.scope,
        initiatorKind: 'local-owner',
        requestedScopes: ['http.request'],
        principal: {
          kind: 'local-owner',
          ownerId: migrated.ownerId,
          deviceId: newEntityId(),
          scope: migrated.scope,
          proof: { kind: 'loopback', channel: 'loopback', verifiedAt: new Date().toISOString() }
        }
      });
      const completed = await auth.continue(attempt.attemptId, migrated.scope, {
        kind: 'secrets',
        values: { token: 'isolated-renewed-secret', audience: 'https://service.example' }
      });
      expect(completed.completed).toBe(true);
      expect(await core.connectionOf(migrated.connectionId)).toMatchObject({
        connectionId: migrated.connectionId,
        status: 'active',
        credentialRevision: 4,
        grantedScopes: ['http.request'],
        enabledOperations: ['get']
      });
      expect(
        await credentials.readRecord(
          migrated.scope.tenantId,
          credentialKey('connection', migrated.connectionId)
        )
      ).toMatchObject({ kind: 'bearer', token: 'isolated-renewed-secret' });
      expect(
        (
          await db.query(
            'SELECT source_sealed_payload FROM connection_legacy_migrations WHERE connection_id=?',
            [migrated.connectionId]
          )
        ).rows[0]?.source_sealed_payload
      ).toBe(migrated.originalSealed);
      await expect(
        core.migrateLegacyConnection(
          { ...migrated.scope, connectionId: migrated.connectionId },
          async () => {
            throw new Error('Do not reinterpret the new credential as a legacy record');
          }
        )
      ).resolves.toMatchObject({ status: 'active', credentialRevision: 4 });
    } finally {
      await auth.close();
      await context.fiber.dispose();
    }
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

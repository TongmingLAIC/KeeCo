import { postgresEngine } from '@keeco/storage';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { SqlAuthorizationAuditStore } from '@keeco/identity';
import { SqlAgentPlatformStore } from '@keeco/agent-platform';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import { serviceLicenseContract, licenseFixture } from './helpers/agent-service-license.js';
import { serviceLicenseDelegationContract } from './helpers/agent-service-license-delegation.js';
describe.skipIf(!existsSync('.local/test-database.yaml'))(
  'service licenses in isolated PostgreSQL',
  () => {
    async function world() {
      const config = await loadConfig('.local/test-database.yaml');
      if (!config.database) throw new Error('Isolated database required');
      const schema = `service_license_${randomBytes(6).toString('hex')}`;
      const database = boundedTestDatabase(config.database, schema);
      const pool = createPool(database, () => {}),
        reader = createPool(database, () => {});
      await migrate(pool, resolve('migrations'), schema);
      return {
        pool,
        store: new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
          personalDataOwner: 'accountId'
        }),
        audit: new SqlAuthorizationAuditStore(postgresEngine(pool)),
        async reopen() {
          return {
            store: new SqlAgentPlatformStore(postgresEngine(reader, { detached: true }), {
              personalDataOwner: 'accountId'
            }),
            audit: new SqlAuthorizationAuditStore(postgresEngine(reader))
          };
        },
        async close() {
          await reader.end();
          await dropTestSchema(pool, schema);
          await pool.end();
        }
      };
    }
    serviceLicenseContract(world);
    serviceLicenseDelegationContract(world);
    it('rolls back the successor when predecessor revocation fails and commits both on retry', async () => {
      const w = await world();
      try {
        const f = await licenseFixture(w);
        const old = await f.service.issue(f.principal, f.input);
        const command = {
          ...f.input,
          idempotencyKey: newEntityId(),
          supersedes: { id: old.id, contentDigest: old.contentDigest }
        };
        await w.pool.query(
          "CREATE FUNCTION reject_replacement_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'replacement receipt unavailable'; END $$"
        );
        await w.pool.query(
          'CREATE TRIGGER reject_replacement_receipt BEFORE INSERT ON agent_service_license_revocations FOR EACH ROW EXECUTE FUNCTION reject_replacement_receipt()'
        );
        await expect(f.service.issue(f.principal, command)).rejects.toThrow(
          'replacement receipt unavailable'
        );
        const reader = await w.reopen();
        expect(
          await reader.store.findServiceLicenseByKey(f.scope.tenantId, command.idempotencyKey)
        ).toBeNull();
        expect(await reader.store.getServiceLicenseRevocation(f.scope.tenantId, old.id)).toBeNull();
        expect(
          (await f.service.authorizeUse(f.customer, f.scope.tenantId, old.id, f.use)).effect
        ).toBe('allow');
        await w.pool.query(
          'DROP TRIGGER reject_replacement_receipt ON agent_service_license_revocations'
        );
        const next = await f.service.issue(f.principal, command);
        expect(await reader.store.getServiceLicense(f.scope.tenantId, next.id)).toEqual(next);
        expect(
          (await reader.store.getServiceLicenseRevocation(f.scope.tenantId, old.id))?.replacement
            ?.id
        ).toBe(next.id);
        expect(
          (await f.service.authorizeUse(f.customer, f.scope.tenantId, old.id, f.use)).effect
        ).toBe('deny');
      } finally {
        await w.close();
      }
    });
    it('keeps authorization decisions distinct from failed domain commits and recovers without a partial license or revocation', async () => {
      const w = await world();
      try {
        const f = await licenseFixture(w);
        await w.pool.query(
          "CREATE FUNCTION reject_license_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'license persistence unavailable'; END $$"
        );
        await w.pool.query(
          'CREATE TRIGGER reject_license_write BEFORE INSERT ON agent_service_licenses FOR EACH ROW EXECUTE FUNCTION reject_license_write()'
        );
        await expect(f.service.issue(f.principal, f.input)).rejects.toThrow(
          'license persistence unavailable'
        );
        expect(
          await w.store.findServiceLicenseByKey(f.scope.tenantId, f.input.idempotencyKey)
        ).toBeNull();
        // An allow says the attempted operation was authorized; no committed domain record exists.
        expect(f.port.auditLog().at(-1)?.effect).toBe('allow');
        await w.pool.query('DROP TRIGGER reject_license_write ON agent_service_licenses');
        const license = await f.service.issue(f.principal, f.input);
        await w.pool.query(
          'CREATE TRIGGER reject_license_write BEFORE INSERT ON agent_service_license_revocations FOR EACH ROW EXECUTE FUNCTION reject_license_write()'
        );
        await expect(f.service.revoke(f.principal, f.scope.tenantId, license.id)).rejects.toThrow(
          'license persistence unavailable'
        );
        expect(await w.store.getServiceLicenseRevocation(f.scope.tenantId, license.id)).toBeNull();
        expect(
          (await f.service.authorizeUse(f.customer, f.scope.tenantId, license.id, f.use)).effect
        ).toBe('allow');
        await w.pool.query(
          'DROP TRIGGER reject_license_write ON agent_service_license_revocations'
        );
        const revoked = await f.service.revoke(f.principal, f.scope.tenantId, license.id);
        await expect(
          (await w.reopen()).store.getServiceLicenseRevocation(f.scope.tenantId, license.id)
        ).resolves.toEqual(revoked);
        expect(
          (await f.service.authorizeUse(f.customer, f.scope.tenantId, license.id, f.use)).effect
        ).toBe('deny');
      } finally {
        await w.close();
      }
    });
  }
);

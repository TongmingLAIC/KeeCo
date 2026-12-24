import { decodeUtf8Bytes } from '@keeco/contracts/utf8';
import { applyCredentialsSchema } from '@keeco/local-schema';
import type {
  MobileHost,
  MobileConnectionContext
} from '@keeco/plugins/composition/bindings/mobile.host';
import { readHostBundle, supportsHostPlatform } from '@keeco/plugins/composition/portable';
import { sqliteEngine } from '@keeco/storage/driver';
import type { MobileSqliteDriver } from './sqlite-driver.js';
import type { TrustedAadSecretsFacility } from './trusted-account-connection-entries.js';
import type { TrustedPluginRegistry } from './trusted-plugin-registry.js';

import { mobileProfiles } from './trusted-plugin-registry.js';

type Domain = Parameters<TrustedPluginRegistry['register']>[0];

export async function prepareTrustedConnections(input: {
  driver: MobileSqliteDriver;
  secrets: TrustedAadSecretsFacility;
  now(): number;
  platform: 'ios' | 'android' | 'mobile';
  artifacts: boolean;
  active(): boolean;
}) {
  const connections = [];
  for (const [domain, profile] of mobileProfiles) {
    if (!profile.connection || (profile.requiresArtifacts && !input.artifacts)) continue;
    const bundle = await readHostBundle(domain, { deferFileDecoding: true });
    if (!supportsHostPlatform(bundle, input.platform)) continue;
    connections.push(prepare(domain, profile.connection));
  }
  return connections;

  function prepare(domain: Domain, connection: NonNullable<MobileHost['connection']>) {
    const { driver, secrets } = input;
    let current: Awaited<ReturnType<TrustedPluginRegistry['register']>>['current'] | undefined;
    let plugins: TrustedPluginRegistry | undefined;
    const adapter = connection.open(withHost, input.now);
    const engine = sqliteEngine(driver);
    return {
      tools: adapter.tools,
      instructions: connection.instructions,
      async mount(registry: TrustedPluginRegistry) {
        await applyCredentialsSchema(driver);
        const host = await registry.register(domain, {
          destination: connection.destination,
          capabilities: connection.capabilities,
          connection: adapter.connection,
          active: input.active,
          async probe() {
            if (!secrets.activeKeyId()) throw Error('keystore_unavailable');
          }
        });
        current = host.current;
        plugins = registry;
        return adapter.entries;
      }
    };
    function aad(bytes?: Uint8Array) {
      if (!bytes?.length) throw Error('credential_address_required');
      return decodeUtf8Bytes(bytes);
    }
    async function withHost<T>(work: (entry: MobileConnectionContext) => Promise<T>) {
      const resolve = current;
      if (!plugins || !resolve) throw new Error('connection_unavailable');
      const deadline = input.now() + 100_000;
      const session = await plugins.retain(domain);
      return await driver.coordinate(domain + '-personal', () =>
        session.run(async () => {
          const { live, binding } = await resolve();
          await session.check();
          return driver.withCommitGuard(
            [
              {
                sql: 'SELECT owner_id FROM host_owners WHERE singleton=1 AND owner_id=? AND device_id=?',
                params: [live.ownerId, live.deviceId],
                expectRows: 1
              },
              {
                sql: "SELECT id FROM identity_users WHERE id=? AND tenant_id=? AND status='active'",
                params: [live.scope.userId, live.scope.tenantId],
                expectRows: 1
              }
            ],
            () =>
              work({
                engine,
                ownerId: live.ownerId,
                deviceId: live.deviceId,
                tenantId: live.scope.tenantId,
                installationId: binding.installationId,
                now: input.now,
                fetch,
                async check() {
                  if (input.now() >= deadline) throw Error('connection_command_timeout');
                  await session.check();
                },
                box: {
                  encrypt: (value, bytes) => secrets.sealAad(value, aad(bytes)),
                  decrypt: (value, bytes) => secrets.openAad(value, aad(bytes))
                }
              })
          );
        })
      );
    }
  }
}

import {
  mobileFeishuRequest,
  type MobileFeishuResponse
} from '@keeco/contracts/mobile-native-bridge';
import { decodeUtf8Bytes } from '@keeco/contracts/utf8';
import { applyCredentialsSchema } from '@keeco/local-schema';
import {
  mobileFeishu,
  mobileFeishuQuery,
  mobileFeishuReads,
  type MobileFeishuHost,
  type MobileFeishuQuery
} from '@keeco/plugins/feishu/mobile';
import { sqliteEngine } from '@keeco/storage/driver';
import { feishuReads, feishuTasks, feishuEvents, feishuCalendars } from './feishu-chat-tools.js';
import type { MobileSqliteDriver } from './sqlite-driver.js';
import type { TrustedAadSecretsFacility } from './trusted-account-connection-entries.js';
import type { TrustedPluginRegistry } from './trusted-plugin-registry.js';

export async function openTrustedFeishu(input: {
  driver: MobileSqliteDriver;
  plugins: TrustedPluginRegistry;
  secrets: TrustedAadSecretsFacility;
  now(): number;
  active(): boolean;
}) {
  const { driver, plugins, secrets } = input;
  await applyCredentialsSchema(driver);
  const host = await plugins.register('feishu', {
    destination: '飞书',
    capabilities: feishuReads,
    async connection() {
      const grant = await invoke({ action: 'status' });
      if (grant.phase !== 'connected') return null;
      return {
        id: grant.id,
        capabilities: [
          ...(grant.access === 'both' || grant.access === 'tasks' ? [feishuTasks] : []),
          ...(grant.access === 'both' || grant.access === 'calendar'
            ? [feishuCalendars, feishuEvents]
            : []),
          ...mobileFeishuReads
            .filter((tool) => grant.groups?.some((group) => group === tool.group))
            .map((tool) => tool.id)
        ]
      };
    },
    active: input.active,
    async probe() {
      if (!secrets.activeKeyId()) throw Error('keystore_unavailable');
    }
  });
  const engine = sqliteEngine(driver);
  function aad(bytes?: Uint8Array) {
    if (!bytes?.length) throw Error('credential_address_required');
    return decodeUtf8Bytes(bytes);
  }
  return {
    invoke,
    async query(command: MobileFeishuQuery) {
      return withHost((host) => mobileFeishuQuery(host, command));
    }
  };
  async function invoke(raw: unknown): Promise<MobileFeishuResponse> {
    const parsed = mobileFeishuRequest.safeParse(raw);
    if (!parsed.success) return { phase: 'error', reason: 'failed' };
    try {
      return await withHost(async (host) => {
        try {
          return await mobileFeishu(host, parsed.data);
        } catch {
          return { phase: 'error', reason: 'failed' } as const;
        }
      });
    } catch {
      return { phase: 'error', reason: 'unavailable' };
    }
  }
  async function withHost<T>(work: (entry: MobileFeishuHost) => Promise<T>) {
    const deadline = input.now() + 100_000;
    const session = await plugins.retain('feishu');
    return await driver.coordinate('feishu-personal', () =>
      session.run(async () => {
        const { live, binding } = await host.current();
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
                if (input.now() >= deadline) throw Error('feishu_command_timeout');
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

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '@keeco/config';
import { SqliteCapabilityPermissionStorage } from '@keeco/execution-plane';
import type { PersonalLocalRuntime } from '../../apps/api/src/local-entry.js';
import { startPersonalLocal } from './warm-personal-local.js';
import { localPluginPolicy } from '../../apps/api/src/local-plugin-policy.js';
import { SessionApplicationUnavailable } from '../../apps/api/src/session-application-policy.js';
import { hostPluginAuthority, hostPluginBinding, setHostPluginEnabled } from './host-plugin.js';
import { isolatedHostKey } from './isolated-host-key.js';

export async function sessionPluginHost(options: { admissionRuns?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-session-plugin-'));
  let host: PersonalLocalRuntime | undefined;
  const close = async () => {
    try {
      await host?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };
  try {
    const ready = await startPersonalLocal(
      configSchema.parse({
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'isolated_session_plugin'
        },
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        logging: { level: 'silent' }
      }),
      { ...options, userTerminalHome: join(root, 'home'), hostKey: isolatedHostKey() }
    );
    host = ready;
    const database = ready.runtime.context.sqliteDatabase;
    const owner = (await ready.owners.current())!;
    const authority = hostPluginAuthority(ready, 'sessions');
    const { installationId } = await hostPluginBinding(ready, 'sessions');
    const settings = await SqliteCapabilityPermissionStorage.openOwnerSettings(database);
    const permissions = localPluginPolicy({
      plugin: () => authority,
      owner: () => ready.owners.current(),
      permissions: {
        withApplicationPolicy: (source, capability, task) =>
          settings.withApplicationPolicy(
            source,
            { ownerId: owner.ownerId, itemId: installationId },
            capability,
            task
          )
      },
      unavailable: () => new SessionApplicationUnavailable()
    });
    return {
      host: ready,
      database,
      owner,
      permissions,
      store: ready.runtime.context.personalLocalSessions.store,
      setEnabled: (enabled: boolean) => setHostPluginEnabled(ready, installationId, enabled),
      close
    };
  } catch (error) {
    await close();
    throw error;
  }
}

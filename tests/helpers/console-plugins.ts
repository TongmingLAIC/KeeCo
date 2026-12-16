import { generateKeyPairSync } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type { Pool } from 'pg';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ConsoleRelease, ConsoleReleaseKey } from '../../apps/api/src/console-releases.js';
import { publishConsoleRelease } from '../../scripts/console-plugins.mjs';

export async function consoleFixture(root: string, clients: readonly ConsoleReleaseKey[] = []) {
  const directory = await mkdtemp(join(root, 'consoles-'));
  const keys = generateKeyPairSync('ed25519');
  const publicKey = join(directory, 'public.pem');
  await writeFile(publicKey, keys.publicKey.export({ type: 'spki', format: 'pem' }));
  const config = { directory, publicKey, operators: [] as string[] };
  const publish = (key: ConsoleReleaseKey, version: string): Promise<ConsoleRelease> =>
    publishConsoleRelease({
      directory,
      key,
      version,
      privateKey: keys.privateKey,
      menu: { applications: [], aliases: {} },
      script: Buffer.from(
        `window.__ModuleLoader__.load({id:"@keeco/plugins/${key}",factory(require){return {version:"${version}"}}});`
      ),
      external: []
    });
  const initial = (key: ConsoleReleaseKey) =>
    clients.includes(key)
      ? publishConsoleRelease({ directory, key, privateKey: keys.privateKey })
      : publish(key, '1.0.0');
  const platform = await initial('platform-console');
  const tenant = await initial('tenant-console');
  const install = async (pool: Pool, tenantId: string) => {
    const { key, version, digest } = tenantId ? tenant : platform;
    await pool.query(
      `INSERT INTO runtime_plugin_controls(scope_key,plugin_key,revision,enabled,phase,command_key)
       VALUES($1,$2,1,1,'idle',$3) ON CONFLICT(scope_key,plugin_key) DO NOTHING`,
      [
        tenantId ? 'enterprise/' + tenantId : 'deployment',
        'keeco.' + key,
        JSON.stringify({ installationId: newEntityId(), version, digest })
      ]
    );
  };
  return { config, publish, platform, tenant, install };
}

export async function temporaryConsoleSource(cleanup: (() => Promise<unknown>)[]) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-test-console-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  return (await consoleFixture(root)).config;
}

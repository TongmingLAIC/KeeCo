import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('enables Office on the first start of an account and never restores a removal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-office-default-'));
  const key = randomBytes(32);
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_default_office'
    },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' }
  });
  const options = {
    admissionRuns: true,
    userTerminalHome: join(root, 'home'),
    hostKey: {
      id: 'isolated',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  let host = await startPersonalLocal(config, options);
  const office = async () => {
    const owner = (await host.owners.current())!;
    const actor = {
      tenantId: owner.tenantId,
      subjectId: owner.userId,
      subjectKind: 'user' as const
    };
    const { service } = host.pluginPlatform!;
    const rows = await service.listInstallations(actor, undefined, '@keeco/plugins/documents');
    return { service, actor, installation: rows[0]!.installation };
  };
  try {
    const first = await office();
    expect(first.installation).toMatchObject({ desiredState: 'enabled', observedState: 'active' });
    await first.service.revoke(
      first.actor,
      first.installation.id,
      first.installation.controlVersion,
      'removed by the owner'
    );
    await host.close();
    host = await startPersonalLocal(config, options);
    expect((await office()).installation.desiredState).toBe('uninstalled');
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

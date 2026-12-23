import { describe, expect, it } from 'vitest';
import type { ChannelAdapter } from '@keeco/channels';
import type { SecretsBox } from '@keeco/secrets';
import type { createPool } from '@keeco/storage';
import { assembleChannelAdapters } from '../apps/api/src/composition/web/channel-adapters-assembly.js';
import type { PlatformRuntime } from '../apps/api/src/runtime.js';

type Pool = ReturnType<typeof createPool>;

function fakePool() {
  const queries: Array<{ text: string; params: unknown[] }> = [];
  const run = async (text: string, params: unknown[] = []) => {
    queries.push({ text, params });
    return { rows: [] };
  };
  const pool = {
    query: run,
    connect: async () => ({ query: run, release: () => {} })
  } as unknown as Pool;
  return { pool, queries };
}

const fakeSecretsBox = {
  encrypt: (plaintext: string) => `sealed:${plaintext}`,
  decrypt: (ciphertext: string) => ciphertext
} as unknown as SecretsBox;

function harness(overrides: {
  pool: Pool | null;
  secretsBox?: SecretsBox | null;
  channelAdapters?: ChannelAdapter[];
}) {
  const mounted: Array<{ name: string }> = [];
  const mountedAll: Array<Array<{ name: string }>> = [];
  const registry = { marker: 'channel-registry' };
  const runtime = {
    composition: {
      mount: async (entry: { name: string }) => {
        mounted.push(entry);
        return { dispose: async () => {} };
      },
      mountAll: async (entries: Array<{ name: string }>) => {
        mountedAll.push(entries);
        return new Map(entries.map((entry, index) => [index, { dispose: async () => {} }]));
      }
    },
    context: { channelRegistry: { registry } }
  } as unknown as PlatformRuntime;
  const assemble = () =>
    assembleChannelAdapters({
      pool: overrides.pool,
      runtime,
      secretsBox: overrides.secretsBox ?? null,
      dbSchema: 'keeco',
      ...(overrides.channelAdapters ? { channelAdapters: overrides.channelAdapters } : {}),
      captureAccountPlugin: async () => undefined
    });
  return { assemble, mounted, mountedAll, registry };
}

describe('assembleChannelAdapters', () => {
  it('mounts only the registry without a database and refuses installation capture', async () => {
    const h = harness({ pool: null });
    const assembly = await h.assemble();
    expect(h.mounted.map((entry) => entry.name)).toEqual(['@keeco/channels/registry']);
    expect(h.mountedAll).toEqual([[]]);
    expect(assembly.channelRegistry).toBe(h.registry);
    expect(assembly.credentialStore).toBeNull();
    expect(assembly.channelCredentialsReader).toBeNull();
    expect(assembly.sealedCredentials).toBeNull();
    expect(assembly.channelCipher).toBeNull();
    expect(assembly.channelOutbound).toBeNull();
    expect(assembly.channelCompletion).toBeNull();
    expect(assembly.channelRouteStore).toBeNull();
    expect(assembly.connectorChannels.get('feishu')).toBeUndefined();
    await expect(assembly.captureMessagingInstallation('feishu', 'tenant')).rejects.toThrow();
  });

  it('mounts credentials and production plugins with a pool and secrets box', async () => {
    const { pool } = fakePool();
    const h = harness({ pool, secretsBox: fakeSecretsBox });
    const assembly = await h.assemble();
    expect(h.mounted.map((entry) => entry.name)).toEqual([
      '@keeco/credentials',
      '@keeco/channels/registry'
    ]);
    expect(assembly.credentialStore).not.toBeNull();
    expect(assembly.channelCredentialsReader).not.toBeNull();
    expect(assembly.sealedCredentials).not.toBeNull();
    expect(assembly.channelCipher).not.toBeNull();
    expect(assembly.channelOutbound).not.toBeNull();
    expect(assembly.channelCompletion).not.toBeNull();
    expect(assembly.channelRouteStore).not.toBeNull();
    expect(assembly.connectorChannels.get('feishu')).toBeDefined();
    expect(h.mountedAll).toHaveLength(1);
    const mountedNames = h.mountedAll[0]!.map((entry) => entry.name);
    expect(mountedNames).not.toContain(assembly.connectorChannels.get('feishu')!.name);
    expect(mountedNames.length).toBeGreaterThan(0);
  });

  it('keeps injected connector channels with their owner and rejects duplicate claims', async () => {
    const adapter = { provider: 'feishu' } as unknown as ChannelAdapter;
    const h = harness({ pool: null, channelAdapters: [adapter] });
    const assembly = await h.assemble();
    expect([...assembly.connectorChannels.keys()]).toEqual(['feishu']);
    expect(h.mountedAll).toEqual([[]]);
    await expect(
      harness({ pool: null, channelAdapters: [adapter, adapter] }).assemble()
    ).rejects.toThrow('Duplicate connector channel');
  });

  it('replaces production plugins with explicit test adapters', async () => {
    const { pool } = fakePool();
    const adapter = { provider: 'testprov' } as unknown as ChannelAdapter;
    const h = harness({ pool, secretsBox: fakeSecretsBox, channelAdapters: [adapter] });
    const assembly = await h.assemble();
    expect(assembly.connectorChannels.get('feishu')).toBeUndefined();
    expect(h.mountedAll).toHaveLength(1);
    expect(h.mountedAll[0]!.map((entry) => entry.name)).toEqual(['@keeco/channels/testprov']);
  });
});

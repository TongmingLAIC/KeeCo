import { describe, expect, it } from 'vitest';
import { capabilityConnections, capabilityOrigin, type PluginAcquisition } from '@keeco/contracts';
import { importManifestPackage } from '@keeco/imports';
import { newEntityId } from '@keeco/ids';
import {
  InMemoryPluginPlatformStore,
  StandardPluginService,
  type StandardActor
} from '@keeco/plugin-platform';
import { storeItemOrigin } from '@keeco/plugin-platform/resources';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { sessionCommandDefinitions } from '@keeco/plugins/session-commands';
import { standardPluginCatalogEntry } from '../apps/api/src/standard-plugin-catalog-entry.js';
import type { HostBundle } from '../apps/api/src/builtin-bundles.js';

const local: PluginAcquisition = { channel: 'local' };
const authored: PluginAcquisition = { channel: 'authored' };
const market: PluginAcquisition = {
  channel: 'market',
  source: 'https://market.example.test/index.json'
};

describe('capability origin', () => {
  it.each([
    [
      'an enterprise grant overrides the channel',
      { enterprise: true, acquisition: local },
      'enterprise'
    ],
    ['the shipping host overrides the channel', { shipped: true, acquisition: local }, 'builtin'],
    ['a market package', { acquisition: market }, 'community'],
    ['a manifest dependency', { acquisition: { channel: 'manifest' } }, 'community'],
    ['a local import', { acquisition: local }, 'user'],
    ['a package developed in the creator center', { acquisition: authored }, 'user'],
    ['a Klein package', { acquisition: { channel: 'generated' } }, 'user'],
    ['a revision that predates recorded channels', { acquisition: null }, 'user']
  ] as const)('resolves %s', (_, facts, origin) => {
    expect(capabilityOrigin(facts)).toBe(origin);
  });
});

describe('recorded acquisition', () => {
  async function fixture() {
    const { supply } = importManifestPackage([
      {
        path: 'keeco.yaml',
        content: Buffer.from(
          'apiVersion: keeco.dev/v1alpha1\nkind: Plugin\nmetadata:\n  name: origin-fixture\n  version: 1.0.0\n'
        )
      }
    ]);
    const service = new StandardPluginService(new InMemoryPluginPlatformStore(), {
      artifacts: new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore()),
      authority: { authorize: async () => true }
    });
    const actor: StandardActor = {
      tenantId: newEntityId(),
      subjectId: newEntityId(),
      subjectKind: 'user'
    };
    return { service, actor, supply };
  }

  it('records how the bytes arrived and keeps the first recorded channel', async () => {
    const { service, actor, supply } = await fixture();
    const first = await service.importPackage(actor, supply, 'first', null, undefined, market);
    expect(first.acquisition).toEqual(market);
    const replay = await service.importPackage(actor, supply, 'first', null, undefined, local);
    const later = await service.importPackage(actor, supply, 'later', null, undefined, local);
    for (const revision of [replay, later]) {
      expect(revision.packageId).toBe(first.packageId);
      expect(revision.acquisition).toEqual(market);
    }
  });

  it('lets authoring claim a plain local import and nothing the user did not make', async () => {
    const first = await fixture();
    const plain = await first.service.importPackage(
      first.actor,
      first.supply,
      'plain',
      null,
      undefined,
      local
    );
    // A save carries its own key; the same key only replays the first answer.
    const claimed = await first.service.importPackage(
      first.actor,
      first.supply,
      'authored',
      null,
      undefined,
      authored
    );
    expect(claimed).toMatchObject({ packageId: plain.packageId, acquisition: authored });
    const second = await fixture();
    await second.service.importPackage(
      second.actor,
      second.supply,
      'sold',
      null,
      undefined,
      market
    );
    const kept = await second.service.importPackage(
      second.actor,
      second.supply,
      'sold-again',
      null,
      undefined,
      authored
    );
    expect(kept.acquisition).toEqual(market);
  });

  it('backfills a revision that predates recorded channels', async () => {
    const { service, actor, supply } = await fixture();
    const legacy = await service.importPackage(actor, supply, 'legacy');
    expect(legacy.acquisition).toBeUndefined();
    expect(standardPluginCatalogEntry(legacy, []).origin).toBe('user');
    const again = await service.importPackage(actor, supply, 'again', null, undefined, local);
    expect(again.acquisition).toEqual(local);
  });

  it('presents a shipped package as KeeCo built-in whatever channel first recorded it', async () => {
    const { service, actor, supply } = await fixture();
    const imported = await service.importPackage(actor, supply, 'imported', null, undefined, local);
    expect(standardPluginCatalogEntry(imported, []).origin).toBe('user');
    const bundles: readonly HostBundle[] = [{ supply, entries: [], platforms: [] }];
    expect(standardPluginCatalogEntry(imported, bundles).origin).toBe('builtin');
  });

  it('counts an earlier release of a shipped package as built in, without lending it the release display', async () => {
    const { service, actor, supply } = await fixture();
    const legacy = await service.importPackage(actor, supply, 'legacy');
    const current: HostBundle = {
      supply: { ...supply, digest: 'sha256:' + '0'.repeat(64) },
      entries: [],
      platforms: []
    };
    expect(standardPluginCatalogEntry(legacy, []).origin).toBe('user');
    // The host still ships this package, now at a later release.
    expect(standardPluginCatalogEntry(legacy, [current]).origin).toBe('builtin');
    // So does a catalog that names the shipped package this stored release stands for.
    expect(standardPluginCatalogEntry(legacy, [], current.supply).origin).toBe('builtin');
    // Name alone still lends no shipped release its release display.
    expect(standardPluginCatalogEntry(legacy, [current])).not.toHaveProperty('hostKey');
    expect(standardPluginCatalogEntry(legacy, [current])).not.toHaveProperty('publisher');
  });

  it('keeps a locally imported build under a shipped name as the user once its channel is recorded', async () => {
    const { service, actor, supply } = await fixture();
    const { supply: ownBuild } = importManifestPackage([
      {
        path: 'keeco.yaml',
        content: Buffer.from(
          'apiVersion: keeco.dev/v1alpha1\nkind: Plugin\nmetadata:\n  name: origin-fixture\n  version: 1.0.1\n'
        )
      }
    ]);
    expect(ownBuild.packageKey).toBe(supply.packageKey);
    expect(ownBuild.digest).not.toBe(supply.digest);
    const revision = await service.importPackage(actor, ownBuild, 'own', null, undefined, local);
    const current: HostBundle = { supply, entries: [], platforms: [] };
    expect(standardPluginCatalogEntry(revision, [current]).origin).toBe('user');
  });

  it('counts a stored release of a shipped session command as built in', () => {
    const definition = sessionCommandDefinitions.find((item) => item.id !== 'permission')!;
    const revision = {
      packageId: newEntityId(),
      packageKey: 'keeco-command-' + definition.id,
      digest: 'sha256:' + 'a'.repeat(64),
      originalManifest: {},
      components: []
    };
    expect(standardPluginCatalogEntry(revision, []).origin).toBe('builtin');
    expect(standardPluginCatalogEntry({ ...revision, acquisition: local }, []).origin).toBe('user');
  });
});

describe('connection sources', () => {
  const installation = (packageKey: string, observedState: string) => ({
    installation: { observedState },
    revision: { packageKey }
  });
  it('opens the enterprise and community sources only while their connection plugins run', () => {
    expect(capabilityConnections([])).toEqual({ enterprise: false, community: false });
    expect(
      capabilityConnections([
        installation('@keeco/plugins/starmap', 'installed_disabled'),
        installation('@keeco/plugins/linkee-community', 'active'),
        installation('@keeco/plugins/feishu', 'active')
      ])
    ).toEqual({ enterprise: false, community: true });
    expect(
      capabilityConnections([
        installation('@keeco/plugins/starmap', 'partially_active'),
        installation('linkeemem', 'active')
      ])
    ).toEqual({ enterprise: true, community: false });
  });
});

describe('store item origin', () => {
  const me = { kind: 'account', id: newEntityId() } as const;
  it.each([
    ['my own publication', me, 'standalone', 'user'],
    [
      'an enterprise-owned item',
      { kind: 'enterprise', id: newEntityId() },
      'standalone',
      'enterprise'
    ],
    ['a colleague publication', { kind: 'account', id: newEntityId() }, 'standalone', 'enterprise'],
    ['a shipped system app', { kind: 'account', id: newEntityId() }, 'builtin', 'builtin'],
    ['a shipped OS app', { kind: 'enterprise', id: newEntityId() }, 'os', 'builtin']
  ] as const)('resolves %s', (_, owner, position, origin) => {
    expect(storeItemOrigin({ owner }, me, position)).toBe(origin);
  });
});

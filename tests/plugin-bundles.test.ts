import { createHash } from 'node:crypto';
import { Context, type Plugin } from '@keeco/cordis';
import { describe, expect, it } from 'vitest';
import {
  assertUnpublishedComposition,
  compositionArtifactVerifier,
  apiBundle,
  cordisHost,
  InMemoryCompositionPublicationStore,
  lockProfile,
  executionCompositionScope,
  platformBundle,
  preparePublishedComposition,
  verifyMountedPublishedComposition,
  resolveProfile,
  workerBundle
} from '@keeco/plugins';

describe('versioned Cordis bundles', () => {
  it('prepares only byte-verified exact trusted modules and keeps old fibers alive', async () => {
    const resolved = resolveProfile(
      [
        {
          id: 'published-example',
          version: '1.0.0',
          peers: cordisHost,
          entries: [{ id: 'example', name: '@example/plugin' }]
        }
      ],
      cordisHost
    );
    const profile = {
      ...resolved,
      deployment: { apiEntryIds: ['example'], workerEntryIds: ['example'] }
    };
    const firstBytes = Buffer.from('compiled first-party package v1');
    const secondBytes = Buffer.from('compiled first-party package v2');
    const digest = (bytes: Uint8Array) =>
      `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const pin = {
      name: '@example/plugin',
      version: '1.0.0',
      tenantId: 'tenant',
      artifactId: 'artifact-v1',
      digest: digest(firstBytes)
    };
    const first = lockProfile(profile, [pin]);
    const incompatibleHost = lockProfile(
      resolveProfile(
        [
          {
            id: 'published-example',
            version: '1.0.0',
            peers: { '@keeco/cordis': '0.2.0' },
            entries: [{ id: 'example', name: '@example/plugin' }]
          }
        ],
        { ...cordisHost, '@keeco/cordis': '0.2.0' }
      ),
      [pin]
    );
    const second = lockProfile(profile, [
      { ...pin, version: '2.0.0', artifactId: 'artifact-v2', digest: digest(secondBytes) }
    ]);
    let active = 0;
    const plugin = (): Plugin.Object => ({
      apply(ctx) {
        ctx.effect(() => {
          active += 1;
          return () => {
            active -= 1;
          };
        });
      }
    });
    const root = new Context();
    const firstModule = {
      name: pin.name,
      version: pin.version,
      digest: pin.digest,
      plugin: plugin(),
      readCode: async function* () {
        yield firstBytes;
      }
    };
    const secondModule = {
      name: pin.name,
      version: '2.0.0',
      digest: digest(secondBytes),
      plugin: plugin(),
      readCode: async function* () {
        yield secondBytes;
      }
    };
    await expect(
      preparePublishedComposition(root, incompatibleHost, [firstModule], async () => undefined)
    ).rejects.toThrow('requires @keeco/cordis@0.2.0');
    await expect(
      preparePublishedComposition(root, first, [secondModule], async () => undefined)
    ).rejects.toThrow('does not match the published code pin');
    await expect(
      preparePublishedComposition(
        root,
        first,
        [{ ...firstModule, readCode: secondModule.readCode }],
        async () => undefined
      )
    ).rejects.toThrow('bytes do not match the publication');
    await expect(
      preparePublishedComposition(root, first, [firstModule], async () => {
        throw new Error('artifact bytes changed');
      })
    ).rejects.toThrow('artifact bytes changed');
    expect(active).toBe(0);
    const old = await preparePublishedComposition(
      root,
      first,
      [firstModule],
      async () => undefined
    );
    await expect(
      preparePublishedComposition(
        root,
        second,
        [
          {
            ...secondModule,
            plugin: {
              apply() {
                throw new Error('candidate activation failed');
              }
            }
          }
        ],
        async () => undefined
      )
    ).rejects.toThrow(/is not active|candidate activation failed/);
    expect(active).toBe(1);
    const candidate = await preparePublishedComposition(
      root,
      second,
      [secondModule],
      async () => undefined
    );
    expect(old.publicationId).toBe(first.publicationId);
    expect(candidate.publicationId).toBe(second.publicationId);
    expect(active).toBe(2);
    await candidate.composition.dispose();
    expect(active).toBe(1);
    await old.composition.dispose();
    expect(active).toBe(0);
  });

  it('prepares only the modules assigned to each process role', async () => {
    const apiBytes = Buffer.from('api package');
    const workerBytes = Buffer.from('worker package');
    const digest = (bytes: Uint8Array) =>
      `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const base = resolveProfile(
      [
        {
          id: 'split-deployment',
          version: '1.0.0',
          peers: cordisHost,
          entries: [
            { id: 'api-entry', name: '@example/api' },
            { id: 'worker-entry', name: '@example/worker' }
          ]
        }
      ],
      cordisHost
    );
    const pins = [
      {
        name: '@example/api',
        version: '1.0.0',
        digest: digest(apiBytes),
        tenantId: 'tenant',
        artifactId: 'api-artifact'
      },
      {
        name: '@example/worker',
        version: '1.0.0',
        digest: digest(workerBytes),
        tenantId: 'tenant',
        artifactId: 'worker-artifact'
      }
    ];
    const deployment = { apiEntryIds: ['api-entry'], workerEntryIds: ['worker-entry'] };
    expect(() =>
      lockProfile({ ...base, deployment: { ...deployment, workerEntryIds: [] } }, pins)
    ).toThrow('requires API and Worker entries');
    expect(() =>
      lockProfile({ ...base, deployment: { ...deployment, apiEntryIds: ['missing'] } }, pins)
    ).toThrow('is not enabled');
    expect(() =>
      lockProfile(
        {
          ...base,
          deployment: { apiEntryIds: ['api-entry'], workerEntryIds: ['api-entry'] }
        },
        pins
      )
    ).toThrow('without a process owner');
    const locked = lockProfile({ ...base, deployment }, pins);
    const shared = lockProfile(
      {
        ...base,
        deployment: {
          apiEntryIds: ['api-entry', 'worker-entry'],
          workerEntryIds: ['worker-entry']
        }
      },
      pins
    );
    expect(shared.publicationId).not.toBe(locked.publicationId);
    deployment.apiEntryIds.push('worker-entry');
    expect(locked.deployment?.apiEntryIds).toEqual(['api-entry']);
    let apiActive = 0;
    let workerActive = 0;
    const apiModule = {
      name: '@example/api',
      version: '1.0.0',
      digest: digest(apiBytes),
      plugin: {
        apply(ctx: Context) {
          ctx.effect(() => {
            apiActive += 1;
            return () => {
              apiActive -= 1;
            };
          });
        }
      },
      readCode: async function* () {
        yield apiBytes;
      }
    };
    const workerModule = {
      name: '@example/worker',
      version: '1.0.0',
      digest: digest(workerBytes),
      plugin: {
        apply(ctx: Context) {
          ctx.effect(() => {
            workerActive += 1;
            return () => {
              workerActive -= 1;
            };
          });
        }
      },
      readCode: async function* () {
        yield workerBytes;
      }
    };
    const verified: string[] = [];
    const verify = async (pin: { name: string }) => {
      verified.push(pin.name);
    };
    const root = new Context();
    await expect(
      preparePublishedComposition(root, locked, [workerModule], verify, 'api')
    ).rejects.toThrow('Trusted module @example/api is unavailable');
    const api = await preparePublishedComposition(root, locked, [apiModule], verify, 'api');
    expect([apiActive, workerActive]).toEqual([1, 0]);
    expect(verified).toEqual(['@example/api']);
    const worker = await preparePublishedComposition(
      root,
      locked,
      [workerModule],
      verify,
      'worker'
    );
    expect([apiActive, workerActive]).toEqual([1, 1]);
    expect(verified).toEqual(['@example/api', '@example/worker']);
    verified.length = 0;
    await verifyMountedPublishedComposition(
      locked,
      [base.entries[0]!],
      api.composition,
      [apiModule],
      verify,
      'api'
    );
    expect([apiActive, workerActive]).toEqual([1, 1]);
    expect(verified).toEqual(['@example/api']);
    await expect(
      verifyMountedPublishedComposition(
        locked,
        [{ ...base.entries[0]!, config: { drifted: true } }],
        api.composition,
        [apiModule],
        verify,
        'api'
      )
    ).rejects.toThrow('does not match the published entries');
    await worker.composition.dispose();
    await api.composition.dispose();
    expect([apiActive, workerActive]).toEqual([0, 0]);
    await expect(
      verifyMountedPublishedComposition(
        locked,
        [base.entries[0]!],
        api.composition,
        [apiModule],
        verify,
        'api'
      )
    ).rejects.toThrow('inactive or unexpected Fibers');
  });

  it('refuses undeclared process ownership during preparation and publication', async () => {
    const base = resolveProfile(
      [
        {
          id: 'legacy-release',
          version: '1.0.0',
          peers: cordisHost,
          entries: [{ id: 'worker-entry', name: '@example/worker' }]
        }
      ],
      cordisHost
    );
    const legacy = lockProfile(base, [
      {
        name: '@example/worker',
        version: '1.0.0',
        digest: `sha256:${'a'.repeat(64)}`,
        tenantId: 'tenant',
        artifactId: 'legacy-artifact'
      }
    ]);
    for (const role of ['api', 'worker'] as const)
      await expect(
        preparePublishedComposition(new Context(), legacy, [], async () => undefined, role)
      ).rejects.toThrow('requires explicit API and Worker deployment entries');
    const store = new InMemoryCompositionPublicationStore();
    await store.save(legacy);
    const worker = await store.claim('scope', legacy.publicationId, 'worker', new Date(), 60_000);
    const api = await store.claim('scope', legacy.publicationId, 'api', new Date(), 60_000, 'api');
    expect(await store.ready(worker, new Date())).toBe(true);
    expect(await store.ready(api, new Date())).toBe(true);
    await expect(
      store.publish('scope', 0, legacy.publicationId, async () => undefined, api)
    ).rejects.toThrow('requires API and Worker deployment entries');
    expect((await store.head('scope')).generation).toBe(0);
  });

  it('verifies retained executable bytes and length before accepting a pin', async () => {
    const bytes = Buffer.from('trusted package');
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const pin = {
      name: '@example/plugin',
      version: '1.0.0',
      digest,
      tenantId: 'tenant',
      artifactId: 'artifact'
    };
    const source = (content: Uint8Array, recordDigest = digest, sizeBytes = bytes.length) => ({
      async open() {
        return {
          record: { digest: recordDigest, sizeBytes },
          stream: (async function* () {
            yield content;
          })()
        };
      }
    });
    await expect(compositionArtifactVerifier(source(bytes))(pin)).resolves.toBeUndefined();
    await expect(
      compositionArtifactVerifier(source(Buffer.from('altered package')))(pin)
    ).rejects.toThrow('bytes changed');
    await expect(
      compositionArtifactVerifier(source(bytes, digest, bytes.length + 1))(pin)
    ).rejects.toThrow('bytes changed');
    await expect(
      compositionArtifactVerifier(source(bytes, `sha256:${'0'.repeat(64)}`))(pin)
    ).rejects.toThrow('drifted');
  });

  it('refuses static nodes when a durable execution publication appears', async () => {
    const store = new InMemoryCompositionPublicationStore();
    const scope = executionCompositionScope('tenant', 'workspace');
    expect(executionCompositionScope('tenant:a', 'b')).not.toBe(
      executionCompositionScope('tenant', 'a:b')
    );
    await expect(assertUnpublishedComposition(store, scope)).resolves.toBeUndefined();
    const profile = resolveProfile(
      [
        {
          id: 'candidate',
          version: '1.0.0',
          peers: cordisHost,
          entries: [{ id: 'plugin', name: '@example/plugin' }]
        }
      ],
      cordisHost
    );
    const locked = lockProfile(
      {
        ...profile,
        deployment: {
          apiEntryIds: ['plugin'],
          workerEntryIds: ['plugin']
        }
      },
      [
        {
          name: '@example/plugin',
          version: '1.0.0',
          digest: `sha256:${'a'.repeat(64)}`,
          tenantId: 'tenant',
          artifactId: 'artifact'
        }
      ]
    );
    await store.save(locked);
    const apiOwner = await store.claim(
      scope,
      locked.publicationId,
      'api-node',
      new Date(),
      60_000,
      'api'
    );
    expect(await store.ready(apiOwner, new Date())).toBe(true);
    await expect(
      store.publish(scope, 0, locked.publicationId, async () => undefined, apiOwner)
    ).rejects.toThrow('no ready execution owner');
    const owner = await store.claim(scope, locked.publicationId, 'test-node', new Date(), 60_000);
    expect(await store.ready(owner, new Date())).toBe(true);
    await store.publish(scope, 0, locked.publicationId, async () => undefined, apiOwner);
    await expect(assertUnpublishedComposition(store, scope)).rejects.toThrow(
      'not prepared on this execution node'
    );
    await expect(
      assertUnpublishedComposition(
        { head: async () => Promise.reject(new Error('database down')) },
        scope
      )
    ).rejects.toThrow('database down');
  });

  it('fences expired and released publication owners before admitting a revision', async () => {
    const store = new InMemoryCompositionPublicationStore();
    const scope = executionCompositionScope('tenant', 'workspace');
    const profile = lockProfile(
      {
        ...resolveProfile(
          [
            {
              id: 'owner-test',
              version: '1.0.0',
              peers: cordisHost,
              entries: [{ id: 'plugin', name: '@example/plugin' }]
            }
          ],
          cordisHost
        ),
        deployment: { apiEntryIds: ['plugin'], workerEntryIds: ['plugin'] }
      },
      [
        {
          name: '@example/plugin',
          version: '1.0.0',
          digest: `sha256:${'a'.repeat(64)}`,
          tenantId: 'tenant',
          artifactId: 'artifact'
        }
      ]
    );
    await store.save(profile);
    const apiOwner = await store.claim(
      scope,
      profile.publicationId,
      'api-node',
      new Date(),
      60_000,
      'api'
    );
    expect(await store.ready(apiOwner, new Date())).toBe(true);
    const expired = await store.claim(
      scope,
      profile.publicationId,
      'node',
      new Date(Date.now() - 5_000),
      1_000
    );
    expect(await store.ready(expired, new Date())).toBe(false);
    expect(await store.renew(expired, new Date(), 60_000)).toBe(false);
    expect(await store.unconfirmed(scope, new Date())).toEqual([
      expect.objectContaining({ ownerId: 'node', fence: expired.fence, state: 'preparing' })
    ]);
    expect(await store.released(expired, new Date())).toBe(false);
    expect(await store.beginRelease(expired, new Date())).toBe(true);
    expect(await store.released(expired, new Date())).toBe(true);
    expect(await store.unconfirmed(scope, new Date())).toEqual([]);
    const active = await store.claim(scope, profile.publicationId, 'node', new Date(), 60_000);
    expect(active.fence).toBe(expired.fence + 1);
    expect(await store.ready(expired, new Date())).toBe(false);
    expect(await store.ready(active, new Date())).toBe(true);
    expect(await store.isReady(active, new Date())).toBe(true);
    expect(await store.released(expired, new Date())).toBe(false);
    expect(await store.drain(active, new Date())).toBe(true);
    expect(await store.isReady(active, new Date())).toBe(false);
    expect(await store.renew(active, new Date(), 60_000)).toBe(true);
    expect(await store.releaseFailed(active)).toBe(true);
    expect(await store.isReady(active, new Date())).toBe(false);
    expect(await store.unconfirmed(scope, new Date())).toEqual([
      expect.objectContaining({ ownerId: 'node', fence: active.fence, state: 'release_failed' })
    ]);
    await expect(
      store.publish(scope, 0, profile.publicationId, async () => undefined, apiOwner)
    ).rejects.toThrow('no ready execution owner');
    expect(await store.beginRelease(active, new Date())).toBe(true);
    expect(await store.renew(active, new Date(), 60_000)).toBe(false);
    expect(await store.released(active, new Date())).toBe(true);
  });

  it('resolves an ordered profile to one stable configuration revision', () => {
    const first = resolveProfile([platformBundle, apiBundle], cordisHost);
    const again = resolveProfile([platformBundle, apiBundle], cordisHost);
    expect(first.id).toBe(again.id);
    expect(first.id).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(first.entries.map((entry) => entry.id)).toContain('keeco-agent-runs');
    expect(resolveProfile([workerBundle], cordisHost).id).not.toBe(first.id);
    expect(
      resolveProfile([platformBundle, apiBundle], cordisHost, [
        { id: 'keeco-monitor', disabled: true }
      ]).id
    ).not.toBe(first.id);
  });

  it('blocks peer drift, duplicate bundles, and duplicate plugin instances before loading', () => {
    expect(() => resolveProfile([apiBundle], { ...cordisHost, '@keeco/cordis': '0.0.9' })).toThrow(
      'requires @keeco/cordis@0.1.0'
    );
    expect(() => resolveProfile([platformBundle, platformBundle], cordisHost)).toThrow(
      'Duplicate composition bundle'
    );
    expect(() => resolveProfile([apiBundle, apiBundle], cordisHost)).toThrow();
    expect(() =>
      resolveProfile(
        [
          platformBundle,
          {
            id: 'collision',
            version: '1.0.0',
            peers: cordisHost,
            entries: [{ id: 'keeco-monitor', name: '@example/monitor' }]
          }
        ],
        cordisHost
      )
    ).toThrow(/duplicate (?:composition|entry) id/i);
  });

  it('uses a canonical digest for equivalent configuration objects', () => {
    const left = resolveProfile(
      [
        {
          id: 'example',
          version: '1.0.0',
          peers: cordisHost,
          entries: [{ id: 'x', name: '@example/x', config: { a: 1, b: 2 } }]
        }
      ],
      cordisHost
    );
    const right = resolveProfile(
      [
        {
          id: 'example',
          version: '1.0.0',
          peers: cordisHost,
          entries: [{ id: 'x', name: '@example/x', config: { b: 2, a: 1 } }]
        }
      ],
      cordisHost
    );
    expect(right.id).toBe(left.id);
    expect(() => {
      (left.entries[0]!.config as { a: number }).a = 3;
    }).toThrow();
  });

  it('locks every enabled module to exact bytes and changes identity when code changes', async () => {
    const profile = resolveProfile(
      [
        {
          id: 'example',
          version: '1.0.0',
          peers: cordisHost,
          entries: [
            { id: 'one', name: '@example/one' },
            { id: 'two', name: '@example/two', disabled: true }
          ]
        }
      ],
      cordisHost
    );
    const pin = {
      name: '@example/one',
      version: '1.0.0',
      digest: `sha256:${'a'.repeat(64)}`,
      tenantId: 'test-tenant',
      artifactId: 'artifact-1'
    };
    expect(() => lockProfile(profile, [])).toThrow('no artifact pin');
    expect(() => lockProfile(profile, [{ ...pin, digest: 'latest' }])).toThrow('invalid digest');
    expect(() => lockProfile(profile, [pin, pin])).toThrow('Duplicate artifact pin');
    const deployable = {
      ...profile,
      deployment: { apiEntryIds: ['one'], workerEntryIds: ['one'] }
    };
    const first = lockProfile(deployable, [pin]);
    const upgraded = lockProfile(deployable, [
      { ...pin, version: '1.0.1', digest: `sha256:${'b'.repeat(64)}`, artifactId: 'artifact-2' }
    ]);
    expect(first.id).toBe(upgraded.id);
    expect(first.publicationId).not.toBe(upgraded.publicationId);

    const store = new InMemoryCompositionPublicationStore();
    const verified = async () => {};
    await store.save(first);
    await store.save(upgraded);
    const altered = structuredClone(first);
    (altered.entries[0] as { config?: unknown }).config = { tampered: true };
    await expect(store.save(altered)).rejects.toThrow('integrity validation');
    const firstOwner = await store.claim('api', first.publicationId, 'node-a', new Date(), 60_000);
    expect(await store.ready(firstOwner, new Date())).toBe(true);
    const firstApiOwner = await store.claim(
      'api',
      first.publicationId,
      'api-a',
      new Date(),
      60_000,
      'api'
    );
    expect(await store.ready(firstApiOwner, new Date())).toBe(true);
    const nextOwner = await store.claim(
      'api',
      upgraded.publicationId,
      'node-b',
      new Date(),
      60_000
    );
    expect(await store.ready(nextOwner, new Date())).toBe(true);
    const nextApiOwner = await store.claim(
      'api',
      upgraded.publicationId,
      'api-b',
      new Date(),
      60_000,
      'api'
    );
    expect(await store.ready(nextApiOwner, new Date())).toBe(true);
    expect(
      await store.publish('api', 0, first.publicationId, verified, firstApiOwner)
    ).toMatchObject({
      generation: 1,
      publicationId: first.publicationId
    });
    expect(
      await store.publish('api', 0, upgraded.publicationId, verified, nextApiOwner)
    ).toBeNull();
    expect(
      await store.publish('api', 1, upgraded.publicationId, verified, nextApiOwner)
    ).toMatchObject({
      generation: 2,
      publicationId: upgraded.publicationId
    });
    expect((await store.get(first.publicationId))?.artifacts).toEqual([pin]);
    expect((await store.head('worker')).generation).toBe(0);
  });
});

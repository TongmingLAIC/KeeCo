import { createHash } from 'node:crypto';
import { Context } from '@keeco/cordis';
import { expect, it, vi } from 'vitest';
import {
  InMemoryCompositionPublicationStore,
  cordisHost,
  lockProfile,
  prepareOwnedPublishedComposition,
  resolveProfile
} from '@keeco/plugins';

const code = Buffer.from('trusted-plugin-release-1');
const digest = `sha256:${createHash('sha256').update(code).digest('hex')}`;
const scope = 'tenant-workspace';
const profile = lockProfile(
  {
    ...resolveProfile(
      [
        {
          id: 'test-bundle',
          version: '1.0.0',
          peers: cordisHost,
          entries: [{ id: 'test-plugin', name: '@test/plugin' }]
        }
      ],
      cordisHost
    ),
    deployment: { apiEntryIds: ['test-plugin'], workerEntryIds: ['test-plugin'] }
  },
  [{ name: '@test/plugin', version: '1.0.0', digest, tenantId: 'tenant', artifactId: 'artifact' }]
);

function trustedModule(effect: () => () => void, failActivation = false) {
  return {
    name: '@test/plugin',
    version: '1.0.0',
    digest,
    plugin: {
      apply(ctx: Context) {
        ctx.effect(effect);
        if (failActivation) throw new Error('candidate activation failed');
      }
    },
    readCode: async function* () {
      yield code;
    }
  };
}

it('claims, verifies, activates and acknowledges a published owner before admission', async () => {
  const store = new InMemoryCompositionPublicationStore();
  await store.save(profile);
  const apiOwner = await store.claim(
    scope,
    profile.publicationId,
    'api-1',
    new Date(),
    60_000,
    'api'
  );
  expect(await store.ready(apiOwner, new Date())).toBe(true);
  let active = 0;
  const owner = await prepareOwnedPublishedComposition({
    store,
    context: new Context(),
    scope,
    publicationId: profile.publicationId,
    ownerId: 'worker-1',
    leaseTtlMs: 60_000,
    modules: [
      trustedModule(() => {
        active += 1;
        return () => {
          active -= 1;
        };
      })
    ],
    verifyArtifact: async () => undefined
  });
  expect(active).toBe(1);
  expect(await store.isReady(owner.claim, new Date())).toBe(false);
  await expect(
    store.publish(scope, 0, profile.publicationId, async () => undefined, apiOwner)
  ).rejects.toThrow('no ready execution owner');
  expect(await owner.acknowledgeReady()).toBe(true);
  expect(await store.isReady(owner.claim, new Date())).toBe(true);
  expect(
    (await store.publish(scope, 0, profile.publicationId, async () => undefined, apiOwner))
      ?.generation
  ).toBe(1);
  expect(await owner.dispose()).toBe(true);
  expect(await owner.dispose()).toBe(true);
  expect(active).toBe(0);
  expect(await store.isReady(owner.claim, new Date())).toBe(false);
  expect(await store.beginRelease(apiOwner, new Date())).toBe(true);
  expect(await store.released(apiOwner, new Date())).toBe(true);
});

it('releases a claim after byte verification fails without marking it ready', async () => {
  const store = new InMemoryCompositionPublicationStore();
  await store.save(profile);
  await expect(
    prepareOwnedPublishedComposition({
      store,
      context: new Context(),
      scope,
      publicationId: profile.publicationId,
      ownerId: 'worker-1',
      leaseTtlMs: 60_000,
      modules: [trustedModule(() => () => undefined)],
      verifyArtifact: async () => {
        throw new Error('retained bytes drifted');
      }
    })
  ).rejects.toThrow('retained bytes drifted');
  expect(await store.unconfirmed(scope, new Date(Date.now() + 61_000))).toEqual([]);
  const next = await store.claim(scope, profile.publicationId, 'worker-1', new Date(), 60_000);
  expect(next.fence).toBe(2);
});

it('releases the preparing claim when Cordis refuses candidate activation', async () => {
  const store = new InMemoryCompositionPublicationStore();
  await store.save(profile);
  await expect(
    prepareOwnedPublishedComposition({
      store,
      context: new Context(),
      scope,
      publicationId: profile.publicationId,
      ownerId: 'worker-1',
      leaseTtlMs: 60_000,
      modules: [trustedModule(() => () => undefined, true)],
      verifyArtifact: async () => undefined
    })
  ).rejects.toThrow();
  expect(await store.unconfirmed(scope, new Date(Date.now() + 61_000))).toEqual([]);
});

it('marks a lost owner lease and stops renewing it', async () => {
  class LostLeaseStore extends InMemoryCompositionPublicationStore {
    attempts = 0;

    override async renew(): Promise<boolean> {
      this.attempts += 1;
      return false;
    }
  }
  const store = new LostLeaseStore();
  await store.save(profile);
  let lost = 0;
  const owner = await prepareOwnedPublishedComposition({
    store,
    context: new Context(),
    scope,
    publicationId: profile.publicationId,
    ownerId: 'worker-1',
    leaseTtlMs: 1_000,
    modules: [trustedModule(() => () => undefined)],
    verifyArtifact: async () => undefined,
    onLeaseLost: () => {
      lost += 1;
    }
  });
  expect(await owner.acknowledgeReady()).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(owner.leaseLost).toBe(true);
  expect(await owner.acknowledgeReady()).toBe(false);
  expect(store.attempts).toBe(1);
  expect(lost).toBe(1);
  expect(await owner.dispose()).toBe(true);
});

it('keeps the candidate mounted and renewing while bound Runs block release', async () => {
  class DrainingStore extends InMemoryCompositionPublicationStore {
    blocked = true;
    renewals = 0;

    override async beginRelease(
      ...args: Parameters<InMemoryCompositionPublicationStore['beginRelease']>
    ): Promise<boolean> {
      return this.blocked ? false : super.beginRelease(...args);
    }

    override async renew(
      ...args: Parameters<InMemoryCompositionPublicationStore['renew']>
    ): Promise<boolean> {
      this.renewals += 1;
      return super.renew(...args);
    }
  }
  const store = new DrainingStore();
  await store.save(profile);
  let active = 0;
  const owner = await prepareOwnedPublishedComposition({
    store,
    context: new Context(),
    scope,
    publicationId: profile.publicationId,
    ownerId: 'worker-1',
    leaseTtlMs: 1_000,
    modules: [
      trustedModule(() => {
        active += 1;
        return () => {
          active -= 1;
        };
      })
    ],
    verifyArtifact: async () => undefined
  });
  expect(await owner.acknowledgeReady()).toBe(true);
  let executionStops = 0;
  const stopExecution = async () => {
    executionStops += 1;
    expect(await store.isReady(owner.claim, new Date())).toBe(false);
  };
  expect(await owner.dispose(stopExecution)).toBe(false);
  expect(executionStops).toBe(0);
  expect(active).toBe(1);
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(store.renewals).toBeGreaterThan(0);
  store.blocked = false;
  expect(await owner.dispose(stopExecution)).toBe(true);
  expect(executionStops).toBe(1);
  expect(active).toBe(0);
});

it('does not report lease loss during slow fenced owner cleanup', async () => {
  vi.useFakeTimers();
  try {
    const store = new InMemoryCompositionPublicationStore();
    await store.save(profile);
    const lost = vi.fn();
    const owner = await prepareOwnedPublishedComposition({
      store,
      context: new Context(),
      scope,
      publicationId: profile.publicationId,
      ownerId: 'worker-slow-release',
      leaseTtlMs: 1_000,
      modules: [trustedModule(() => () => undefined)],
      verifyArtifact: async () => undefined,
      onLeaseLost: lost
    });
    expect(await owner.acknowledgeReady()).toBe(true);
    let startedCleanup!: () => void;
    const cleanupStarted = new Promise<void>((resolve) => {
      startedCleanup = resolve;
    });
    let finishCleanup!: () => void;
    const cleanupFinished = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    const closing = owner.dispose(async () => {
      startedCleanup();
      await cleanupFinished;
    });
    await cleanupStarted;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(lost).not.toHaveBeenCalled();
    expect(owner.leaseLost).toBe(false);
    finishCleanup();
    expect(await closing).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

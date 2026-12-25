import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
  cordisHost,
  InMemoryCompositionPublicationStore,
  lockProfile,
  resolveProfile
} from '@keeco/plugins';
import { prepareMountedPublishedApiAdmission } from '../apps/api/src/published-admission.js';

it('withdraws API admission when its real Fiber disappears and keeps failed cleanup unconfirmed', async () => {
  const code = Buffer.from('compiled API module');
  const digest = `sha256:${createHash('sha256').update(code).digest('hex')}`;
  const mountedEntries = [{ id: 'api-entry', name: '@test/api' }];
  const profile = lockProfile(
    {
      ...resolveProfile(
        [{ id: 'api-test', version: '1.0.0', peers: cordisHost, entries: mountedEntries }],
        cordisHost
      ),
      deployment: { apiEntryIds: ['api-entry'], workerEntryIds: ['api-entry'] }
    },
    [{ name: '@test/api', version: '1.0.0', digest, tenantId: 'tenant', artifactId: 'code' }]
  );
  const store = new InMemoryCompositionPublicationStore();
  await store.save(profile);
  let active = true;
  const candidate = await prepareMountedPublishedApiAdmission({
    store,
    profile,
    mountedEntries,
    composition: {
      snapshot: () => [{ id: 'api-entry', name: '@test/api', active }]
    },
    modules: [
      {
        name: '@test/api',
        version: '1.0.0',
        digest,
        readCode: async function* () {
          yield code;
        }
      }
    ],
    verifyArtifact: async () => undefined,
    scope: 'scope',
    ownerId: 'api-owner',
    leaseTtlMs: 1_000
  });
  expect(await candidate.ownerFor('scope', profile.publicationId)).toEqual(candidate.claim);
  active = false;
  expect(await candidate.ownerFor('scope', profile.publicationId)).toBeNull();
  await candidate.beginClose();
  await candidate.confirmClose(false);
  expect(await store.isReady(candidate.claim, new Date())).toBe(false);
  expect(await store.unconfirmed('scope', new Date())).toEqual([
    expect.objectContaining({ ownerId: 'api-owner', state: 'release_failed' })
  ]);
});

it('expires a persistently unrenewable API owner and reports lease loss once', async () => {
  vi.useFakeTimers();
  const code = Buffer.from('published API lease fixture');
  const digest = `sha256:${createHash('sha256').update(code).digest('hex')}`;
  const entries = [{ id: 'api', name: '@fixture/api' }];
  const profile = lockProfile(
    {
      ...resolveProfile(
        [{ id: 'fixture', version: '1.0.0', peers: cordisHost, entries }],
        cordisHost
      ),
      deployment: { apiEntryIds: ['api'], workerEntryIds: ['api'] }
    },
    [{ name: '@fixture/api', version: '1.0.0', digest, tenantId: 'tenant', artifactId: 'code' }]
  );
  const store = new InMemoryCompositionPublicationStore();
  await store.save(profile);
  const lost = vi.fn();
  const admission = await prepareMountedPublishedApiAdmission({
    store,
    profile,
    mountedEntries: entries,
    composition: { snapshot: () => [{ id: 'api', name: '@fixture/api', active: true }] },
    modules: [
      {
        name: '@fixture/api',
        version: '1.0.0',
        digest,
        readCode: async function* () {
          yield code;
        }
      }
    ],
    verifyArtifact: async () => {},
    scope: 'scope',
    ownerId: 'unrenewable',
    leaseTtlMs: 1_000,
    onLeaseLost: lost
  });
  vi.spyOn(store, 'renew').mockRejectedValue(new Error('database unavailable'));
  try {
    await vi.advanceTimersByTimeAsync(1_500);
    expect(lost).toHaveBeenCalledTimes(1);
    expect(await admission.ownerFor('scope', profile.publicationId)).toBeNull();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(lost).toHaveBeenCalledTimes(1);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

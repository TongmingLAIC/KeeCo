import { describe, expect, it } from 'vitest';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  ProviderCredentialResolver,
  resealProviderCredentials,
  type ModelCatalogStore,
  type ProviderPatch,
  type ProviderRecord
} from '@keeco/model-gateway';
import { applyProviderPatch } from '../packages/model-gateway/src/catalog/record-patches.js';

/**
 * P1 rotation closure: stored provider credentials sealed by a retired master
 * key are re-sealed under the active key, per provider, without a second
 * credential authority. Asserted:
 *
 *  - only stale rows are rewritten; active-key rows and empty rows are counted
 *    but never touched;
 *  - a second run rewrites nothing (idempotent);
 *  - one unreadable row is a typed failure, not a batch abort, and the row is
 *    left exactly as it was;
 *  - store failures are reported per provider and never escape;
 *  - the scan covers every page, not just the first.
 *
 * Test keys are generated per box (`generateMasterKey`), never real material.
 */

type Store = Pick<ModelCatalogStore, 'listProviders' | 'updateProvider'>;

const provider = (id: string, credentialRef: string): ProviderRecord => ({
  id,
  tenantId: 'tenant-a',
  providerKey: id,
  name: id,
  baseUrl: 'https://provider.test/v1',
  credentialRef,
  rpmLimit: null,
  tpmLimit: null,
  spendLimitMicros: null,
  status: 'active',
  ownerUserId: null,
  createdAt: new Date('2026-10-01T00:00:00.000Z'),
  updatedAt: new Date('2026-10-01T00:00:00.000Z')
});

interface FakeStoreOptions {
  readonly failUpdateFor?: ReadonlySet<string>;
  readonly hideFromUpdate?: ReadonlySet<string>;
}

class FakeStore implements Store {
  constructor(
    public rows: ProviderRecord[],
    private readonly options: FakeStoreOptions = {}
  ) {}

  updates: Array<{ id: string; patch: ProviderPatch }> = [];

  async listProviders(
    _tenantId: string,
    options: { ownerUserId?: string | null; page?: { limit: number; offset: number } } = {}
  ): Promise<ProviderRecord[]> {
    const page = options.page;
    if (page === undefined) return [...this.rows];
    return this.rows.slice(page.offset, page.offset + page.limit);
  }

  async updateProvider(
    _tenantId: string,
    id: string,
    patch: ProviderPatch
  ): Promise<ProviderRecord | null> {
    if (this.options.failUpdateFor?.has(id)) throw new Error('store exploded');
    if (this.options.hideFromUpdate?.has(id)) return null;
    const existing = this.rows.find((row) => row.id === id);
    if (!existing) return null;
    const updated = { ...applyProviderPatch(existing, patch), updatedAt: new Date() };
    this.rows = this.rows.map((row) => (row.id === id ? updated : row));
    this.updates.push({ id, patch });
    return updated;
  }
}

/** One rotation: rows sealed by `previous`, box that can read both keys. */
const rotation = () => {
  const previous = generateMasterKey();
  const active = generateMasterKey();
  const oldBox = new SecretsBox({ masterKey: previous });
  const rotated = new SecretsBox({ masterKey: active, previousMasterKeys: [previous] });
  return {
    oldBox,
    rotated,
    credentials: new ProviderCredentialResolver(rotated)
  };
};

const tamper = (sealed: string): string => {
  const raw = Buffer.from(sealed, 'base64');
  raw[raw.length - 1] = raw[raw.length - 1]! ^ 0xff;
  return raw.toString('base64');
};

describe('provider credential re-seal (P1 rotation)', () => {
  it('rewrites only rows sealed by a retired key', async () => {
    const { oldBox, rotated, credentials } = rotation();
    const stale = oldBox.encrypt('sk-stale');
    const fresh = rotated.encrypt('sk-fresh');
    const store = new FakeStore([
      provider('p-stale', stale),
      provider('p-fresh', fresh),
      provider('p-empty', '')
    ]);

    const report = await resealProviderCredentials({
      store,
      credentials,
      tenantId: 'tenant-a'
    });

    expect(report).toEqual({
      scanned: 3,
      resealed: 1,
      current: 1,
      withoutCredential: 1,
      failures: []
    });
    expect(store.updates.map((update) => update.id)).toEqual(['p-stale']);
    const rewritten = store.rows.find((row) => row.id === 'p-stale')!.credentialRef;
    expect(credentials.needsReencryption(provider('p-stale', rewritten))).toBe(false);
    expect(credentials.resolve(provider('p-stale', rewritten))).toBe('sk-stale');
    // The active-key row is untouched byte for byte.
    expect(store.rows.find((row) => row.id === 'p-fresh')!.credentialRef).toBe(fresh);
  });

  it('is idempotent: a second run rewrites nothing', async () => {
    const { oldBox, credentials } = rotation();
    const store = new FakeStore([provider('p-1', oldBox.encrypt('sk-1'))]);

    const first = await resealProviderCredentials({ store, credentials, tenantId: 'tenant-a' });
    const second = await resealProviderCredentials({ store, credentials, tenantId: 'tenant-a' });

    expect(first.resealed).toBe(1);
    expect(second).toMatchObject({ scanned: 1, resealed: 0, current: 1, failures: [] });
    expect(store.updates).toHaveLength(1);
    expect(credentials.resolve(store.rows[0]!)).toBe('sk-1');
  });

  it('reports an unreadable row instead of aborting the batch', async () => {
    const { oldBox, credentials } = rotation();
    const broken = tamper(oldBox.encrypt('sk-broken'));
    const store = new FakeStore([
      provider('p-broken', broken),
      provider('p-good', oldBox.encrypt('sk-good'))
    ]);

    const report = await resealProviderCredentials({ store, credentials, tenantId: 'tenant-a' });

    expect(report.resealed).toBe(1);
    expect(report.failures).toEqual([{ providerId: 'p-broken', reason: 'credential_unreadable' }]);
    expect(store.updates.map((update) => update.id)).toEqual(['p-good']);
    // The broken row keeps its exact ciphertext; this pass never rewrites it.
    expect(store.rows.find((row) => row.id === 'p-broken')!.credentialRef).toBe(broken);
  });

  it('classifies store failures and vanished rows without throwing', async () => {
    const { oldBox, credentials } = rotation();
    const store = new FakeStore(
      [
        provider('p-1', oldBox.encrypt('sk-1')),
        provider('p-2', oldBox.encrypt('sk-2')),
        provider('p-3', oldBox.encrypt('sk-3'))
      ],
      { failUpdateFor: new Set(['p-1']), hideFromUpdate: new Set(['p-2']) }
    );

    const report = await resealProviderCredentials({ store, credentials, tenantId: 'tenant-a' });

    expect(report.resealed).toBe(1);
    expect(report.failures).toEqual([
      { providerId: 'p-1', reason: 'store_failed' },
      { providerId: 'p-2', reason: 'provider_gone' }
    ]);
  });

  it('scans every page and fires the host hook once per rewritten provider', async () => {
    const { oldBox, credentials } = rotation();
    const store = new FakeStore(
      Array.from({ length: 5 }, (_, index) => provider(`p-${index}`, oldBox.encrypt(`sk-${index}`)))
    );
    const seen: string[] = [];

    const report = await resealProviderCredentials({
      store,
      credentials,
      tenantId: 'tenant-a',
      pageSize: 2,
      onResealed: (providerId) => seen.push(providerId)
    });

    expect(report).toMatchObject({ scanned: 5, resealed: 5, failures: [] });
    expect(seen).toEqual(['p-0', 'p-1', 'p-2', 'p-3', 'p-4']);
  });
});

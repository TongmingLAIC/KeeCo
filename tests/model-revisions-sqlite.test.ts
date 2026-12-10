import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  SqlModelPublicationRevisionStore,
  modelPublicationRevisionOf,
  type ModelPublicationRevision
} from '@keeco/model-gateway';
import { openSqliteModelPublicationRevisionStore } from './helpers/local-stores.js';

/**
 * Desktop publication revisions. A revision row is written once and every
 * read RE-DERIVES the digest from the snapshot: a tampered row or a forged
 * key is refused, never trusted. Digests are tenant-bound, so one tenant can
 * never resolve another's publication by copying its digest.
 */

const hex = (fill: string) => fill.repeat(64);
const pin = () => ({
  modelId: 'acme/large',
  catalogId: 'm1',
  providerId: 'p1',
  providerRouteId: 'r1',
  providerKey: 'acme',
  baseUrl: 'https://api.acme.test/v1',
  upstreamModelId: 'acme-large',
  ingressProtocol: 'openai.chat',
  upstreamProtocol: 'openai.chat',
  routeStrategy: 'native' as const,
  rpmLimit: 60,
  tpmLimit: 10_000,
  contextWindowTokens: 128_000,
  modelOutputTokens: 8_192,
  complianceTags: ['internal'],
  routeRevisionDigest: `sha256:${hex('a')}`,
  policyDigest: `sha256:${hex('b')}`
});

const revision = (tenantId = 'tenant-a'): ModelPublicationRevision =>
  modelPublicationRevisionOf(tenantId, pin());

let directory: string;
let database: SqliteDatabase;
let store: SqlModelPublicationRevisionStore;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'keeco-model-revisions-'));
  database = await SqliteDatabase.open(join(directory, 'catalog.db'));
  store = await openSqliteModelPublicationRevisionStore(database);
});

afterEach(async () => {
  await database.close();
  await rm(directory, { recursive: true, force: true });
});

describe('publication revisions', () => {
  it('round-trips a captured revision and scopes reads by tenant', async () => {
    const captured = revision();
    expect(captured.revisionDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    await store.save('tenant-a', captured);
    expect(await store.read('tenant-a', captured.revisionDigest)).toEqual(captured);
    expect(await store.read('tenant-b', captured.revisionDigest)).toBeNull();
    expect(await store.read('tenant-a', `sha256:${hex('0')}`)).toBeNull();
  });

  it('preserves unknown limits and capacities instead of collapsing them to zero', async () => {
    const unknown = modelPublicationRevisionOf('tenant-a', {
      ...pin(),
      rpmLimit: null,
      tpmLimit: null,
      contextWindowTokens: null,
      modelOutputTokens: null
    });
    expect(unknown).toMatchObject({
      rpmLimit: null,
      tpmLimit: null,
      contextWindowTokens: null,
      modelOutputTokens: null
    });
    // Unknown and explicitly zero are different publication facts.
    const zero = modelPublicationRevisionOf('tenant-a', {
      ...pin(),
      rpmLimit: 0,
      tpmLimit: 0,
      contextWindowTokens: 0,
      modelOutputTokens: 0
    });
    expect(unknown.revisionDigest).not.toBe(zero.revisionDigest);
    expect(unknown.revisionDigest).not.toBe(revision().revisionDigest);
    await store.save('tenant-a', unknown);
    expect(await store.read('tenant-a', unknown.revisionDigest)).toEqual(unknown);
  });

  it('binds the digest to the tenant', async () => {
    const a = revision('tenant-a');
    const b = revision('tenant-b');
    expect(a.revisionDigest).not.toBe(b.revisionDigest);
    await store.save('tenant-a', a);
    // Tenant B knowing tenant A's digest learns nothing.
    expect(await store.read('tenant-b', a.revisionDigest)).toBeNull();
  });

  it('is idempotent for the same immutable revision', async () => {
    const captured = revision();
    await store.save('tenant-a', captured);
    await store.save('tenant-a', captured);
    const rows = await database.query(
      'SELECT COUNT(*) AS count FROM model_publication_revisions WHERE tenant_id=?',
      ['tenant-a']
    );
    expect(Number(rows.rows[0]?.['count'])).toBe(1);
    expect(await store.read('tenant-a', captured.revisionDigest)).toEqual(captured);
  });

  it('refuses a forged digest instead of trusting the stored key', async () => {
    const captured = revision();
    await expect(
      store.save('tenant-a', {
        ...captured,
        revisionDigest: `sha256:${hex('c')}`
      })
    ).rejects.toThrow('Model publication revision integrity failure');
  });

  it('refuses a snapshot whose content no longer derives the stored digest', async () => {
    const captured = revision();
    await store.save('tenant-a', captured);
    await database.query(
      'UPDATE model_publication_revisions SET snapshot=? WHERE tenant_id=? AND revision_digest=?',
      [JSON.stringify({ ...pin(), catalogId: 'm_swapped' }), 'tenant-a', captured.revisionDigest]
    );
    await expect(store.read('tenant-a', captured.revisionDigest)).rejects.toThrow(
      'Model publication revision integrity failure'
    );
  });

  it('refuses a corrupt snapshot rather than reserializing garbage', async () => {
    const captured = revision();
    await store.save('tenant-a', captured);
    // Two independent guards, asserted separately because they cover
    // different shapes. The live table refuses non-JSON at write time (the
    // CHECK); the read path still re-parses and refuses garbage that predates
    // the constraint — a table created by an older host or another tool.
    await expect(
      database.query(
        'UPDATE model_publication_revisions SET snapshot=? WHERE tenant_id=? AND revision_digest=?',
        ['{not json', 'tenant-a', captured.revisionDigest]
      )
    ).rejects.toThrow(/json_valid/);
    const legacy = await SqliteDatabase.open(join(directory, 'legacy.db'));
    try {
      await legacy.query(
        `CREATE TABLE model_publication_revisions (
          tenant_id TEXT NOT NULL,
          revision_digest TEXT NOT NULL,
          catalog_id TEXT NOT NULL,
          snapshot TEXT NOT NULL,
          PRIMARY KEY(tenant_id,revision_digest)
        )`
      );
      await legacy.query('INSERT INTO model_publication_revisions VALUES(?,?,?,?)', [
        'tenant-a',
        captured.revisionDigest,
        captured.catalogId,
        '{not json'
      ]);
      const legacyStore = await openSqliteModelPublicationRevisionStore(legacy);
      await expect(legacyStore.read('tenant-a', captured.revisionDigest)).rejects.toThrow(
        'Model publication revision integrity failure'
      );
    } finally {
      await legacy.close();
    }
  });
});

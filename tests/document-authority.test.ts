import { testDocumentContent } from './helpers/document-content.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { isEntityId } from '@keeco/ids';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  InMemoryDocumentStore,
  SqlDocumentStore,
  codeArtifactId,
  createDocumentVersionReader,
  documentDigest,
  invocationArgumentsDigest,
  validGrant,
  validXlsxGrantRange,
  zeroGrant,
  zeroInvocationScope,
  type DocumentCommitRequest,
  type DocumentProposal,
  type DocumentRevision,
  type DocumentStore,
  type HostClaims
} from '@keeco/document';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * P14 batch 1 contract: document authority (legacy CommitBatch / Transact /
 * Read* / receipt idempotency). Runs identically against the in-memory and
 * PostgreSQL adapters. Digests are bare 64-char lowercase hex (legacy
 * document stance, no `sha256:` prefix).
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const ACTOR = { tenantId: 't1', userId: 'owner-1' };
const hex = (fill: string) => fill.repeat(64);

function revision(
  documentId: string,
  version: number,
  body: string,
  format = 'docx'
): DocumentRevision {
  const content = Buffer.from(body, 'utf8');
  return {
    id: documentId,
    version,
    content,
    digest: documentDigest(content),
    format: format as DocumentRevision['format'],
    sourceName: ''
  };
}

function commitRequest(
  expectedVersion: number,
  key: string,
  overrides: Partial<DocumentCommitRequest> = {}
): DocumentCommitRequest {
  return {
    expectedVersion,
    revision: null,
    proposals: [],
    receipt: { key, digest: hex('a'), response: { ok: true } },
    ...overrides
  };
}

function proposal(
  id: string,
  baseVersion: number,
  status: DocumentProposal['status'] = 'pending'
): DocumentProposal {
  const content = Buffer.from(`proposal-${id}`, 'utf8');
  return { id, baseVersion, digest: documentDigest(content), content, metadata: {}, status };
}

function expectRevision(actual: DocumentRevision, expected: DocumentRevision): void {
  expect({ ...actual, content: new Uint8Array(actual.content) }).toEqual({
    ...expected,
    content: new Uint8Array(expected.content)
  });
}

function contractSuite(label: string, make: () => Promise<DocumentStore>): void {
  describe(`document authority (${label})`, () => {
    it('resolves overlapping alias groups atomically without deadlock or duplicate allocation', async () => {
      const store = await make();
      const first = { aliasDigest: hex('a'), legacyDocumentId: 'office-old-alias' };
      const second = { aliasDigest: hex('b'), legacyDocumentId: 'office-canonical-alias' };
      const ids = await Promise.all(
        Array.from({ length: 8 }, (_, index) => {
          const [primary, alternate] = index % 2 ? [first, second] : [second, first];
          return store.resolveIdentity(ACTOR, primary!.aliasDigest, primary!.legacyDocumentId, [
            alternate!
          ]);
        })
      );
      expect(new Set(ids).size).toBe(1);
      expect(isEntityId(ids[0])).toBe(true);
      expect(await store.resolveIdentity(ACTOR, second.aliasDigest, second.legacyDocumentId)).toBe(
        ids[0]
      );
    });

    it('refuses to merge independently saved historical documents and preserves both revisions', async () => {
      const store = await make();
      const left = revision('office-left', 1, 'left human changes');
      const right = revision('office-right', 1, 'right human changes');
      for (const document of [left, right])
        await store.commitBatch(
          ACTOR,
          document.id,
          commitRequest(0, document.id, { revision: document })
        );
      await expect(
        store.resolveIdentity(ACTOR, hex('e'), left.id, [
          { aliasDigest: hex('f'), legacyDocumentId: right.id }
        ])
      ).rejects.toMatchObject({ code: 'document_identity_conflict' });
      expectRevision(await store.readDocument(ACTOR, left.id, 0), left);
      expectRevision(await store.readDocument(ACTOR, right.id, 0), right);
      expect(await store.resolveIdentity(ACTOR, hex('e'), left.id)).toBe(left.id);
      expect(await store.resolveIdentity(ACTOR, hex('f'), right.id)).toBe(right.id);
      await expect(
        store.resolveIdentity(ACTOR, hex('e'), left.id, [
          { aliasDigest: hex('f'), legacyDocumentId: right.id }
        ])
      ).rejects.toMatchObject({ code: 'document_identity_conflict' });
    });

    it('allocates one owner-scoped UUIDv7 across concurrent alias resolution and failed creation', async () => {
      const store = await make();
      const ids = await Promise.all(
        Array.from({ length: 8 }, () =>
          store.resolveIdentity(ACTOR, hex('c'), 'office-legacy-missing')
        )
      );
      expect(new Set(ids).size).toBe(1);
      expect(isEntityId(ids[0])).toBe(true);
      await expect(store.readDocument(ACTOR, ids[0]!, 0)).rejects.toMatchObject({
        code: 'document_not_found'
      });
      expect(await store.resolveIdentity(ACTOR, hex('c'), 'office-legacy-missing')).toBe(ids[0]);
      expect(
        await store.resolveIdentity(
          { ...ACTOR, userId: 'other' },
          hex('c'),
          'office-legacy-missing'
        )
      ).not.toBe(ids[0]);
      expect(
        await store.resolveIdentity(
          { ...ACTOR, tenantId: 'other' },
          hex('c'),
          'office-legacy-missing'
        )
      ).not.toBe(ids[0]);
    });

    it('keeps historical document IDs and references instead of rewriting revisions', async () => {
      const store = await make();
      const historical = revision('office-historical', 1, 'preserved historical bytes');
      await store.commitBatch(
        ACTOR,
        historical.id,
        commitRequest(0, 'legacy-create', { revision: historical })
      );
      const bound = await store.resolveIdentity(ACTOR, hex('d'), historical.id);
      expect(bound).toBe(historical.id);
      expectRevision(await store.readDocument(ACTOR, bound, 1), historical);
      expect((await store.readReceipt(ACTOR, bound, 'legacy-create')).response).toEqual({
        ok: true
      });
      expect(
        isEntityId(
          await store.resolveIdentity({ ...ACTOR, userId: 'other' }, hex('d'), historical.id)
        )
      ).toBe(true);
    });

    it('creates the first revision atomically with its receipt', async () => {
      const store = await make();
      const result = await store.commitBatch(
        ACTOR,
        'doc-1',
        commitRequest(0, 'key-1', { revision: revision('doc-1', 1, 'v1 body') })
      );
      expect(result.replayed).toBe(false);
      expect(result.receipt.key).toBe('key-1');

      const latest = await store.readDocument(ACTOR, 'doc-1', 0);
      expect(latest.version).toBe(1);
      expect(Buffer.from(latest.content).toString('utf8')).toBe('v1 body');
      expect(latest.format).toBe('docx');
      const exact = await store.readDocument(ACTOR, 'doc-1', 1);
      expect(exact.digest).toBe(latest.digest);
      const receipt = await store.readReceipt(ACTOR, 'doc-1', 'key-1');
      expect(receipt.digest).toBe(hex('a'));
      expect(receipt.response).toEqual({ ok: true });
    });

    it('replays the same key without rewriting; a different input with the same key fails', async () => {
      const store = await make();
      await store.commitBatch(
        ACTOR,
        'doc-1',
        commitRequest(0, 'key-1', { revision: revision('doc-1', 1, 'v1 body') })
      );
      const replay = await store.commitBatch(
        ACTOR,
        'doc-1',
        commitRequest(0, 'key-1', { revision: revision('doc-1', 1, 'v1 body') })
      );
      expect(replay.replayed).toBe(true);
      // The replayed revision must not have landed twice.
      const latest = await store.readDocument(ACTOR, 'doc-1', 0);
      expect(latest.version).toBe(1);
      await expect(
        store.commitBatch(
          ACTOR,
          'doc-1',
          commitRequest(0, 'key-1', {
            revision: revision('doc-1', 1, 'different body'),
            receipt: { key: 'key-1', digest: hex('b'), response: { ok: true } }
          })
        )
      ).rejects.toMatchObject({ code: 'document_idempotency_conflict' });
    });

    it('rejects a stale expectedVersion and never overwrites another writer', async () => {
      const store = await make();
      await store.commitBatch(
        ACTOR,
        'doc-1',
        commitRequest(0, 'key-1', { revision: revision('doc-1', 1, 'v1 body') })
      );
      await expect(
        store.commitBatch(
          ACTOR,
          'doc-1',
          commitRequest(0, 'key-2', { revision: revision('doc-1', 1, 'stale') })
        )
      ).rejects.toMatchObject({ code: 'document_version_conflict' });
      await store.commitBatch(
        ACTOR,
        'doc-1',
        commitRequest(1, 'key-2', { revision: revision('doc-1', 2, 'v2 body') })
      );
      const latest = await store.readDocument(ACTOR, 'doc-1', 0);
      expect(latest.version).toBe(2);
      expect(Buffer.from(latest.content).toString('utf8')).toBe('v2 body');
      // History is immutable: version 1 still reads back byte-identical.
      const first = await store.readDocument(ACTOR, 'doc-1', 1);
      expect(Buffer.from(first.content).toString('utf8')).toBe('v1 body');
    });

    it('commits proposals with base-version gating and pending-only transitions', async () => {
      const store = await make();
      // A pending proposal cannot anchor on version 0 (no base revision).
      await expect(
        store.commitBatch(
          ACTOR,
          'doc-1',
          commitRequest(0, 'key-0', { proposals: [proposal('p-0', 0)] })
        )
      ).rejects.toMatchObject({ code: 'document_invalid' });
      await store.commitBatch(
        ACTOR,
        'doc-1',
        commitRequest(0, 'key-1', { revision: revision('doc-1', 1, 'v1 body') })
      );
      await expect(
        store.commitBatch(
          ACTOR,
          'doc-1',
          commitRequest(0, 'key-p', { proposals: [proposal('p-1', 1)] })
        )
      ).rejects.toMatchObject({ code: 'document_version_conflict' });
      await store.commitBatch(
        ACTOR,
        'doc-1',
        commitRequest(1, 'key-2', { proposals: [proposal('p-1', 1)] })
      );
      const listed = await store.listProposals(ACTOR, 'doc-1');
      expect(listed.map((entry) => `${entry.id}:${entry.status}`)).toEqual(['p-1:pending']);

      // Transition requires full row identity; a tampered digest conflicts.
      await expect(
        store.commitBatch(ACTOR, 'doc-1', {
          ...commitRequest(1, 'key-3'),
          proposals: [{ ...proposal('p-1', 1, 'committed'), digest: hex('9') }]
        })
      ).rejects.toMatchObject({ code: 'document_version_conflict' });
      await store.commitBatch(
        ACTOR,
        'doc-1',
        commitRequest(1, 'key-3', { proposals: [proposal('p-1', 1, 'committed')] })
      );
      expect((await store.readProposal(ACTOR, 'doc-1', 'p-1')).status).toBe('committed');
      // Committed proposals are not pending any longer: re-commit conflicts.
      await expect(
        store.commitBatch(
          ACTOR,
          'doc-1',
          commitRequest(1, 'key-4', { proposals: [proposal('p-1', 1, 'rejected')] })
        )
      ).rejects.toMatchObject({ code: 'document_version_conflict' });
    });

    it('lists proposals pending-first, base version descending, bounded to 50', async () => {
      const store = await make();
      await store.commitBatch(
        ACTOR,
        'doc-1',
        commitRequest(0, 'key-1', { revision: revision('doc-1', 1, 'v1 body') })
      );
      await store.commitBatch(
        ACTOR,
        'doc-1',
        commitRequest(1, 'key-2', {
          revision: revision('doc-1', 2, 'v2 body'),
          proposals: [proposal('p-b', 2), proposal('p-a', 1)]
        })
      );
      await store.commitBatch(
        ACTOR,
        'doc-1',
        commitRequest(2, 'key-3', { proposals: [proposal('p-a', 1, 'rejected')] })
      );
      const listed = await store.listProposals(ACTOR, 'doc-1');
      expect(listed.map((entry) => entry.id)).toEqual(['p-b', 'p-a']);
    });

    it('transact: keyed writes replay by receipt; observe mode forbids commit', async () => {
      const store = await make();
      let calls = 0;
      const write = await store.transact(ACTOR, 'doc-1', 'key-1', hex('a'), async (tx) => {
        calls += 1;
        expect(tx.current().version).toBe(0);
        await tx.commit(revision('doc-1', 1, 'v1 body'));
        return { saved: true };
      });
      expect(write).toEqual({ saved: true });
      const replay = await store.transact(ACTOR, 'doc-1', 'key-1', hex('a'), async () => {
        calls += 1;
        return { saved: false };
      });
      expect(replay).toEqual({ saved: true });
      expect(calls).toBe(1);
      await expect(
        store.transact(ACTOR, 'doc-1', 'key-1', hex('b'), async () => ({}))
      ).rejects.toMatchObject({ code: 'document_idempotency_conflict' });

      // Observe mode: no key, no lock, commit rejected.
      const observed = await store.transact(ACTOR, 'doc-1', '', '', async (tx) => {
        expect(tx.current().version).toBe(1);
        await expect(tx.commit(revision('doc-1', 2, 'nope'))).rejects.toMatchObject({
          code: 'document_invalid'
        });
        return { version: tx.current().version };
      });
      expect(observed).toEqual({ version: 1 });
    });

    it('inherits format/sourceName on commit and rejects identity drift', async () => {
      const store = await make();
      const named: DocumentRevision = {
        ...revision('doc-1', 1, 'v1 body', 'text'),
        sourceName: 'notes.txt'
      };
      await store.commitBatch(ACTOR, 'doc-1', commitRequest(0, 'key-1', { revision: named }));
      await store.transact(ACTOR, 'doc-1', 'key-2', hex('b'), async (tx) => {
        // Empty format/sourceName inherit from the current revision.
        await tx.commit({ ...revision('doc-1', 2, 'v2 body', ''), sourceName: '' });
        return true;
      });
      const latest = await store.readDocument(ACTOR, 'doc-1', 0);
      expect(latest.format).toBe('text');
      expect(latest.sourceName).toBe('notes.txt');
      await store.transact(ACTOR, 'doc-1', 'key-3', hex('c'), async (tx) => {
        await expect(tx.commit(revision('doc-1', 3, 'v3 body', 'docx'))).rejects.toMatchObject({
          code: 'document_version_conflict'
        });
        return true;
      });
    });

    it('rejects invalid identities and unknown reads', async () => {
      const store = await make();
      await expect(
        store.readDocument({ tenantId: '', userId: 'u' }, 'doc-1', 0)
      ).rejects.toMatchObject({ code: 'document_invalid' });
      await expect(store.readDocument(ACTOR, 'doc-missing', 0)).rejects.toMatchObject({
        code: 'document_not_found'
      });
      await expect(store.readProposal(ACTOR, 'doc-1', 'p-x')).rejects.toMatchObject({
        code: 'document_not_found'
      });
      await expect(store.readReceipt(ACTOR, 'doc-1', 'k-x')).rejects.toMatchObject({
        code: 'document_not_found'
      });
      // Documents are owner-scoped: another user cannot see them.
      await store.commitBatch(
        ACTOR,
        'doc-1',
        commitRequest(0, 'key-1', { revision: revision('doc-1', 1, 'v1 body') })
      );
      await expect(
        store.readDocument({ tenantId: 't1', userId: 'other' }, 'doc-1', 0)
      ).rejects.toMatchObject({ code: 'document_not_found' });
      await expect(
        store.readDocument({ tenantId: 't2', userId: 'owner-1' }, 'doc-1', 0)
      ).rejects.toMatchObject({ code: 'document_not_found' });
    });

    it('reads exact-version revision metadata as immutable commit evidence', async () => {
      const store = await make();
      await store.commitBatch(
        ACTOR,
        'doc-1',
        commitRequest(0, 'key-1', { revision: revision('doc-1', 1, 'v1 body') })
      );
      await store.commitBatch(
        ACTOR,
        'doc-1',
        commitRequest(1, 'key-2', { revision: revision('doc-1', 2, 'v2 body') })
      );
      const first = await store.readRevisionMetadata(ACTOR, 'doc-1', 1);
      expect(first.actor).toEqual(ACTOR);
      expect(first.documentId).toBe('doc-1');
      expect(first.version).toBe(1);
      expect(first.digest).toBe(documentDigest(Buffer.from('v1 body', 'utf8')));
      expect(first.recordedAt).toBeInstanceOf(Date);
      expect(Number.isNaN(first.recordedAt.getTime())).toBe(false);
      const second = await store.readRevisionMetadata(ACTOR, 'doc-1', 2);
      expect(second.digest).toBe(documentDigest(Buffer.from('v2 body', 'utf8')));
      // Metadata is version-exact: no row, unknown version, and other scopes miss.
      await expect(store.readRevisionMetadata(ACTOR, 'doc-1', 3)).rejects.toMatchObject({
        code: 'document_not_found'
      });
      await expect(store.readRevisionMetadata(ACTOR, 'doc-missing', 1)).rejects.toMatchObject({
        code: 'document_not_found'
      });
      await expect(
        store.readRevisionMetadata({ tenantId: 't1', userId: 'other' }, 'doc-1', 1)
      ).rejects.toMatchObject({ code: 'document_not_found' });
      await expect(
        store.readRevisionMetadata({ tenantId: 't2', userId: 'owner-1' }, 'doc-1', 1)
      ).rejects.toMatchObject({ code: 'document_not_found' });
      // Legacy validity: actor/documentId must be valid and version ≥ 1.
      await expect(store.readRevisionMetadata(ACTOR, 'doc-1', 0)).rejects.toMatchObject({
        code: 'document_invalid'
      });
      await expect(store.readRevisionMetadata(ACTOR, 'doc-1', -1)).rejects.toMatchObject({
        code: 'document_invalid'
      });
      await expect(
        store.readRevisionMetadata({ tenantId: '', userId: 'u' }, 'doc-1', 1)
      ).rejects.toMatchObject({ code: 'document_invalid' });
      await expect(store.readRevisionMetadata(ACTOR, '', 1)).rejects.toMatchObject({
        code: 'document_invalid'
      });
    });
  });
}

contractSuite('memory', () => Promise.resolve(new InMemoryDocumentStore()));

describe('document version evidence reader', () => {
  it('maps missing revisions to null and surfaces committed evidence', async () => {
    const store = new InMemoryDocumentStore();
    const read = createDocumentVersionReader(store);
    expect(await read(ACTOR, 'doc-1', 1)).toBeNull();
    await store.commitBatch(
      ACTOR,
      'doc-1',
      commitRequest(0, 'key-1', { revision: revision('doc-1', 1, 'v1 body') })
    );
    const evidence = await read(ACTOR, 'doc-1', 1);
    expect(evidence).not.toBeNull();
    expect(evidence!.actor).toEqual(ACTOR);
    expect(evidence!.documentId).toBe('doc-1');
    expect(evidence!.version).toBe(1);
    expect(evidence!.digest).toBe(documentDigest(Buffer.from('v1 body', 'utf8')));
    expect(evidence!.recordedAt).toBeInstanceOf(Date);
    // Other scopes stay null; invalid input still fails loudly.
    expect(await read({ tenantId: 't1', userId: 'other' }, 'doc-1', 1)).toBeNull();
    await expect(read(ACTOR, 'doc-1', 0)).rejects.toMatchObject({ code: 'document_invalid' });
  });
});

describe('document domain', () => {
  it('narrows grants strictly per format', () => {
    const base = { ...zeroGrant(), documentId: 'doc-1', version: 2, digest: hex('a') };
    expect(validGrant({ ...base, format: 'pptx', slideId: 'slide-1', elementId: 'el-1' })).toBe(
      true
    );
    expect(validGrant({ ...base, format: 'pptx', elementId: 'el-1' })).toBe(false);
    expect(validGrant({ ...base, format: 'docx', blockId: 'blk-1' })).toBe(true);
    expect(validGrant({ ...base, format: 'docx', slideId: 'slide-1' })).toBe(false);
    expect(validGrant({ ...base, format: 'xlsx', sheetId: 'sheet-1', range: 'A1:B2' })).toBe(true);
    expect(validGrant({ ...base, format: 'xlsx', range: 'A1:B2' })).toBe(false);
    expect(validGrant({ ...base, format: 'text', startCharacter: 0, endCharacter: 10 })).toBe(true);
    expect(validGrant({ ...base, format: 'text', startCharacter: 5, endCharacter: 5 })).toBe(false);
    expect(
      validGrant({
        ...base,
        format: 'pdf',
        page: 3,
        region: {
          coordinateSpace: 'displayedCropPageTopLeftPt',
          xMinPt: 1,
          yMinPt: 1,
          xMaxPt: 5,
          yMaxPt: 9
        }
      })
    ).toBe(true);
    expect(validGrant({ ...base, format: 'pdf', page: 0, annotationId: 'ann-1' })).toBe(false);
    expect(validGrant({ ...base, format: 'epub' })).toBe(false);
  });

  it('parses XLSX grant ranges with the runtime bounds', () => {
    expect(validXlsxGrantRange('A1')).toBe(true);
    expect(validXlsxGrantRange('a1:c3')).toBe(true);
    expect(validXlsxGrantRange('XFD1048576')).toBe(true);
    expect(validXlsxGrantRange('XFE1')).toBe(false);
    expect(validXlsxGrantRange('A1048577')).toBe(false);
    expect(validXlsxGrantRange('B2:A1')).toBe(false);
    expect(validXlsxGrantRange('A1:B2:C3')).toBe(false);
    expect(validXlsxGrantRange('A0')).toBe(false);
  });

  it('binds invocation arguments by semantic JSON, not transport bytes', () => {
    const compact = invocationArgumentsDigest('{"a":1,"b":{"c":[1,2]}}');
    const spaced = invocationArgumentsDigest('{ "b": { "c": [1, 2] }, "a": 1 }');
    expect(compact).toBe(spaced);
    expect(() => invocationArgumentsDigest('[1,2]')).toThrowError(
      expect.objectContaining({ code: 'document_invalid' })
    );
    expect(() => invocationArgumentsDigest('{')).toThrowError(
      expect.objectContaining({ code: 'document_invalid' })
    );
  });

  it('derives code artifact ids only from verified code_project_export claims', () => {
    const claims: HostClaims = {
      actor: { tenantId: 't1', userId: 'owner-1' },
      installationId: 'ins-1',
      turnId: 'turn-1',
      callId: 'call-1',
      grants: [],
      invocation: {
        ...zeroInvocationScope(),
        operation: 'code_project_export',
        effect: 'write'
      },
      idempotencyKey: 'key-1',
      argumentsDigest: hex('a')
    };
    const id = codeArtifactId(claims);
    expect(id).toMatch(/^code-export-[0-9a-f]{40}$/);
    expect(codeArtifactId({ ...claims, idempotencyKey: 'key-2' })).not.toBe(id);
    expect(
      codeArtifactId({ ...claims, invocation: { ...claims.invocation, operation: 'inspect' } })
    ).toBe('');
    expect(
      codeArtifactId({ ...claims, invocation: { ...claims.invocation, documentId: 'doc-1' } })
    ).toBe('');
  });
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('document authority (PostgreSQL)', () => {
  async function makePg(): Promise<DocumentStore> {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = `document_authority_${randomBytes(8).toString('hex')}`;
    const admin = createPool(fileConfig.database, () => {});
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const pool = createPool({ ...fileConfig.database, schema }, () => {});
    cleanup.push(async () => {
      await pool.end();
      try {
        await dropTestSchema(admin, schema);
      } finally {
        await admin.end();
      }
    });
    await migrateTestSchema(pool, schema);
    return new SqlDocumentStore(postgresEngine(pool), testDocumentContent(pool));
  }

  contractSuite('pg', makePg);

  it('checkReady passes on the migrated schema', async () => {
    const store = await makePg();
    await expect(store.checkReady()).resolves.toBeUndefined();
  });
});

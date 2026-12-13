import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { FsObjectStore, SqliteDatabase, type SqliteStatement } from '@keeco/storage';
import {
  DocumentContentStore,
  SqliteDocumentStore,
  documentDigest,
  type DocumentActor,
  type DocumentContentReference
} from '@keeco/document';

type Legacy = { content: Uint8Array; ref: boolean; recordedAt: string };

describe('SQLite JSON document indexes upgrade to relational rows', () => {
  let root: string;
  let db: SqliteDatabase;
  let contents: DocumentContentStore;
  let store: SqliteDocumentStore;
  const actor = { tenantId: newEntityId(), userId: newEntityId() };

  const open = async () => {
    db = await SqliteDatabase.open(join(root, 'index.sqlite'));
    store = new SqliteDocumentStore(db, contents);
  };
  const reopen = async () => {
    await db.close();
    await open();
    await store.initialize();
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'keeco-document-upgrade-'));
    contents = new DocumentContentStore(new FsObjectStore(join(root, 'objects')));
    await open();
    // The schema as hosts kept it before the relational domains.
    const migrate = db.migrate.bind(db);
    const legacy = vi
      .spyOn(db, 'migrate')
      .mockImplementation(async (domain, version, statements) =>
        domain.startsWith('document-relational') ? undefined : migrate(domain, version, statements)
      );
    await store.initialize();
    legacy.mockRestore();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await db?.close();
    await rm(root, { recursive: true, force: true });
  });

  async function legacyIndex(
    owner: DocumentActor,
    id: string,
    revisions: Legacy[],
    options: { compressed: boolean; proposals?: boolean }
  ) {
    const scope = JSON.stringify([owner.tenantId, owner.userId, id]);
    const stored = async (content: Uint8Array, ref: boolean) =>
      ref
        ? ((await contents.put(owner, id, content)) as DocumentContentReference)
        : { type: 'Buffer', data: [...content] };
    const proposalContent = Buffer.from(`proposal for ${id}`);
    const proposals = options.proposals
      ? [
          [
            'proposal-pending',
            {
              baseVersion: revisions.length,
              digest: documentDigest(proposalContent),
              content: await stored(proposalContent, true),
              metadata: { title: 'pending', nested: { b: 2, a: 1 } },
              status: 'pending'
            }
          ],
          [
            'proposal-rejected',
            {
              baseVersion: 1,
              digest: documentDigest(proposalContent),
              content: await stored(proposalContent, false),
              metadata: ['rejected'],
              status: 'rejected'
            }
          ]
        ]
      : [];
    const receipts = [
      [
        scope,
        revisions.map((revision, index) => [
          `save-${index + 1}`,
          {
            key: `save-${index + 1}`,
            digest: documentDigest(revision.content),
            response: { version: index + 1, inspection: { pages: [index] } }
          }
        ])
      ]
    ];
    const foreign = JSON.stringify([owner.tenantId, newEntityId(), id]);
    return JSON.stringify({
      ...(options.compressed ? { storage: 'document-index-v2' } : {}),
      revisions: [
        [
          scope,
          await Promise.all(
            revisions.map(async (revision, index) => [
              index + 1,
              {
                id,
                version: index + 1,
                content: await stored(revision.content, revision.ref),
                digest: documentDigest(revision.content),
                format: 'text',
                sourceName: index ? 'renamed.txt' : 'legacy.txt'
              }
            ])
          )
        ],
        // Another scope in the same index is not this document's history.
        [foreign, [[1, { id, version: 1, content: { type: 'Buffer', data: [1] } }]]]
      ],
      revisionTimes: [
        [scope, revisions.map((revision, index) => [index + 1, revision.recordedAt])]
      ],
      proposals: [[scope, proposals]],
      receipts: options.compressed
        ? {
            encoding: 'gzip-base64-v1',
            data: Buffer.from(
              gzipSync(new TextEncoder().encode(JSON.stringify(receipts)), { mtime: 0 })
            ).toString('base64')
          }
        : receipts
    });
  }
  const insert = (owner: DocumentActor, id: string, state: string): SqliteStatement => ({
    sql: 'INSERT INTO local_document_states(tenant_id,owner_user_id,document_id,revision,state,metadata) VALUES(?,?,?,?,?,NULL)',
    params: [owner.tenantId, owner.userId, id, 1, state]
  });

  async function expectHistory(owner: DocumentActor, id: string, revisions: Legacy[]) {
    for (const [index, revision] of revisions.entries()) {
      const version = index + 1;
      const read = await store.readDocument(owner, id, version);
      expect(Buffer.from(read.content).equals(Buffer.from(revision.content))).toBe(true);
      expect(read).toMatchObject({
        version,
        digest: documentDigest(revision.content),
        format: 'text',
        sourceName: index ? 'renamed.txt' : 'legacy.txt'
      });
      expect((await store.readRevisionMetadata(owner, id, version)).recordedAt.toISOString()).toBe(
        revision.recordedAt
      );
      expect(await store.readReceipt(owner, id, `save-${version}`)).toEqual({
        key: `save-${version}`,
        digest: documentDigest(revision.content),
        response: { version, inspection: { pages: [index] } }
      });
    }
    expect((await store.readDocument(owner, id, 0)).version).toBe(revisions.length);
  }

  it('moves every revision, proposal and receipt into rows that read back identically', async () => {
    const history: Legacy[] = [
      { content: Buffer.from('first'), ref: false, recordedAt: '2025-01-02T03:04:05.006Z' },
      { content: Buffer.from('second'), ref: true, recordedAt: '2025-02-03T04:05:06.007Z' },
      { content: Buffer.from('third'), ref: true, recordedAt: '2025-03-04T05:06:07.008Z' }
    ];
    const compressed = newEntityId();
    const plain = newEntityId();
    const other = { tenantId: newEntityId(), userId: newEntityId() };
    await db.transaction([
      insert(
        actor,
        compressed,
        await legacyIndex(actor, compressed, history, { compressed: true, proposals: true })
      ),
      insert(
        other,
        plain,
        await legacyIndex(other, plain, history.slice(0, 2), { compressed: false, proposals: true })
      )
    ]);

    await reopen();
    for (let run = 0; run < 3; run++) {
      await expectHistory(actor, compressed, history);
      await expectHistory(other, plain, history.slice(0, 2));
      for (const [owner, id, base] of [
        [actor, compressed, 3],
        [other, plain, 2]
      ] as const) {
        const proposals = await store.listProposals(owner, id);
        expect(proposals.map((p) => [p.id, p.status, p.baseVersion, p.metadata])).toEqual([
          ['proposal-pending', 'pending', base, { title: 'pending', nested: { b: 2, a: 1 } }],
          ['proposal-rejected', 'rejected', 1, ['rejected']]
        ]);
        for (const proposal of proposals)
          expect(Buffer.from(proposal.content).toString()).toBe(`proposal for ${id}`);
      }
      expect(
        (await db.query("SELECT type FROM sqlite_master WHERE name='local_document_states'")).rows
      ).toEqual([{ type: 'view' }]);
      expect(
        (
          await db.query(
            'SELECT document_id,version,source_name,created_at FROM document_sync_heads WHERE document_id=?',
            [compressed]
          )
        ).rows
      ).toEqual([
        {
          document_id: compressed,
          version: 3,
          source_name: 'renamed.txt',
          created_at: Date.parse(history[2]!.recordedAt)
        }
      ]);
      if (run < 2) await reopen();
    }
    expect(
      (await db.query('SELECT count(*) AS n FROM document_revisions WHERE content_bytes IS NULL'))
        .rows[0]!.n
    ).toBe(0);
    expect(
      (
        await db.query(
          'SELECT count(*) AS n FROM document_revisions WHERE owner_user_id NOT IN (?,?)',
          [actor.userId, other.userId]
        )
      ).rows[0]!.n
    ).toBe(0);

    const content = Buffer.from('fourth');
    await store.commitBatch(actor, compressed, {
      expectedVersion: 3,
      revision: {
        id: compressed,
        version: 4,
        content,
        digest: documentDigest(content),
        format: 'text',
        sourceName: 'renamed.txt'
      },
      proposals: [],
      receipt: { key: 'save-4', digest: documentDigest(content), response: { version: 4 } }
    });
    expect((await store.readDocument(actor, compressed, 0)).version).toBe(4);
  });

  it('activates a handoff staged as a legacy index before the upgrade', async () => {
    const id = newEntityId();
    const transferId = newEntityId();
    const history: Legacy[] = [
      { content: Buffer.from('staged one'), ref: false, recordedAt: '2025-05-06T07:08:09.010Z' },
      { content: Buffer.from('staged two'), ref: true, recordedAt: '2025-05-07T07:08:09.011Z' }
    ];
    const digest = documentDigest(Buffer.from('handoff'));
    await db.query(
      'INSERT INTO local_document_handoff_staging(transfer_id,tenant_id,owner_user_id,document_id,digest,state) VALUES(?,?,?,?,?,?)',
      [
        transferId,
        actor.tenantId,
        actor.userId,
        id,
        digest,
        await legacyIndex(actor, id, history, { compressed: true })
      ]
    );
    await reopen();
    await db.transaction(await store.authorityHandoff.activation(actor, id, transferId, digest));
    await expectHistory(actor, id, history);
    expect((await db.query('SELECT count(*) AS n FROM document_handoff_staging')).rows[0]!.n).toBe(
      0
    );
  });

  it('converts indexes that together exceed one worker request and page past owner boundaries', async () => {
    const large = [0, 1].map((n) => ({
      id: newEntityId(),
      history: [
        {
          content: Buffer.alloc(3 * 1024 * 1024, 65 + n),
          ref: false,
          recordedAt: '2025-06-01T00:00:00.000Z'
        }
      ]
    }));
    for (const document of large)
      await db.transaction([
        insert(
          actor,
          document.id,
          await legacyIndex(actor, document.id, document.history, { compressed: false })
        )
      ]);
    expect(
      (await db.query('SELECT sum(length(state)) AS n FROM local_document_states')).rows[0]!.n
    ).toBeGreaterThan(16 * 1024 * 1024);
    const owners = [
      actor,
      { ...actor, userId: newEntityId() },
      { tenantId: newEntityId(), userId: newEntityId() }
    ];
    const small: { owner: DocumentActor; id: string }[] = [];
    const history: Legacy[] = [
      { content: Buffer.from('small'), ref: false, recordedAt: '2025-06-02T00:00:00.000Z' }
    ];
    const rows: SqliteStatement[] = [];
    for (let n = 0; n < 300; n++) {
      const owner = owners[n % owners.length]!;
      const id = newEntityId();
      small.push({ owner, id });
      rows.push(insert(owner, id, await legacyIndex(owner, id, history, { compressed: true })));
    }
    await db.transaction(rows);

    await reopen();
    for (const document of large) await expectHistory(actor, document.id, document.history);
    for (const { owner, id } of small) await expectHistory(owner, id, history);
    expect((await db.query('SELECT count(*) AS n FROM document_sync_heads')).rows[0]!.n).toBe(302);
  }, 60_000);

  it('keeps unconverted indexes after a failed batch and resumes after restart', async () => {
    const history: Legacy[] = [
      { content: Buffer.from('one'), ref: false, recordedAt: '2025-07-01T00:00:00.000Z' },
      { content: Buffer.from('two'), ref: true, recordedAt: '2025-07-02T00:00:00.000Z' }
    ];
    const ids = Array.from({ length: 131 }, () => newEntityId());
    const rows: SqliteStatement[] = [];
    for (const id of ids)
      rows.push(
        insert(
          actor,
          id,
          await legacyIndex(actor, id, history, { compressed: true, proposals: true })
        )
      );
    await db.transaction(rows);
    await db.close();
    await open();
    const transaction = db.transaction.bind(db);
    let batches = 0;
    const failure = vi.spyOn(db, 'transaction').mockImplementation(async (statements) => {
      if (
        statements.some((statement) =>
          statement.sql.startsWith('DELETE FROM local_document_states')
        ) &&
        ++batches === 2
      )
        throw new Error('injected conversion failure');
      return transaction(statements);
    });
    await expect(store.initialize()).rejects.toThrow('injected conversion failure');
    failure.mockRestore();
    const left = Number(
      (await db.query('SELECT count(*) AS n FROM local_document_states')).rows[0]!.n
    );
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThan(ids.length);
    // A document whose rows began in the committed batch keeps its index until all of them commit.
    expect(
      (
        await db.query(
          'SELECT count(*) AS n FROM local_document_states s WHERE EXISTS (SELECT 1 FROM document_revisions r WHERE r.document_id=s.document_id)'
        )
      ).rows[0]!.n
    ).toBeLessThanOrEqual(1);

    await reopen();
    for (const id of ids) await expectHistory(actor, id, history);
    expect((await db.query('SELECT count(*) AS n FROM document_proposals')).rows[0]!.n).toBe(
      2 * ids.length
    );
  }, 60_000);
});

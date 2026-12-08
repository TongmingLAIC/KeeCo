import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { DocumentError, documentDigest, type DocumentStore } from '@keeco/document';
import { createProjectToolsAccess } from '@keeco/execution-plane';

type Row = Record<string, unknown>;
type Storage = Exclude<Parameters<typeof createProjectToolsAccess>[0], Pool>;
type Search = Awaited<ReturnType<Storage['searchSessions']>>;

const text = '# 说明\n' + '正文内容。'.repeat(40);
const content = Buffer.from(text, 'utf8');
const digestOf = (value: Buffer) => documentDigest(value);

function materialRow(over: Row = {}): Row {
  return {
    id: 'material-1',
    document_id: 'document-1',
    pinned_version: 2,
    pinned_digest: digestOf(content),
    format: 'markdown',
    title: '需求说明.md',
    removed_at: null,
    project_id: 'project-1',
    project_lifecycle: 'active',
    ...over
  };
}
/** The material a run may read as the projects owner resolves it; null when not linked. */
function readPool(material?: Row | null, unavailable?: 'projects_unavailable'): Storage {
  return {
    materialForRead: vi.fn(async () => {
      if (unavailable) return { unavailable };
      const row = material === undefined ? materialRow() : material;
      if (!row) return null;
      if (row.removed_at) return { unavailable: 'material_removed' as const };
      return {
        project: {
          id: String(row.project_id),
          lifecycle: row.project_lifecycle as 'active' | 'archived'
        },
        material: {
          id: String(row.id),
          documentId: String(row.document_id),
          pinnedVersion: Number(row.pinned_version),
          pinnedDigest: String(row.pinned_digest),
          format: String(row.format),
          title: String(row.title)
        }
      };
    }),
    searchSessions: vi.fn(async () => null)
  };
}
function searchOf(result: Search): Storage {
  return { materialForRead: vi.fn(async () => null), searchSessions: vi.fn(async () => result) };
}
function documentStub(revisions: Map<number, { digest: string; format: string; content: Buffer }>) {
  return {
    readDocument: vi.fn(async (_actor: unknown, _documentId: string, version: number) => {
      const key = version === 0 ? Math.max(...revisions.keys(), 0) : version;
      const found = revisions.get(key);
      if (!found) throw new DocumentError('document_not_found', 'document not found');
      return {
        id: 'document-1',
        version: key,
        content: found.content,
        digest: found.digest,
        format: found.format,
        sourceName: '需求说明.md'
      };
    })
  } as unknown as Pick<DocumentStore, 'readDocument'>;
}
const actor = { tenantId: 'tenant', userId: 'owner' };

describe('project material tool access', () => {
  it('fails closed for unavailable tables, missing links and removed materials', async () => {
    const documents = documentStub(
      new Map([[2, { digest: digestOf(content), format: 'markdown', content }]])
    );
    const unavailable = createProjectToolsAccess(
      readPool(undefined, 'projects_unavailable'),
      documents
    );
    await expect(
      unavailable.readMaterial({ actor, sessionId: 'session', materialId: 'material-1', offset: 0 })
    ).rejects.toThrow('projects_unavailable');

    const unlinked = createProjectToolsAccess(readPool(null), documents);
    await expect(
      unlinked.readMaterial({ actor, sessionId: 'session', materialId: 'material-1', offset: 0 })
    ).rejects.toThrow('material_not_in_project');

    const removed = createProjectToolsAccess(
      readPool(materialRow({ removed_at: new Date() })),
      documents
    );
    await expect(
      removed.readMaterial({ actor, sessionId: 'session', materialId: 'material-1', offset: 0 })
    ).rejects.toThrow('material_removed');
  });

  it('reads the pinned version and reports revised or missing sources', async () => {
    // Source deleted: even the pinned version is gone.
    const empty = createProjectToolsAccess(readPool(), documentStub(new Map()));
    await expect(
      empty.readMaterial({ actor, sessionId: 'session', materialId: 'material-1', offset: 0 })
    ).rejects.toThrow('material_source_missing');

    // Digest drift between pin and stored revision is refused, not papered over.
    const drifted = createProjectToolsAccess(
      readPool(),
      documentStub(new Map([[2, { digest: '0'.repeat(64), format: 'markdown', content }]]))
    );
    await expect(
      drifted.readMaterial({ actor, sessionId: 'session', materialId: 'material-1', offset: 0 })
    ).rejects.toThrow('material_source_changed');

    // Pinned v2 while the head moved to v3: pinned bytes, revised status.
    const documents = documentStub(
      new Map([
        [2, { digest: digestOf(content), format: 'markdown', content }],
        [
          3,
          {
            digest: documentDigest(Buffer.from('v3')),
            format: 'markdown',
            content: Buffer.from('v3')
          }
        ]
      ])
    );
    const read = await createProjectToolsAccess(readPool(), documents).readMaterial({
      actor,
      sessionId: 'session',
      materialId: 'material-1',
      offset: 0
    });
    expect(read).toMatchObject({
      materialId: 'material-1',
      pinnedVersion: 2,
      source: 'revised',
      currentVersion: 3,
      formatClass: 'text',
      totalCharacters: text.length
    });
    expect(read.text).toBe(text.slice(0, 20_000));
    expect(read.nextOffset).toBeNull();
  });

  it('paginates long text and refuses to fake extractions for binary content', async () => {
    const long = Buffer.from('字'.repeat(45_000), 'utf8');
    const tools = createProjectToolsAccess(
      // The pin must match the served revision's digest — a stale pin is a
      // drift refusal, not this test's subject.
      readPool(materialRow({ pinned_digest: digestOf(long) })),
      documentStub(new Map([[2, { digest: digestOf(long), format: 'markdown', content: long }]]))
    );
    const first = await tools.readMaterial({
      actor,
      sessionId: 'session',
      materialId: 'material-1',
      offset: 0
    });
    expect(first).toMatchObject({ offset: 0, totalCharacters: 45_000 });
    expect((first.text as string).length).toBe(20_000);
    expect(first.nextOffset).toBe(20_000);
    const second = await tools.readMaterial({
      actor,
      sessionId: 'session',
      materialId: 'material-1',
      offset: 20_000
    });
    expect((second.text as string).length).toBe(20_000);
    expect(second.nextOffset).toBe(40_000);
    // Out-of-range offsets clamp to the end instead of failing.
    const clamped = await tools.readMaterial({
      actor,
      sessionId: 'session',
      materialId: 'material-1',
      offset: 500_000
    });
    expect(clamped.offset).toBe(45_000);
    expect(clamped.text).toBe('');

    // Office binaries report metadata honestly — no invented text.
    const binary = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0x02, 0x03]);
    const binaryTools = createProjectToolsAccess(
      readPool(materialRow({ format: 'pptx', pinned_digest: digestOf(binary) })),
      documentStub(new Map([[2, { digest: digestOf(binary), format: 'pptx', content: binary }]]))
    );
    const binaryRead = await binaryTools.readMaterial({
      actor,
      sessionId: 'session',
      materialId: 'material-1',
      offset: 0
    });
    expect(binaryRead).toMatchObject({ formatClass: 'binary', contentLength: binary.length });
    expect(binaryRead.text).toBeUndefined();
    expect(String(binaryRead.note)).toContain('二进制');

    // Invalid UTF-8 in a text-declared format is treated as binary, not decoded loosely.
    const invalidBytes = Buffer.from([0xff, 0xfe, 0xfd]);
    const invalid = createProjectToolsAccess(
      readPool(materialRow({ pinned_digest: digestOf(invalidBytes) })),
      documentStub(
        new Map([[2, { digest: digestOf(invalidBytes), format: 'text', content: invalidBytes }]])
      )
    );
    expect(
      (
        await invalid.readMaterial({
          actor,
          sessionId: 'session',
          materialId: 'material-1',
          offset: 0
        })
      ).formatClass
    ).toBe('binary');
  });

  it('maps cross-session search results through the locatable projection', async () => {
    const documents = documentStub(new Map());
    const search = createProjectToolsAccess(
      searchOf({
        project: { id: 'project-1', name: '资料项目' },
        hits: [
          {
            sessionId: 'session-2',
            sessionTitle: '历史调研',
            itemId: 'item-1',
            kind: 'user_message',
            excerpt: '接口必须固定版本。',
            updatedAt: '2026-10-09T00:00:00.000Z'
          }
        ]
      }),
      documents
    );
    const result = await search.searchSessions({
      actor,
      sessionId: 'session-1',
      query: '固定版本',
      limit: 10
    });
    expect(result).toMatchObject({ projectId: 'project-1', query: '固定版本' });
    expect(result.hits).toEqual([
      {
        sessionId: 'session-2',
        sessionTitle: '历史调研',
        itemId: 'item-1',
        kind: 'user_message',
        excerpt: expect.stringContaining('固定版本'),
        updatedAt: '2026-10-09T00:00:00.000Z'
      }
    ]);

    const unlinked = createProjectToolsAccess(searchOf(null), documents);
    await expect(
      unlinked.searchSessions({ actor, sessionId: 'session-1', query: '任意', limit: 10 })
    ).rejects.toThrow('project_session_required');
  });
});

it('does not expose pinned project content when documents policy refuses it', async () => {
  const documents = documentStub(
    new Map([[2, { digest: digestOf(content), format: 'markdown', content }]])
  );
  const access = createProjectToolsAccess(
    readPool(),
    documents,
    async (_actor, _operation, validate) => {
      await validate();
      throw new Error('documents_read_denied');
    }
  );
  await expect(
    access.readMaterial({ actor, sessionId: 'session', materialId: 'material-1', offset: 0 })
  ).rejects.toThrow('documents_read_denied');
  expect(documents.readDocument).not.toHaveBeenCalled();
});

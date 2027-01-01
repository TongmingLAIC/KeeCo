import { afterAll, describe, expect, test } from 'vitest';
import { InMemoryDocumentStore, type DocumentActor } from '@keeco/document';
import { ComputeHost, OfficeService, type AttachmentsPort } from '@keeco/office';

const actor: DocumentActor = { tenantId: 'tenant', userId: 'writer' };
const hosts: ComputeHost[] = [];
afterAll(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.dispose()));
});

function setup(): {
  service: OfficeService;
  store: InMemoryDocumentStore;
  files: Map<string, Uint8Array>;
  attachments: AttachmentsPort;
} {
  const files = new Map<string, Uint8Array>();
  const store = new InMemoryDocumentStore();
  const host = new ComputeHost();
  hosts.push(host);
  const attachments: AttachmentsPort = {
    async read(_actor, id) {
      const content = files.get(id);
      if (!content) throw new Error('attachment missing');
      return { name: id, content };
    },
    async publish(_actor, id, _name, content) {
      files.set(id, content);
      return { id, name: id };
    }
  };
  const service = new OfficeService({
    store,
    attachments,
    compute: (job, signal) => host.run(job, signal),
    installationAuthorizer: { authorize: async () => true }
  });
  return { service, store, files, attachments };
}

type Response = {
  documentId: string;
  version: number;
  digest: string;
  format: string;
  sourceName?: string;
  metadata?: Record<string, unknown>;
  attachmentId?: string;
  proposalId?: string;
  proposalDigest?: string;
  status?: string;
  continuationProposalId?: string;
  acceptedPatchIndexes?: number[];
  next?: { input: { sourceOffset: number } };
};

describe('source documents through the Office and Document authority', () => {
  test.each([
    ['text', '区间合并需求.txt'],
    ['markdown', '区间合并需求.md']
  ] as const)(
    'rejects code for %s with an actionable retry and preserves the requested filename',
    async (format, title) => {
      const { service } = setup();
      await expect(
        service.invoke(actor, 'create', JSON.stringify({ title, format: 'code' }), 'wrong-format')
      ).rejects.toThrow(`请使用相同的标题和 format '${format}' 重试 create；未创建任何文档。`);
      const created = await service.invoke(
        actor,
        'create',
        JSON.stringify({ title, format }),
        'correct-format'
      );
      expect(created).toMatchObject({ format, sourceName: title, version: 1 });
    }
  );
  test('validates malformed command JSON before compute and commits native replacement arrays atomically', async () => {
    const { service, store } = setup();
    const created = (await service.invoke(
      actor,
      'create',
      JSON.stringify({ title: 'batch.html', format: 'code' }),
      'batch-create'
    )) as Response;
    await expect(
      service.invoke(
        actor,
        'transact',
        JSON.stringify({
          documentId: created.documentId,
          baseVersion: 1,
          baseDigest: created.digest,
          commands: '[{"type":"replaceSourceText"}'
        }),
        'bad-json'
      )
    ).rejects.toMatchObject({ code: 'invalid_request', name: 'OfficeArgumentError' });
    const initialized = (await service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: 1,
        baseDigest: created.digest,
        commands: [
          {
            type: 'replaceSourceText',
            find: '\n',
            replacement: '<title>Day1</title><p>Day2</p>',
            expectedMatches: 1
          }
        ]
      }),
      'batch-init'
    )) as Response;
    const edited = (await service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: initialized.version,
        baseDigest: initialized.digest,
        commands: [
          { type: 'replaceSourceText', find: 'Day1', replacement: 'Day2', expectedMatches: 1 },
          { type: 'replaceSourceText', find: 'Day2', replacement: 'Day3', expectedMatches: 1 }
        ]
      }),
      'batch-edit'
    )) as Response;
    expect(edited.version).toBe(3);
    expect(
      Buffer.from((await store.readDocument(actor, created.documentId, 3)).content).toString()
    ).toBe('<title>Day2</title><p>Day3</p>');
    await expect(
      service.invoke(
        actor,
        'transact',
        JSON.stringify({
          documentId: created.documentId,
          baseVersion: edited.version,
          baseDigest: edited.digest,
          commands: [
            { type: 'replaceSourceText', find: 'Day2', replacement: 'wrong', expectedMatches: 1 },
            { type: 'replaceSourceText', find: 'missing', replacement: 'wrong', expectedMatches: 1 }
          ]
        }),
        'batch-conflict'
      )
    ).rejects.toMatchObject({ code: 'version_conflict' });
    expect(
      Buffer.from((await store.readDocument(actor, created.documentId, 3)).content).toString()
    ).toBe('<title>Day2</title><p>Day3</p>');
  });
  test('saves standalone HTML with Canvas as exact versioned source and exports the same bytes', async () => {
    const { service, store, files } = setup();
    const created = (await service.invoke(
      actor,
      'create',
      JSON.stringify({ title: 'canvas.html', format: 'code' }),
      'create-html'
    )) as Response;
    const source =
      '<!doctype html><h1>真实网页</h1><canvas id="plot"></canvas><script>document.querySelector("canvas").getContext("2d").fillRect(0,0,20,20)</script>';
    const edited = (await service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: 1,
        baseDigest: created.digest,
        commands: [
          {
            type: 'patchSourceRange',
            startCharacter: 0,
            endCharacter: 1,
            expectedText: '\n',
            replacement: source
          }
        ]
      }),
      'write-html'
    )) as Response;
    expect(edited).toMatchObject({ version: 2, format: 'code', sourceName: 'canvas.html' });
    expect(
      Buffer.from((await store.readDocument(actor, created.documentId, 1)).content).toString()
    ).toBe('\n');
    expect(
      Buffer.from((await store.readDocument(actor, created.documentId, 2)).content).toString()
    ).toBe(source);
    const exported = (await service.invoke(
      actor,
      'export',
      JSON.stringify({ documentId: created.documentId }),
      'export-html'
    )) as Response;
    expect(Buffer.from(files.get(exported.attachmentId!)!).toString()).toBe(source);
  });
  test('sealed code selection denies out-of-range and global replacement writes', async () => {
    const { service, files } = setup();
    files.set('selected.ts', Buffer.from('alpha beta alpha'));
    const opened = (await service.invoke(
      actor,
      'open',
      JSON.stringify({ attachmentId: 'selected.ts' }),
      'open-selected'
    )) as Response;
    const context = {
      actor,
      installationId: 'collaboration:test',
      callId: 'selected-edit',
      turnId: 'attempt-1',
      source: 'model' as const,
      reviews: [
        {
          documentId: opened.documentId,
          version: opened.version,
          digest: opened.digest,
          format: 'code',
          startCharacter: 0,
          endCharacter: 5
        }
      ]
    };
    const attempt = (commands: unknown[], key: string) =>
      service.invokeWithContext(
        { ...context, callId: key },
        'transact',
        JSON.stringify({
          documentId: opened.documentId,
          baseVersion: opened.version,
          baseDigest: opened.digest,
          commands
        }),
        key
      );
    await expect(
      attempt(
        [
          {
            type: 'patchSourceRange',
            startCharacter: 11,
            endCharacter: 16,
            expectedText: 'alpha',
            replacement: 'gamma'
          }
        ],
        'outside'
      )
    ).rejects.toMatchObject({ code: 'review_scope_denied' });
    await expect(
      attempt(
        [{ type: 'replaceSourceText', find: 'alpha', replacement: 'gamma', expectedMatches: 2 }],
        'global'
      )
    ).rejects.toMatchObject({ code: 'review_scope_denied' });
    const saved = (await attempt(
      [
        {
          type: 'patchSourceRange',
          startCharacter: 0,
          endCharacter: 5,
          expectedText: 'alpha',
          replacement: 'gamma'
        }
      ],
      'inside'
    )) as Response;
    expect(saved.version).toBe(opened.version + 1);
    const inspected = (await service.invoke(
      actor,
      'inspect',
      JSON.stringify({ documentId: opened.documentId }),
      ''
    )) as Response;
    expect(inspected.metadata?.['text']).toBe('gamma beta alpha');
    await expect(
      attempt(
        [
          {
            type: 'patchSourceRange',
            startCharacter: 0,
            endCharacter: 5,
            expectedText: 'gamma',
            replacement: 'delta'
          }
        ],
        'stale'
      )
    ).rejects.toMatchObject({ code: 'review_scope_denied' });
  });
  test('creates, edits, inspects history, undoes and exports Markdown', async () => {
    const { service, store, files } = setup();
    const created = (await service.invoke(
      actor,
      'create',
      JSON.stringify({ title: 'Notes', format: 'markdown' }),
      'create-md'
    )) as Response;
    expect(created).toMatchObject({ version: 1, format: 'markdown', sourceName: 'Notes.md' });
    const edited = (await service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: created.documentId,
        commands: [
          {
            type: 'patchSourceRange',
            startCharacter: 0,
            endCharacter: 1,
            expectedText: '\n',
            replacement: '# Notes\r\n'
          }
        ]
      }),
      'edit-md'
    )) as Response;
    expect(edited.version).toBe(2);
    const old = (await service.invoke(
      actor,
      'inspect',
      JSON.stringify({ documentId: created.documentId, targetVersion: 1 }),
      ''
    )) as Response;
    expect(old.metadata?.['text']).toBe('\n');
    const current = (await service.invoke(
      actor,
      'inspect',
      JSON.stringify({ documentId: created.documentId, sourceSearch: 'Notes' }),
      ''
    )) as Response;
    expect(current.metadata).toMatchObject({ searchOnly: true, matchCount: 1 });
    const exported = (await service.invoke(
      actor,
      'export',
      JSON.stringify({ documentId: created.documentId }),
      'export-md'
    )) as Response;
    expect(Buffer.from(files.get(exported.attachmentId!)!)).toEqual(Buffer.from('# Notes\r\n'));
    const undone = (await service.invoke(
      actor,
      'undo',
      JSON.stringify({ documentId: created.documentId }),
      'undo-md'
    )) as Response;
    expect(undone.version).toBe(3);
    expect(Buffer.from((await store.readDocument(actor, created.documentId, 3)).content)).toEqual(
      Buffer.from('\n')
    );
  });

  test('imports source by filename and preserves UTF-16 bytes through inspect and export', async () => {
    const { service, files } = setup();
    const original = Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x0d, 0x00, 0x0a, 0x00]);
    files.set('memo.txt', original);
    const opened = (await service.invoke(
      actor,
      'open',
      JSON.stringify({ attachmentId: 'memo.txt' }),
      'open-text'
    )) as Response;
    expect(opened.format).toBe('text');
    const inspected = (await service.invoke(
      actor,
      'inspect',
      JSON.stringify({ documentId: opened.documentId }),
      ''
    )) as Response;
    expect(inspected.metadata).toMatchObject({ encoding: 'utf-16le', text: 'A\r\n' });
    const exported = (await service.invoke(
      actor,
      'export',
      JSON.stringify({ documentId: opened.documentId }),
      'export-text'
    )) as Response;
    expect(Buffer.from(files.get(exported.attachmentId!)!)).toEqual(original);
    const rendered = (await service.invoke(
      actor,
      'render',
      JSON.stringify({ documentId: opened.documentId }),
      ''
    )) as Response;
    expect(rendered.metadata).toMatchObject({ text: 'A\r\n' });
    expect(rendered).not.toHaveProperty('preview');
  });

  test('proposes source edits and requires a human confirmation', async () => {
    const { service } = setup();
    const created = (await service.invoke(
      actor,
      'create',
      JSON.stringify({ title: 'example.ts', format: 'code' }),
      'create-code'
    )) as Response;
    const proposed = (await service.invoke(
      actor,
      'propose',
      JSON.stringify({
        documentId: created.documentId,
        commands: [
          {
            type: 'patchSourceRange',
            startCharacter: 0,
            endCharacter: 1,
            expectedText: '\n',
            replacement: 'const x = 1;\n'
          }
        ]
      }),
      'propose-code'
    )) as Response;
    expect(proposed.status).toBe('pending');
    const committed = (await service.invoke(
      actor,
      'confirm',
      JSON.stringify({
        documentId: created.documentId,
        proposalId: proposed.proposalId,
        proposalDigest: proposed.proposalDigest
      }),
      'confirm-code'
    )) as Response;
    expect(committed).toMatchObject({ version: 2, status: 'committed' });
    const inspected = (await service.invoke(
      actor,
      'inspect',
      JSON.stringify({ documentId: created.documentId }),
      ''
    )) as Response;
    expect(inspected.metadata?.['text']).toBe('const x = 1;\n');
  });

  test('partially confirms independent source patches and seals a rebased continuation', async () => {
    const { service } = setup();
    const created = (await service.invoke(
      actor,
      'create',
      JSON.stringify({ title: 'Partial', format: 'markdown' }),
      'create-partial'
    )) as Response;
    const seeded = (await service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: created.documentId,
        commands: [
          {
            type: 'patchSourceRange',
            startCharacter: 0,
            endCharacter: 1,
            expectedText: '\n',
            replacement: 'Alpha Beta Gamma\n'
          }
        ]
      }),
      'seed-partial'
    )) as Response;
    const proposed = (await service.invoke(
      actor,
      'propose',
      JSON.stringify({
        documentId: created.documentId,
        commands: [
          {
            type: 'patchSourceRange',
            startCharacter: 0,
            endCharacter: 5,
            expectedText: 'Alpha',
            replacement: 'A'
          },
          {
            type: 'patchSourceRange',
            startCharacter: 11,
            endCharacter: 16,
            expectedText: 'Gamma',
            replacement: 'G'
          }
        ]
      }),
      'propose-partial'
    )) as Response;
    const selected = (await service.invoke(
      actor,
      'confirm',
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: seeded.version,
        baseDigest: seeded.digest,
        proposalId: proposed.proposalId,
        proposalDigest: proposed.proposalDigest,
        acceptedPatchIndexes: [0]
      }),
      'confirm-partial'
    )) as Response;
    expect(selected).toMatchObject({ status: 'partially_committed', acceptedPatchIndexes: [0] });
    const mid = (await service.invoke(
      actor,
      'inspect',
      JSON.stringify({ documentId: created.documentId }),
      ''
    )) as Response;
    expect(mid.metadata?.['text']).toBe('A Beta Gamma\n');
    const list = (await service.invoke(
      actor,
      'listproposals',
      JSON.stringify({ documentId: created.documentId }),
      ''
    )) as Response & {
      proposals: Array<{ proposalId: string; proposalDigest: string; status: string }>;
    };
    const continuation = list.proposals.find(
      (item) => item.proposalId === selected.continuationProposalId
    )!;
    expect(continuation.status).toBe('pending');
    const completed = (await service.invoke(
      actor,
      'confirm',
      JSON.stringify({
        documentId: created.documentId,
        proposalId: continuation.proposalId,
        proposalDigest: continuation.proposalDigest
      }),
      'confirm-continuation'
    )) as Response;
    expect(completed.status).toBe('committed');
    const final = (await service.invoke(
      actor,
      'inspect',
      JSON.stringify({ documentId: created.documentId }),
      ''
    )) as Response;
    expect(final.metadata?.['text']).toBe('A Beta G\n');
  });

  test('refuses stale source confirmation after an intervening edit', async () => {
    const { service } = setup();
    const created = (await service.invoke(
      actor,
      'create',
      JSON.stringify({ title: 'Conflict', format: 'text' }),
      'create-conflict'
    )) as Response;
    const proposed = (await service.invoke(
      actor,
      'propose',
      JSON.stringify({
        documentId: created.documentId,
        commands: [
          {
            type: 'patchSourceRange',
            startCharacter: 0,
            endCharacter: 1,
            expectedText: '\n',
            replacement: 'first\n'
          }
        ]
      }),
      'propose-conflict'
    )) as Response;
    await service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: created.documentId,
        commands: [
          {
            type: 'patchSourceRange',
            startCharacter: 0,
            endCharacter: 1,
            expectedText: '\n',
            replacement: 'second\n'
          }
        ]
      }),
      'edit-conflict'
    );
    await expect(
      service.invoke(
        actor,
        'confirm',
        JSON.stringify({
          documentId: created.documentId,
          proposalId: proposed.proposalId,
          proposalDigest: proposed.proposalDigest
        }),
        'confirm-conflict'
      )
    ).rejects.toMatchObject({ code: 'version_conflict' });
    const current = (await service.invoke(
      actor,
      'inspect',
      JSON.stringify({ documentId: created.documentId }),
      ''
    )) as Response;
    expect(current.metadata?.['text']).toBe('second\n');
  });

  test('rejects malformed source inspection controls before document access', async () => {
    const { service } = setup();
    for (const controls of [
      { sourceOffset: -1 },
      { sourceOffset: '3' },
      { sourceSearch: '' },
      { sourceSearch: 'x', sourceOffset: 0 },
      { sourceSearch: 'x', target: {} },
      { sourceSearch: null }
    ]) {
      await expect(
        service.invoke(actor, 'inspect', JSON.stringify({ documentId: 'missing', ...controls }), '')
      ).rejects.toMatchObject({ code: 'invalid_request' });
    }
  });

  test('resolves replace-all source proposals into reviewable partial patches', async () => {
    const { service, files } = setup();
    files.set('repeat.md', Buffer.from('alpha beta alpha'));
    const opened = (await service.invoke(
      actor,
      'open',
      JSON.stringify({ attachmentId: 'repeat.md' }),
      'open-repeat'
    )) as Response;
    const proposed = (await service.invoke(
      actor,
      'propose',
      JSON.stringify({
        documentId: opened.documentId,
        baseVersion: 1,
        baseDigest: opened.digest,
        commands: [
          { type: 'replaceSourceText', find: 'alpha', replacement: 'A', expectedMatches: 2 }
        ]
      }),
      'propose-repeat'
    )) as Response & { candidate: { commands: unknown[]; requestedCommands: unknown[] } };
    expect(proposed.candidate.commands).toHaveLength(2);
    expect(proposed.candidate.requestedCommands).toHaveLength(1);
    const selected = (await service.invoke(
      actor,
      'confirm',
      JSON.stringify({
        documentId: opened.documentId,
        baseVersion: opened.version,
        baseDigest: opened.digest,
        proposalId: proposed.proposalId,
        proposalDigest: proposed.proposalDigest,
        acceptedPatchIndexes: [0]
      }),
      'partial-repeat'
    )) as Response;
    expect(selected.status).toBe('partially_committed');
    const inspected = (await service.invoke(
      actor,
      'inspect',
      JSON.stringify({ documentId: opened.documentId }),
      ''
    )) as Response;
    expect(inspected.metadata?.['text']).toBe('A beta alpha');
  });

  test('creates a portable Markdown name from a long Unicode title', async () => {
    const { service } = setup();
    const created = (await service.invoke(
      actor,
      'create',
      JSON.stringify({
        format: 'markdown',
        title: `${'😀'.repeat(80)}.MD`
      }),
      'long-name'
    )) as Response;
    expect(created.sourceName?.endsWith('.md')).toBe(true);
    expect(Buffer.byteLength(created.sourceName!, 'utf8')).toBeLessThanOrEqual(255);
    await expect(
      service.invoke(
        actor,
        'create',
        JSON.stringify({
          format: 'code',
          title: `${'😀'.repeat(80)}.ts`
        }),
        'long-code-name'
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });
});

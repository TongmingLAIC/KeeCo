import '../../packages/office/src/node-platform.js';
import { randomBytes } from 'node:crypto';
import { OoxmlPackage } from '../../packages/office/src/ooxml-package.js';
import { describe, expect, test, afterAll } from 'vitest';
import { InMemoryDocumentStore } from '../../packages/document/src/memory.js';
import { officeDocumentId, documentDigest } from '@keeco/document';
import { parseInvocation, requestDigest } from '../../packages/office/src/arguments.js';
import { type DocumentActor } from '../../packages/document/src/types.js';
import { OfficeService } from '../../packages/office/src/service.js';
import { modelWriteReceipt } from '../../packages/office/src/model-view.js';
import type {
  AttachmentsPort,
  OfficeInvocationContext
} from '../../packages/office/src/service.js';
import { scopeAuthorizeCommand, type ReviewScope } from '../../packages/office/src/review-scope.js';
import { ComputeHost } from '../../packages/office/src/worker-host.js';
import { createPresentation } from '../../packages/office-kernel/src/create.js';
import { DocxFormatEngine } from '../../packages/office/src/docx-format.js';
import { PNG } from 'pngjs';
import { deflateRawSync } from 'node:zlib';
import { parseZip, writeZip } from '../../packages/office-kernel/src/zip.js';
import { newEntityId, isEntityId } from '@keeco/ids';
import type { GenerationState } from '../../packages/office/src/generation.js';
import { pptTextCommands } from '../../packages/plugins/src/modules/office/client/officeTextEdit.js';
import type { OfficeElement } from '../../src/client/shared/api/types/office.js';

const actor: DocumentActor = { tenantId: 'tenant', userId: 'alice' };
const other: DocumentActor = { tenantId: 'tenant', userId: 'mallory' };

test('renders a workbook structural view without inventing preview bytes or expanding a selection', async () => {
  const { service } = makeService();
  const doc = (await service.invoke(
    actor,
    'create',
    JSON.stringify({ format: 'xlsx', title: 'Numbers' }),
    'render-workbook'
  )) as { documentId: string; version: number; digest: string };
  const rendered = (await service.invoke(
    actor,
    'render',
    JSON.stringify({ documentId: doc.documentId }),
    ''
  )) as { metadata: Record<string, unknown>; preview?: unknown };
  expect(rendered.metadata).toMatchObject({
    kind: 'xlsx',
    previewKind: 'structure',
    paginationVerified: false
  });
  expect(rendered.preview).toBeUndefined();
  await expect(
    service.invokeWithReviews(
      humanContext(),
      [{ ...doc, format: 'xlsx', intent: 'edit' }],
      'render',
      JSON.stringify({ documentId: doc.documentId }),
      ''
    )
  ).resolves.toMatchObject({ metadata: { previewKind: 'structure' } });
  await expect(
    service.invoke(
      actor,
      'render',
      JSON.stringify({ documentId: doc.documentId, target: { sheetId: 'missing' } }),
      ''
    )
  ).rejects.toThrow();
  await expect(
    service.invokeWithReviews(
      humanContext(),
      [{ ...doc, format: 'xlsx', sheetId: 's1', cell: 'B2' }],
      'render',
      JSON.stringify({ documentId: doc.documentId }),
      ''
    )
  ).rejects.toMatchObject({ code: 'review_scope_denied' });
});

test('exports only the exact current whole-document review and rejects stale or partial reviews', async () => {
  const { service, attachments } = makeService();
  const current = (await service.invoke(
    actor,
    'create',
    JSON.stringify({ format: 'docx', title: 'Export review' }),
    'review-export-create'
  )) as { documentId: string; version: number; digest: string };
  const scope: ReviewScope = { ...current, format: 'docx' };
  const run = (reviews: ReviewScope[], key: string) =>
    service.invokeWithReviews(
      humanContext(),
      reviews,
      'export',
      JSON.stringify({ documentId: current.documentId }),
      key
    );
  const exported = (await run([scope], 'review-export')) as {
    attachmentId: string;
    digest: string;
  };
  expect(exported.digest).toBe(current.digest);
  expect(attachments.published.get(exported.attachmentId)).toBeDefined();
  await expect(
    run([{ ...scope, documentId: 'another-document' }, scope], 'multiple-references-export')
  ).resolves.toMatchObject({ attachmentId: exported.attachmentId });
  await expect(run([{ ...scope, blockId: 'p1' }], 'partial-export')).rejects.toMatchObject({
    code: 'review_scope_denied'
  });
  await service.invoke(
    actor,
    'transact',
    JSON.stringify({
      documentId: current.documentId,
      baseVersion: current.version,
      baseDigest: current.digest,
      commands: [{ type: 'setTextBody', blockId: 'p1', text: 'new revision' }]
    }),
    'advance-export-review'
  );
  await expect(run([scope], 'stale-export')).rejects.toMatchObject({ code: 'review_scope_denied' });
  await expect(run([scope], 'review-export')).rejects.toMatchObject({
    code: 'review_scope_denied'
  });
  expect(attachments.published.size).toBe(1);
});

test('refuses a cached export when the reviewed head changes after the initial scope check', async () => {
  const { service, store, attachments } = makeService();
  const current = (await service.invoke(
    actor,
    'create',
    JSON.stringify({ format: 'docx', title: 'Concurrent export' }),
    'concurrent-export-create'
  )) as { documentId: string; version: number; digest: string };
  const scopes: ReviewScope[] = [
    { ...current, documentId: 'another-document', format: 'docx' },
    { ...current, format: 'docx' }
  ];
  const exportReviewed = () =>
    service.invokeWithReviews(
      humanContext(),
      scopes,
      'export',
      JSON.stringify({ documentId: current.documentId }),
      'concurrent-export'
    );
  await exportReviewed();
  const readDocument = store.readDocument.bind(store);
  let advance = true;
  store.readDocument = async (...args) => {
    const observed = await readDocument(...args);
    if (advance) {
      advance = false;
      await service.invoke(
        actor,
        'transact',
        JSON.stringify({
          documentId: current.documentId,
          baseVersion: current.version,
          baseDigest: current.digest,
          commands: [{ type: 'setTextBody', blockId: 'p1', text: 'Changed before cached replay' }]
        }),
        'concurrent-export-advance'
      );
    }
    return observed;
  };
  await expect(exportReviewed()).rejects.toMatchObject({ code: 'review_scope_denied' });
  expect((await readDocument(actor, current.documentId, 0)).version).toBe(current.version + 1);
  expect(attachments.published.size).toBe(1);
});

const liveServices: OfficeService[] = [];
afterAll(async () => {
  for (const service of liveServices.splice(0)) await service.close();
});

function memoryAttachments(): AttachmentsPort & { published: Map<string, Uint8Array> } {
  const files = new Map<string, { name: string; content: Uint8Array }>();
  const published = new Map<string, Uint8Array>();
  const publications = new Map<string, string>();
  return {
    published,
    async read(_actor, id) {
      const file = files.get(id);
      if (!file) throw new Error('office: attachment not found');
      return { name: file.name, content: file.content };
    },
    async publish(_actor, publicationKey, name, content) {
      const id = publications.get(publicationKey) ?? newEntityId();
      publications.set(publicationKey, id);
      files.set(publicationKey, { name, content });
      files.set(id, { name, content });
      published.set(id, content);
      return { id, name };
    }
  };
}

function makeService(
  existingStore?: InMemoryDocumentStore,
  reviewPublication?: import('../../packages/office/src/service.js').OfficeServiceOptions['reviewPublication']
): {
  service: OfficeService;
  store: InMemoryDocumentStore;
  attachments: ReturnType<typeof memoryAttachments>;
} {
  const store = existingStore ?? new InMemoryDocumentStore();
  const attachments = memoryAttachments();
  const computeHost = new ComputeHost();
  const service = new OfficeService({
    ...(reviewPublication ? { reviewPublication } : {}),
    store,
    attachments,
    compute: (job, signal) => computeHost.run(job, signal),
    installationAuthorizer: { authorize: async () => true }
  });
  liveServices.push(service);
  return { service, store, attachments };
}

test('model publication reviews saved text, preserves rejected drafts, and can retry after correction', async () => {
  let accepted = false;
  const snapshots: unknown[] = [];
  const { service, store, attachments } = makeService(undefined, async (_ctx, doc) => {
    snapshots.push(doc.metadata);
    if (!accepted) throw new Error('unsupported claim');
  });
  const doc = (await service.invoke(
    actor,
    'create',
    JSON.stringify({ format: 'docx', title: 'Saved draft' }),
    'publication-create'
  )) as { documentId: string };
  const exportDraft = () =>
    service.invokeWithContext(
      humanContext({ source: 'model' }),
      'export',
      JSON.stringify({ documentId: doc.documentId }),
      'publication-export'
    );
  const before = await store.readDocument(actor, doc.documentId, 0);
  await expect(exportDraft()).rejects.toThrow('unsupported claim');
  expect(attachments.published.size).toBe(0);
  expect((await store.readDocument(actor, doc.documentId, 0)).digest).toBe(before.digest);
  expect(JSON.stringify(snapshots[0])).toContain('Saved draft');
  accepted = true;
  await expect(exportDraft()).resolves.toMatchObject({ documentId: doc.documentId });
  expect(attachments.published.size).toBe(1);
});

test('publication review does not lock collaboration and rejects edits made during review', async () => {
  let change = true;
  const { service, attachments } = makeService(undefined, async (_ctx, doc) => {
    if (!change) return;
    change = false;
    // This would deadlock if network review held the document transaction.
    await service.invoke(
      actor,
      'compose',
      JSON.stringify({
        documentId: doc.id,
        baseVersion: doc.version,
        baseDigest: doc.digest,
        plan: {
          kind: 'docx',
          title: 'Review race',
          blocks: [{ type: 'paragraph', text: 'Concurrent edit' }]
        }
      }),
      'concurrent-review-edit'
    );
  });
  const doc = (await service.invoke(
    actor,
    'create',
    JSON.stringify({ format: 'docx', title: 'Review race' }),
    'race-create'
  )) as { documentId: string };
  const exportDraft = () =>
    service.invokeWithContext(
      humanContext({ source: 'model' }),
      'export',
      JSON.stringify({ documentId: doc.documentId }),
      'race-export'
    );
  await expect(exportDraft()).rejects.toMatchObject({ code: 'version_conflict' });
  expect(attachments.published.size).toBe(0);
  await expect(exportDraft()).resolves.toMatchObject({ documentId: doc.documentId });
});

/** Direct human invocations (source 'human') with an explicit context. */
function humanContext(base?: Partial<OfficeInvocationContext>): OfficeInvocationContext {
  return {
    actor,
    installationId: 'install-1',
    callId: 'call-x',
    turnId: 'turn-x',
    source: 'human',
    ...base
  };
}

async function createdDeck(): Promise<{
  service: OfficeService;
  store: InMemoryDocumentStore;
  attachments: ReturnType<typeof memoryAttachments>;
  documentId: string;
  version: number;
  digest: string;
}> {
  const context = makeService();
  const created = (await context.service.invoke(
    actor,
    'create',
    JSON.stringify({ format: 'pptx', title: '季度总结', theme: 'business' }),
    'create-1'
  )) as {
    documentId: string;
    version: number;
    digest: string;
  };
  return {
    ...context,
    documentId: created.documentId,
    version: created.version,
    digest: created.digest
  };
}

describe('16 operations over the Document authority', () => {
  test('renders a pinned historical revision without replacing or relabeling the current document', async () => {
    const context = await createdDeck();
    const slideId = await firstSlideId(context);
    const old = (await context.service.invoke(
      actor,
      'render',
      JSON.stringify({ documentId: context.documentId, slideId, targetVersion: 1 }),
      ''
    )) as { version: number; digest: string; metadata: { svg: string } };
    const saved = (await context.service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: 1,
        baseDigest: context.digest,
        commands: [{ type: 'setNotes', slideId, text: '当前版本的备注' }]
      }),
      'snapshot-new-head'
    )) as { version: number; digest: string };
    expect(saved.version).toBe(2);
    const snapshot = (await context.service.invoke(
      actor,
      'render',
      JSON.stringify({ documentId: context.documentId, slideId, targetVersion: 1 }),
      ''
    )) as typeof old;
    expect(snapshot).toMatchObject({ version: 1, digest: context.digest });
    expect(snapshot.metadata.svg).toBe(old.metadata.svg);
    expect(
      await context.service.invoke(
        actor,
        'inspect',
        JSON.stringify({ documentId: context.documentId }),
        ''
      )
    ).toMatchObject({ version: saved.version, digest: saved.digest });
    await expect(
      context.service.invoke(
        other,
        'render',
        JSON.stringify({ documentId: context.documentId, slideId, targetVersion: 1 }),
        ''
      )
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      context.service.invokeWithReviews(
        humanContext({ callId: 'snapshot-scope' }),
        [
          {
            documentId: context.documentId,
            version: saved.version,
            digest: saved.digest,
            format: 'pptx',
            slideId
          }
        ],
        'render',
        JSON.stringify({ documentId: context.documentId, slideId, targetVersion: 1 }),
        ''
      )
    ).rejects.toMatchObject({ code: 'review_scope_denied' });
    expect(() =>
      parseInvocation(
        'render',
        JSON.stringify({
          documentId: context.documentId,
          targetVersion: 1,
          theme: 'business',
          baseVersion: 2,
          baseDigest: saved.digest,
          slideId
        })
      )
    ).toThrow();
  });
  test('create allocates a UUIDv7, version 1 and capability markers', async () => {
    const { service, documentId, version, digest } = await createdDeck();
    expect(isEntityId(documentId)).toBe(true);
    expect(version).toBe(1);
    expect(digest).toBeTypeOf('string');
    const caps = (await service.invoke(actor, 'capabilities', '{}', '')) as {
      formats: Record<string, { available: boolean }>;
      formatCapabilities: Array<{
        format: string;
        commands?: string[];
        commandSchemas?: Record<string, Record<string, unknown>>;
        tableWorkflow?: string;
      }>;
      themes: Record<string, unknown>;
      layouts: string[];
    };
    expect(caps.formats.pptx!.available).toBe(true);
    expect(caps.formats.docx!.available).toBe(true);
    expect(caps.formats.markdown!.available).toBe(true);
    expect(caps.formatCapabilities.find((entry) => entry.format === 'markdown')?.commands).toEqual([
      'patchSourceRange',
      'replaceSourceText'
    ]);
    const docx = caps.formatCapabilities.find((entry) => entry.format === 'docx');
    expect(docx?.commandSchemas?.insertTable).toMatchObject({
      required: ['type', 'rows'],
      additionalProperties: false,
      properties: {
        rows: {
          anyOf: [
            { type: 'array', items: { type: 'array', items: { type: 'string' } } },
            { type: 'integer', minimum: 1 }
          ]
        },
        columns: { type: 'integer', minimum: 1 }
      }
    });
    expect(docx?.commandSchemas?.setTextBody).toMatchObject({
      required: ['type', 'blockId', 'text'],
      additionalProperties: false
    });
    expect(docx?.tableWorkflow).toContain('omit columns');
    const xlsx = caps.formatCapabilities.find((entry) => entry.format === 'xlsx');
    expect(xlsx?.commandSchemas?.setTable).toMatchObject({
      required: ['type', 'sheetId', 'range'],
      additionalProperties: false
    });
    expect(xlsx?.commandSchemas?.insertChart).toMatchObject({
      required: ['type', 'sheetId', 'range'],
      properties: { chartType: { enum: ['column', 'bar', 'line', 'area', 'pie', 'doughnut'] } }
    });
    expect(caps).not.toHaveProperty('format');
    expect(caps).not.toHaveProperty('themes');
    const pptx = await service.invoke(actor, 'capabilities', '{"format":"pptx"}', '');
    expect(pptx).toMatchObject({ format: 'pptx', themes: { business: expect.anything() } });
    expect(pptx).toHaveProperty('layouts', expect.arrayContaining(['cover']));
    // rearrangeTheme's structural themes and their color variants travel with
    // the presentation capabilities so the client needs no local table.
    expect(pptx).toMatchObject({
      rearrangeThemes: {
        civic: {
          name: '政务',
          variants: expect.arrayContaining([
            expect.objectContaining({ id: 'government', name: '政务庄重' })
          ])
        }
      }
    });
  });

  test('discovers Word directly without returning presentation commands or requiring a document', async () => {
    const { service } = makeService();
    const caps = await service.invoke(actor, 'capabilities', '{"format":"docx"}', '');
    expect(caps).toMatchObject({
      format: 'docx',
      commandSchemas: { insertParagraph: expect.anything() }
    });
    expect(caps).not.toHaveProperty('layouts');
    expect(caps).not.toHaveProperty('themes');
    expect(() => parseInvocation('capabilities', '{"format":"unknown"}')).toThrow();
    expect(() =>
      parseInvocation('capabilities', '{"format":"docx","documentId":"other"}')
    ).toThrow();
  });

  test('refuses an unspecified creation format without saving a PPT or poisoning the retry', async () => {
    const { service, store } = makeService();
    await expect(
      service.invoke(actor, 'create', '{"title":"行业报告"}', 'explicit-format')
    ).rejects.toThrow('explicit format');
    const doc = (await service.invoke(
      actor,
      'create',
      '{"title":"行业报告","format":"docx"}',
      'explicit-format'
    )) as { documentId: string };
    expect((await store.readDocument(actor, doc.documentId, 1)).format).toBe('docx');
    expect(() => parseInvocation('setdefaults', '{"themeId":"briefing"}')).toThrow(
      'requires format'
    );
    expect(
      parseInvocation('setdefaults', '{"themeId":"briefing","format":"docx"}').args.format
    ).toBe('docx');
  });

  test('a presentation without a chosen theme uses the shipped briefing cover', async () => {
    const { service, store } = makeService();
    const created = (await service.invoke(
      actor,
      'create',
      JSON.stringify({ title: '未选主题', format: 'pptx' }),
      'create-briefing-default'
    )) as {
      documentId: string;
      metadata: { slides: Array<{ elements: Array<{ text?: string }> }> };
    };
    const texts = created.metadata.slides
      .flatMap((slide) => slide.elements.map((element) => element.text ?? ''))
      .join('\n');
    expect(texts).toContain('未选主题');
    const saved = await store.readDocument(actor, created.documentId, 1);
    const xml = new TextDecoder().decode(saved.content);
    expect(xml).toContain('name="cover"');
    expect(xml).toContain('PingFang SC');
  });

  test('create/open replay is idempotent through the store receipt', async () => {
    const { service, documentId } = await createdDeck();
    const again = (await service.invoke(
      actor,
      'create',
      JSON.stringify({ format: 'pptx', title: '季度总结', theme: 'business' }),
      'create-1'
    )) as { documentId: string };
    expect(again.documentId).toBe(documentId);
    await expect(
      service.invoke(
        actor,
        'create',
        JSON.stringify({ format: 'pptx', title: '不同内容', theme: 'business' }),
        'create-1'
      )
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
  });

  test('replays a pre-migration create receipt and preserves its old document ID after remount', async () => {
    const context = makeService();
    const key = 'historical-create';
    const body = JSON.stringify({ title: '历史文档', theme: 'business' });
    const id = officeDocumentId(actor, key);
    const content = Buffer.from(createPresentation('历史文档'));
    const receipt = {
      documentId: id,
      version: 1,
      digest: documentDigest(content),
      format: 'pptx',
      sourceName: '历史文档.pptx'
    };
    await context.store.transact(
      actor,
      id,
      key,
      requestDigest(
        'create',
        parseInvocation('create', body, { allowLegacyCreateReceipt: true }).args
      ),
      async (tx) => {
        await tx.commit({
          id,
          version: 1,
          content,
          digest: receipt.digest,
          format: 'pptx',
          sourceName: receipt.sourceName
        });
        return receipt;
      }
    );
    expect(await context.service.invoke(actor, 'create', body, key)).toEqual(receipt);
    const remounted = makeService(context.store);
    expect(await remounted.service.invoke(actor, 'create', body, key)).toEqual(receipt);
    await expect(
      remounted.service.invoke(
        actor,
        'create',
        JSON.stringify({ format: 'pptx', title: '不同输入' }),
        key
      )
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
    expect(Buffer.from((await context.store.readDocument(actor, id, 0)).content)).toEqual(content);
  });

  test('reopens a historical attachment document without reimporting over human changes', async () => {
    const context = makeService();
    const attachmentId = 'historical-attachment';
    await context.attachments.publish(
      actor,
      attachmentId,
      '历史.pptx',
      createPresentation('原始附件')
    );
    const id = officeDocumentId(actor, `attachment:${attachmentId}`);
    const content = Buffer.from(createPresentation('人工已经修改的内容'));
    await context.store.insertRevision(actor, {
      id,
      version: 1,
      content,
      digest: documentDigest(content),
      format: 'pptx',
      sourceName: '历史.pptx'
    });
    const body = JSON.stringify({ attachmentId });
    const opened = await context.service.invoke(actor, 'open', body, 'reopen-old');
    expect(opened).toMatchObject({ documentId: id, version: 1, digest: documentDigest(content) });
    expect(JSON.stringify(opened)).toContain('人工已经修改的内容');
    context.attachments.read = async () => {
      throw new Error('Attachment access revoked');
    };
    await expect(context.service.invoke(actor, 'open', body, 'reopen-old')).rejects.toThrow(
      'access revoked'
    );
  });

  test('a new create keeps its UUID across plugin remount and request replay', async () => {
    const first = await createdDeck();
    const remounted = makeService(first.store);
    const replay = await remounted.service.invoke(
      actor,
      'create',
      JSON.stringify({ format: 'pptx', title: '季度总结', theme: 'business' }),
      'create-1'
    );
    expect(replay).toMatchObject({
      documentId: first.documentId,
      version: 1,
      digest: first.digest
    });
  });

  test('open imports an authorized attachment once and replays without re-import', async () => {
    const context = makeService();
    await context.attachments.publish(actor, 'att-1', 'deck.pptx', deckBytes());
    const opened = (await context.service.invoke(
      actor,
      'open',
      JSON.stringify({ attachmentId: 'att-1' }),
      'open-1'
    )) as { documentId: string; version: number };
    expect(opened.version).toBe(1);
    const replay = (await context.service.invoke(
      actor,
      'open',
      JSON.stringify({ attachmentId: 'att-1' }),
      'open-1'
    )) as { version: number };
    expect(replay).toMatchObject({ version: 1, attachmentCopy: 'new' });
    const reopened = await context.service.invoke(
      actor,
      'open',
      JSON.stringify({ attachmentId: 'att-1' }),
      'open-2'
    );
    expect(reopened).toMatchObject({
      documentId: opened.documentId,
      version: 1,
      attachmentCopy: 'existing'
    });
  });

  test('inspect and render cover the current revision', async () => {
    const context = await createdDeck();
    const inspect = (await context.service.invoke(
      actor,
      'inspect',
      JSON.stringify({ documentId: context.documentId }),
      ''
    )) as { metadata: { slides: Array<{ slideId: string }> } };
    expect(inspect.metadata.slides.length).toBeGreaterThan(0);
    const slideId = inspect.metadata.slides[0]!.slideId;
    // Legacy render contract: one slide per call, svg inline; an omitted
    // slideId defaults to the first slide.
    const render = (await context.service.invoke(
      actor,
      'render',
      JSON.stringify({ documentId: context.documentId }),
      ''
    )) as {
      metadata: { svg: string; slideId: string; f3: string };
      preview: {
        attachmentId: string;
        mediaType: string;
        sizeBytes: number;
        digest: string;
      };
    };
    expect(render.metadata.svg).toMatch(/<svg/);
    expect(render.metadata.slideId).toBe(slideId);
    expect(render.preview.mediaType).toBe('image/svg+xml');
    expect(isEntityId(render.preview.attachmentId)).toBe(true);
    expect(render.preview.sizeBytes).toBe(Buffer.byteLength(render.metadata.svg, 'utf8'));
    expect(context.attachments.published.get(render.preview.attachmentId)?.length).toBe(
      render.preview.sizeBytes
    );
    const choice = makeService();
    const cover = (await choice.service.invoke(
      actor,
      'render',
      JSON.stringify({ theme: 'briefing', title: '季度结论' }),
      ''
    )) as {
      documentId?: string;
      theme: string;
      title: string;
      metadata: { svg: string };
      preview: { attachmentId: string; mediaType: string };
    };
    expect(cover.documentId).toBeUndefined();
    expect(cover.theme).toBe('briefing');
    expect(cover.title).toBe('季度结论');
    expect(cover.metadata.svg).toContain('季度结论');
    expect(cover.preview.mediaType).toBe('image/svg+xml');
    expect(isEntityId(cover.preview.attachmentId)).toBe(true);
    const again = (await choice.service.invoke(
      actor,
      'render',
      JSON.stringify({ theme: 'briefing', title: '季度结论' }),
      ''
    )) as { preview: { attachmentId: string } };
    expect(again.preview.attachmentId).toBe(cover.preview.attachmentId);
    await expect(
      choice.service.invoke(
        actor,
        'render',
        JSON.stringify({ theme: 'briefing', format: 'docx', title: '季度结论' }),
        ''
      )
    ).rejects.toMatchObject({ message: '选主题的预览只提供演示文稿。' });
    await expect(
      choice.service.invoke(
        actor,
        'render',
        JSON.stringify({ theme: 'missing', title: '季度结论' }),
        ''
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });
    // The same holds with an explicit slideId (the PG integration path).
    const targeted = (await context.service.invoke(
      actor,
      'render',
      JSON.stringify({ documentId: context.documentId, slideId }),
      ''
    )) as { metadata: { svg: string; slideId: string } };
    expect(targeted.metadata.svg).toMatch(/<svg/);
    expect(targeted.metadata.slideId).toBe(slideId);
    // An unknown slide is target_missing, never an empty vector.
    await expect(
      context.service.invoke(
        actor,
        'render',
        JSON.stringify({ documentId: context.documentId, slideId: 'slide-nonexistent' }),
        ''
      )
    ).rejects.toMatchObject({ code: 'target_missing' });
  });

  test('a layout preview accepts a command array and names placeholders that stay', async () => {
    const context = makeService();
    const created = (await context.service.invoke(
      actor,
      'create',
      JSON.stringify({ title: '季度总结', format: 'pptx', theme: 'briefing' }),
      'layout-preview-create'
    )) as { documentId: string; version: number; digest: string };
    const slideId = await firstSlideId({
      service: context.service,
      documentId: created.documentId
    });
    const inserted = (await context.service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: created.version,
        baseDigest: created.digest,
        commands: [
          {
            type: 'insertSlide',
            clientRef: 'page',
            title: '副题页',
            layout: 'cover',
            bullets: ['副题'],
            afterSlideId: slideId
          }
        ]
      }),
      'layout-preview-insert'
    )) as {
      version: number;
      digest: string;
      metadata: { allocatedIds?: Record<string, string> };
    };
    const pageId = inserted.metadata.allocatedIds?.page;
    expect(pageId).toBeTruthy();
    const preview = (await context.service.invoke(
      actor,
      'render',
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: inserted.version,
        baseDigest: inserted.digest,
        slideId: pageId,
        commands: [{ type: 'setSlideLayout', slideId: pageId, layout: 'section' }]
      }),
      ''
    )) as {
      version: number;
      metadata: { svg: string; allocatedIds?: { unmatched?: string } };
    };
    expect(preview.version).toBe(inserted.version);
    expect(preview.metadata.svg).toMatch(/<svg/);
    expect(preview.metadata.allocatedIds?.unmatched).toBe('Body 1');
  });

  test('transact applies a batch atomically and bumps version/digest', async () => {
    const context = await createdDeck();
    const slideId = await firstSlideId(context);
    const before = (await context.service.invoke(
      actor,
      'inspect',
      JSON.stringify({ documentId: context.documentId }),
      ''
    )) as { version: number };
    const result = (await context.service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: before.version,
        baseDigest: context.digest,
        commands: JSON.stringify([{ type: 'setNotes', slideId, text: '备注' }])
      }),
      'tx-1'
    )) as { version: number; digest: string };
    expect(result.version).toBe(before.version + 1);
    expect(result.digest).not.toBe(context.digest);
  });

  test('propose does not change the current version; confirm commits it; reject keeps it', async () => {
    const context = await createdDeck();
    const slideId = await firstSlideId(context);
    const proposed = (await context.service.invoke(
      actor,
      'propose',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: context.version,
        baseDigest: context.digest,
        commands: JSON.stringify([{ type: 'setNotes', slideId, text: '提案' }])
      }),
      'propose-1'
    )) as { proposalId: string; proposalDigest: string };
    expect(isEntityId(proposed.proposalId)).toBe(true);
    expect(
      (await context.service.invoke(
        actor,
        'inspect',
        JSON.stringify({ documentId: context.documentId }),
        ''
      )) as { version: number }
    ).toMatchObject({ version: context.version });
    const rejected = (await context.service.invoke(
      actor,
      'reject',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: context.version,
        baseDigest: context.digest,
        proposalId: proposed.proposalId
      }),
      'reject-1'
    )) as { status: string };
    expect(rejected.status).toBe('rejected');
    const proposed2 = (await context.service.invoke(
      actor,
      'propose',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: context.version,
        baseDigest: context.digest,
        commands: JSON.stringify([{ type: 'setNotes', slideId, text: '提案二' }])
      }),
      'propose-2'
    )) as { proposalId: string; proposalDigest: string };
    const confirmed = (await context.service.invoke(
      actor,
      'confirm',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: context.version,
        baseDigest: context.digest,
        proposalId: proposed2.proposalId,
        proposalDigest: proposed2.proposalDigest
      }),
      'confirm-2'
    )) as { version: number; status: string };
    expect(confirmed.version).toBe(context.version + 1);
    expect(confirmed.status).toBe('committed');
  });

  test('confirm with a wrong proposal digest is a conflict', async () => {
    const context = await createdDeck();
    const slideId = await firstSlideId(context);
    const proposed = (await context.service.invoke(
      actor,
      'propose',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: context.version,
        baseDigest: context.digest,
        commands: JSON.stringify([{ type: 'setNotes', slideId, text: 'x' }])
      }),
      'propose-3'
    )) as { proposalId: string };
    await expect(
      context.service.invoke(
        actor,
        'confirm',
        JSON.stringify({
          documentId: context.documentId,
          baseVersion: context.version,
          baseDigest: context.digest,
          proposalId: proposed.proposalId,
          proposalDigest: '0'.repeat(64)
        }),
        'confirm-3'
      )
    ).rejects.toMatchObject({ code: 'version_conflict' });
  });

  test('exposes brand revoke and confirm as Office operations', async () => {
    const calls: string[] = [];
    const catalog: Record<string, unknown> = {
      mutate: async (_request: unknown, action: (value: unknown) => Promise<unknown>) =>
        action(catalog),
      revokeBrand: async (_actor: DocumentActor, brandId: string) => {
        calls.push(`revoke:${brandId}`);
      },
      listBrands: async () => [],
      confirmBrand: async (_actor: DocumentActor, brandId: string) => {
        calls.push(`confirm:${brandId}`);
      }
    };
    const service = new OfficeService({
      store: new InMemoryDocumentStore(),
      attachments: memoryAttachments(),
      compute: () => {
        throw new Error('compute is not used by the brand lifecycle');
      },
      installationAuthorizer: { authorize: async () => true },
      templates: catalog as never
    });
    liveServices.push(service);
    await service.invoke(actor, 'revokebrand', JSON.stringify({ brandId: 'b1' }), 'rb-1');
    await service.invoke(actor, 'confirmbrand', JSON.stringify({ brandId: 'b2' }), 'cb-1');
    expect(calls).toEqual(['revoke:b1', 'confirm:b2']);
  });

  test('undo restores previous content as a new version without deleting history', async () => {
    const context = await createdDeck();
    const slideId = await firstSlideId(context);
    const saved = (await context.service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: context.version,
        baseDigest: context.digest,
        commands: JSON.stringify([{ type: 'setNotes', slideId, text: '撤销我' }])
      }),
      'tx-undo'
    )) as { version: number; digest: string };
    const undone = (await context.service.invoke(
      actor,
      'undo',
      JSON.stringify({
        documentId: context.documentId,
        targetVersion: context.version,
        baseVersion: saved.version,
        baseDigest: saved.digest
      }),
      'undo-1'
    )) as { version: number; restoredVersion: number };
    expect(undone.version).toBe(saved.version + 1);
    expect(undone.restoredVersion).toBe(context.version);
    const history = await (
      context.service as unknown as {
        options: {
          store: { readDocument(a: DocumentActor, d: string, v: number): Promise<unknown> };
        };
      }
    ).options.store.readDocument(actor, context.documentId, saved.version);
    expect(history).toBeTruthy(); // history survives undo
  });

  test('export binds the requested version and publishes a stable artifact id', async () => {
    const context = await createdDeck();
    const exported = (await context.service.invoke(
      actor,
      'export',
      JSON.stringify({ documentId: context.documentId, targetVersion: context.version }),
      'export-1'
    )) as { attachmentId: string; contentDigest: string };
    expect(isEntityId(exported.attachmentId)).toBe(true);
    expect(exported.contentDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    await expect(
      context.service.invoke(
        actor,
        'export',
        JSON.stringify({ documentId: context.documentId, targetVersion: 99 }),
        'export-2'
      )
    ).rejects.toMatchObject({ code: 'version_conflict' });
  });

  test('cross-subject access is document_not_found, and revocation is not needed for isolation', async () => {
    const context = await createdDeck();
    await expect(
      context.service.invoke(
        other,
        'inspect',
        JSON.stringify({ documentId: context.documentId }),
        ''
      )
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  test('listproposals reflects the durable queue', async () => {
    const context = await createdDeck();
    const slideId = await firstSlideId(context);
    await context.service.invoke(
      actor,
      'propose',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: context.version,
        baseDigest: context.digest,
        commands: JSON.stringify([{ type: 'setNotes', slideId, text: '队列' }])
      }),
      'propose-list'
    );
    const listed = (await context.service.invoke(
      actor,
      'listproposals',
      JSON.stringify({ documentId: context.documentId }),
      ''
    )) as { proposals: Array<{ status: string }> };
    expect(listed.proposals.some((proposal) => proposal.status === 'pending')).toBe(true);
  });

  test('startgeneration/updateoutline/generatepage persist state in the document and survive a restart', async () => {
    const { service, store, documentId } = await createdDeck();
    const outline = {
      title: '分步生成',
      designMode: 'newTheme',
      theme: 'business',
      replaceExisting: true,
      pages: [
        { title: '第一页', purpose: '封面', layout: 'cover' },
        { title: '第二页', purpose: '要点', layout: 'bullets' }
      ]
    };
    const started = (await service.invoke(
      actor,
      'startgeneration',
      JSON.stringify({ documentId, outline }),
      'gen-1'
    )) as {
      metadata: { generation: { id: string; status: string } };
    };
    const generationId = started.metadata.generation.id;
    const updated = (await service.invoke(
      actor,
      'updateoutline',
      JSON.stringify({
        documentId,
        outline: { ...outline, pages: [...outline.pages, { title: '第三页', purpose: '结尾' }] }
      }),
      'gen-2'
    )) as { metadata: { generation: { pages: unknown[] } } };
    expect(updated.metadata.generation.pages.length).toBe(3);
    // Restart: a brand-new service over the same store recovers the generation.
    const revived = new OfficeService({
      store,
      attachments: memoryAttachments(),
      compute: (job, signal) => new ComputeHost().run(job, signal),
      installationAuthorizer: { authorize: async () => true }
    });
    liveServices.push(revived);
    const page1 = (await revived.invoke(
      actor,
      'generatepage',
      JSON.stringify({
        documentId,
        generationId,
        pageIndex: 1,
        plan: JSON.stringify({ slides: [{ bullets: ['内容'] }] })
      }),
      'page-1'
    )) as { metadata: { generation: { completedPages: number; status: string } } };
    expect(page1.metadata.generation.completedPages).toBe(1);
    expect(page1.metadata.generation.status).toBe('generating');
    void updated;
  });

  test('unknown operations and unknown fields are invalid', async () => {
    const context = await createdDeck();
    await expect(
      context.service.invoke(
        actor,
        'teleport',
        JSON.stringify({ documentId: context.documentId }),
        'k'
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      context.service.invoke(
        actor,
        'inspect',
        JSON.stringify({ documentId: context.documentId, tenantId: 'other' }),
        ''
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });
});

async function firstSlideId(context: {
  service: OfficeService;
  documentId: string;
}): Promise<string> {
  const inspect = (await context.service.invoke(
    actor,
    'inspect',
    JSON.stringify({ documentId: context.documentId }),
    ''
  )) as {
    metadata: { slides: Array<{ slideId: string }> };
  };
  return inspect.metadata.slides[0]!.slideId;
}

function deckBytes(): Uint8Array {
  return createPresentation('导入测试', 'business');
}

async function inspectView(context: { service: OfficeService; documentId: string }): Promise<{
  version: number;
  digest: string;
  metadata: { slides: Array<{ slideId: string; notes?: string; elements: unknown[] }> };
}> {
  return (await context.service.invoke(
    actor,
    'inspect',
    JSON.stringify({ documentId: context.documentId }),
    ''
  )) as {
    version: number;
    digest: string;
    metadata: { slides: Array<{ slideId: string; notes?: string; elements: unknown[] }> };
  };
}

function tinyPng(width = 8, height = 8, corruptCrc = false): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const idx = (png.width * y + x) << 2;
      png.data[idx] = 30;
      png.data[idx + 1] = 144;
      png.data[idx + 2] = 255;
      png.data[idx + 3] = 255;
    }
  const buffer = PNG.sync.write(png);
  if (corruptCrc) {
    for (let i = 8; i < buffer.length - 4; i++) {
      if (buffer.toString('latin1', i, i + 4) === 'IDAT') {
        buffer[i + 4] = (buffer[i + 4] ?? 0) ^ 0xff;
        break;
      }
    }
  }
  return buffer;
}

describe('installation authorization and actor boundaries', () => {
  test('a denied installation/operation pair refuses before any document access', async () => {
    const store = new InMemoryDocumentStore();
    const computeHost = new ComputeHost();
    const service = new OfficeService({
      store,
      attachments: memoryAttachments(),
      compute: (job, signal) => computeHost.run(job, signal),
      installationAuthorizer: {
        authorize: async ({ installationId, operation }) =>
          installationId === 'allowed' && ['create', 'inspect'].includes(operation)
      }
    });
    liveServices.push(service);
    const created = (await service.invokeWithContext(
      humanContext({ installationId: 'allowed', callId: 'c1' }),
      'create',
      JSON.stringify({ title: '受限', format: 'pptx' }),
      'auth-create'
    )) as { documentId: string };
    // Same installation, denied operation: refusal, not silence.
    await expect(
      service.invokeWithContext(
        humanContext({ installationId: 'allowed', callId: 'c2' }),
        'transact',
        JSON.stringify({ documentId: created.documentId, commands: '[]' }),
        'auth-tx'
      )
    ).rejects.toMatchObject({ code: 'permission_denied' });
    // Unknown installation: refused before touching the store.
    await expect(
      service.invokeWithContext(
        humanContext({ installationId: 'unknown', callId: 'c3' }),
        'inspect',
        JSON.stringify({ documentId: created.documentId }),
        ''
      )
    ).rejects.toMatchObject({ code: 'permission_denied' });
  });

  test('a missing authorization port is a constructor refusal', () => {
    expect(
      () =>
        new OfficeService({
          store: new InMemoryDocumentStore(),
          attachments: memoryAttachments(),
          compute: (() => null) as never,
          installationAuthorizer: undefined as never
        })
    ).toThrow(/installation authorizer/);
  });
});

describe('Word operations over the Document authority', () => {
  test('requires the exact saved Word baseline for text and format changes and replays a lost receipt', async () => {
    const { service, store } = makeService();
    const created = (await service.invoke(
      actor,
      'create',
      JSON.stringify({
        format: 'docx',
        title: 'Concurrent Word',
        theme: 'blank'
      }),
      'cas-word-create'
    )) as {
      documentId: string;
      version: number;
      digest: string;
      metadata: { blocks: Array<{ blockId: string }> };
    };
    const blockId = created.metadata.blocks[0]!.blockId;
    const input = {
      documentId: created.documentId,
      baseVersion: created.version,
      baseDigest: created.digest,
      commands: [{ type: 'setTextBody', blockId, text: 'Human latest' }]
    };
    const saved = await service.invoke(actor, 'transact', JSON.stringify(input), 'human-cas');
    expect(await service.invoke(actor, 'transact', JSON.stringify(input), 'human-cas')).toEqual(
      saved
    );
    for (const commands of [
      [{ type: 'setTextBody', blockId, text: 'Old Agent write' }],
      [{ type: 'setRunStyle', blockId, bold: true }]
    ]) {
      await expect(
        service.invoke(
          actor,
          'transact',
          JSON.stringify({ ...input, commands }),
          `stale-${commands[0]!.type}`
        )
      ).rejects.toMatchObject({ code: 'version_conflict' });
    }
    await expect(
      service.invoke(
        actor,
        'transact',
        JSON.stringify({ documentId: created.documentId, commands: input.commands }),
        'missing-word-base'
      )
    ).rejects.toMatchObject({ code: 'version_conflict' });
    expect((await store.readDocument(actor, created.documentId, 0)).version).toBe(2);
  });

  test('recovers the report argument failures and saves complete sections with revision receipts', async () => {
    const { service, store, attachments } = makeService();
    await expect(
      service.invoke(
        actor,
        'create',
        JSON.stringify({
          title: 'Memory report',
          format: 'docx',
          plan: {
            kind: 'docx',
            title: 'Memory report',
            blocks: [{ type: 'table', rows: 5, columns: 3 }]
          }
        }),
        'invalid-table'
      )
    ).rejects.toThrow('string cells');
    const created = (await service.invoke(
      actor,
      'create',
      JSON.stringify({
        title: 'Memory report',
        format: 'docx'
      }),
      'report-title'
    )) as { documentId: string; version: number; digest: string };
    const plan = {
      kind: 'docx',
      title: 'Memory report',
      replaceExisting: true,
      blocks: [
        { type: 'paragraph', style: 'Heading1', text: '1. Concepts' },
        {
          type: 'table',
          rows: [
            ['Type', 'Purpose'],
            ['Episodic', 'Evidence']
          ]
        }
      ]
    };
    const baseline = {
      documentId: created.documentId,
      baseVersion: created.version,
      baseDigest: created.digest
    };
    await expect(
      service.invoke(
        actor,
        'compose',
        JSON.stringify({ ...baseline, replaceExisting: true, plan }),
        'invalid-compose'
      )
    ).rejects.toThrow('accept only');
    const saved = (await service.invoke(
      actor,
      'compose',
      JSON.stringify({ ...baseline, plan }),
      'first-section'
    )) as typeof created;
    const resumed = makeService(store).service;
    const input = {
      documentId: created.documentId,
      baseVersion: saved.version,
      baseDigest: saved.digest,
      commands: [
        { type: 'insertParagraph', style: 'Heading1', text: '2. Evaluation' },
        {
          type: 'insertTable',
          rows: [
            ['Measure', 'Result'],
            ['Retention', '7 days']
          ]
        },
        { type: 'insertParagraph', text: 'Verify source attribution, updates and deletion.' }
      ]
    };
    const final = (await resumed.invoke(
      actor,
      'transact',
      JSON.stringify(input),
      'second-section'
    )) as typeof created;
    expect(
      await resumed.invoke(actor, 'transact', JSON.stringify(input), 'second-section')
    ).toMatchObject({ version: final.version });
    const inspected = (await resumed.invoke(
      actor,
      'inspect',
      JSON.stringify({ documentId: created.documentId }),
      ''
    )) as { metadata: { blocks: Array<{ text?: string }> } };
    const text = inspected.metadata.blocks.map((b) => b.text).filter(Boolean);
    expect(text).toEqual([
      'Memory report',
      '1. Concepts',
      'Type',
      'Purpose',
      'Episodic',
      'Evidence',
      '2. Evaluation',
      'Measure',
      'Result',
      'Retention',
      '7 days',
      'Verify source attribution, updates and deletion.'
    ]);
    expect(final.version).toBe(3);
    const exported = (await service.invoke(
      actor,
      'export',
      JSON.stringify({ documentId: created.documentId }),
      'report-export'
    )) as { attachmentId: string };
    expect(attachments.published.get(exported.attachmentId)?.length).toBeGreaterThan(1000);
  });

  test('creates, edits, searches, composes, renders and exports a Word document', async () => {
    const { service, attachments } = makeService();
    const created = (await service.invoke(
      actor,
      'create',
      JSON.stringify({ format: 'docx', title: 'Quarterly Word', theme: 'blank' }),
      'word-create'
    )) as {
      documentId: string;
      version: number;
      digest: string;
      metadata: { blocks: Array<{ blockId: string; text: string }> };
    };
    expect(created.metadata.blocks[0]?.text).toBe('Quarterly Word');
    const id = created.metadata.blocks[0]!.blockId;
    const saved = (await service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: created.documentId,
        commands: [{ type: 'setTextBody', blockId: id, text: 'Edited Word' }],
        baseVersion: created.version,
        baseDigest: created.digest
      }),
      'word-edit'
    )) as { version: number; digest: string; metadata: { blocks: Array<{ text: string }> } };
    expect(saved.version).toBe(2);
    expect(saved.metadata.blocks[0]?.text).toBe('Edited Word');
    const searched = (await service.invoke(
      actor,
      'inspect',
      JSON.stringify({
        documentId: created.documentId,
        textSearch: 'Edited',
        target: { blockId: id }
      }),
      ''
    )) as { metadata: { textSearch: { matchCount: number } } };
    expect(searched.metadata.textSearch.matchCount).toBe(1);
    const composed = (await service.invoke(
      actor,
      'compose',
      JSON.stringify({
        documentId: created.documentId,
        plan: {
          kind: 'docx',
          title: 'Final',
          replaceExisting: true,
          blocks: [{ type: 'paragraph', text: 'Approved text' }]
        },
        baseVersion: saved.version,
        baseDigest: saved.digest
      }),
      'word-compose'
    )) as { metadata: { blocks: Array<{ text: string }> } };
    expect(composed.metadata.blocks.some((block) => block.text === 'Approved text')).toBe(true);
    const rendered = (await service.invoke(
      actor,
      'render',
      JSON.stringify({ documentId: created.documentId }),
      ''
    )) as { metadata: { kind: string }; preview?: unknown };
    expect(rendered.metadata.kind).toBe('docx');
    expect(rendered.preview).toBeUndefined();
    const exported = (await service.invoke(
      actor,
      'export',
      JSON.stringify({ documentId: created.documentId }),
      'word-export'
    )) as { attachmentId: string; mediaType: string };
    expect(exported.mediaType).toContain('wordprocessingml.document');
    expect(attachments.published.get(exported.attachmentId)).toBeDefined();
  });

  test('imports a Word attachment and enforces paragraph-scoped proposals', async () => {
    const { service, attachments } = makeService();
    const original = new DocxFormatEngine().create('Imported Word', 'blank').document;
    await attachments.publish(actor, 'word-source', 'original.docx', original);
    const opened = (await service.invoke(
      actor,
      'open',
      JSON.stringify({ attachmentId: 'word-source' }),
      'word-open'
    )) as {
      documentId: string;
      version: number;
      digest: string;
      metadata: { blocks: Array<{ blockId: string }> };
    };
    const blockId = opened.metadata.blocks[0]!.blockId;
    const scope: ReviewScope = {
      documentId: opened.documentId,
      version: opened.version,
      digest: opened.digest,
      format: 'docx',
      blockId
    };
    const context = humanContext({ reviews: [scope] });
    await expect(
      service.invokeWithContext(
        context,
        'propose',
        JSON.stringify({
          documentId: opened.documentId,
          baseVersion: opened.version,
          baseDigest: opened.digest,
          commands: [{ type: 'setPageLayout', pageLayout: { pageSize: 'Letter' } }]
        }),
        'word-scope-denied'
      )
    ).rejects.toMatchObject({ code: 'review_scope_denied' });
    const proposed = (await service.invokeWithContext(
      context,
      'propose',
      JSON.stringify({
        documentId: opened.documentId,
        baseVersion: opened.version,
        baseDigest: opened.digest,
        commands: [{ type: 'setTextBody', blockId, text: 'Reviewed Word' }]
      }),
      'word-scope-propose'
    )) as { proposalId: string; reviewScopes: ReviewScope[] };
    expect(proposed.reviewScopes).toMatchObject([{ blockId }]);
    const confirmed = (await service.invoke(
      actor,
      'confirm',
      JSON.stringify({ documentId: opened.documentId, proposalId: proposed.proposalId }),
      'word-confirm'
    )) as { version: number; digest: string; metadata: { blocks: Array<{ text: string }> } };
    expect(confirmed.version).toBe(2);
    expect(confirmed.metadata.blocks[0]?.text).toBe('Reviewed Word');

    const resized = (await service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: opened.documentId,
        baseVersion: confirmed.version,
        baseDigest: confirmed.digest,
        commands: [
          {
            type: 'setPageLayout',
            pageLayout: {
              widthPt: 841.9,
              heightPt: 1190.25,
              orientation: 'portrait'
            }
          }
        ]
      }),
      'word-explicit-page-size'
    )) as {
      metadata: {
        pageLayout: { pageSize: string; widthPt: number; heightPt: number; orientation: string };
      };
    };
    expect(resized.metadata.pageLayout).toMatchObject({
      pageSize: 'custom',
      orientation: 'portrait'
    });
    expect(resized.metadata.pageLayout.widthPt).toBeCloseTo(841.9, 1);
    expect(resized.metadata.pageLayout.heightPt).toBeCloseTo(1190.25, 1);
  });

  test('keeps remaining Word commands in a partial-confirm continuation', async () => {
    const { service } = makeService();
    const created = (await service.invoke(
      actor,
      'create',
      JSON.stringify({ format: 'docx', title: 'Partial Word', theme: 'blank' }),
      'word-partial-create'
    )) as {
      documentId: string;
      version: number;
      digest: string;
      metadata: { blocks: Array<{ blockId: string }> };
    };
    const blockId = created.metadata.blocks[0]!.blockId;
    const proposal = (await service.invoke(
      actor,
      'propose',
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: created.version,
        baseDigest: created.digest,
        commands: [
          { type: 'setTextBody', blockId, text: 'First accepted' },
          { type: 'setParagraphStyle', blockId, align: 'center' }
        ]
      }),
      'word-partial-propose'
    )) as { proposalId: string; proposalDigest: string };
    const partial = (await service.invoke(
      actor,
      'confirm',
      JSON.stringify({
        documentId: created.documentId,
        proposalId: proposal.proposalId,
        proposalDigest: proposal.proposalDigest,
        baseVersion: created.version,
        baseDigest: created.digest,
        acceptedCommandIndexes: [0]
      }),
      'word-partial-accept'
    )) as {
      version: number;
      continuationProposalId: string;
      metadata: { blocks: Array<{ text: string; format: { align?: string } }> };
    };
    expect(partial.version).toBe(2);
    expect(partial.metadata.blocks[0]?.text).toBe('First accepted');
    expect(partial.metadata.blocks[0]?.format.align).not.toBe('center');
    const completed = (await service.invoke(
      actor,
      'confirm',
      JSON.stringify({
        documentId: created.documentId,
        proposalId: partial.continuationProposalId
      }),
      'word-partial-finish'
    )) as {
      version: number;
      metadata: { blocks: Array<{ text: string; format: { align?: string } }> };
    };
    expect(completed.version).toBe(3);
    expect(completed.metadata.blocks[0]).toMatchObject({
      text: 'First accepted',
      format: { align: 'center' }
    });
  });
});

describe('sealed human review scopes', () => {
  test('authorizes soft-break edits within the reviewed PPTX element only', () => {
    const scope: ReviewScope = {
      documentId: 'doc-1',
      version: 1,
      digest: 'digest-1',
      format: 'pptx',
      slideId: 'slide-1',
      elementId: 'shape-1'
    };
    expect(
      scopeAuthorizeCommand(scope, 'transact', {
        type: 'setSoftBreak',
        elementId: 'shape-1'
      })
    ).toBe(true);
    expect(
      scopeAuthorizeCommand(scope, 'transact', {
        type: 'setSoftBreak',
        elementId: 'shape-2'
      })
    ).toBe(false);
  });

  test('saves a native soft break through the Office service transaction', async () => {
    const context = await createdDeck();
    const inspected = await inspectView(context);
    const slide = inspected.metadata.slides[0]!;
    const elements = slide.elements as {
      elementId: string;
      text: string;
      paragraphs: { paragraphId: string; text: string }[];
    }[];
    const element = elements.find((candidate) => candidate.paragraphs?.[0]?.text.length);
    expect(element).toBeDefined();
    const paragraph = element!.paragraphs[0]!;
    const saved = (await context.service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: inspected.version,
        baseDigest: inspected.digest,
        commands: [
          {
            type: 'setSoftBreak',
            elementId: element!.elementId,
            paragraphId: paragraph.paragraphId,
            offset: 1,
            expectedText: paragraph.text,
            action: 'insert'
          }
        ]
      }),
      'save-soft-break'
    )) as { version: number };
    expect(saved.version).toBe(inspected.version + 1);

    const reopened = await inspectView(context);
    const savedElement = (reopened.metadata.slides[0]!.elements as typeof elements).find(
      (candidate) => candidate.elementId === element!.elementId
    )!;
    const savedParagraph = savedElement.paragraphs[0]!;
    expect(savedParagraph.text).toContain('\n');
    const chars = [...savedParagraph.text];
    const offset = chars.length - 1;
    const newText = chars.map((char, index) => (index === offset ? `${char}!` : char)).join('');
    const commands = pptTextCommands(savedElement as unknown as OfficeElement, newText);
    expect(commands).toMatchObject([
      {
        type: 'replaceTextRange',
        paragraphId: savedParagraph.paragraphId,
        range: { startScalar: offset + 1, endScalar: offset + 1 },
        expectedText: '',
        text: '!'
      }
    ]);
    const edited = (await context.service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: reopened.version,
        baseDigest: reopened.digest,
        commands
      }),
      'edit-soft-break-text'
    )) as { version: number };
    expect(edited.version).toBe(reopened.version + 1);

    const afterTyping = await inspectView(context);
    const typingElement = (afterTyping.metadata.slides[0]!.elements as typeof elements).find(
      (candidate) => candidate.elementId === savedElement.elementId
    )!;
    const structuralText = `${typingElement.text}\n新增段落`;
    const structuralCommands = pptTextCommands(
      typingElement as unknown as OfficeElement,
      structuralText
    );
    expect(structuralCommands).toMatchObject([
      { type: 'setTextBody', stylePolicy: 'preserveRuns', expectedText: typingElement.text }
    ]);
    const structurallySaved = (await context.service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: afterTyping.version,
        baseDigest: afterTyping.digest,
        commands: structuralCommands
      }),
      'add-paragraph-after-soft-break'
    )) as { version: number };
    expect(structurallySaved.version).toBe(afterTyping.version + 1);
  });

  test('validates compressed imported PPTX selections in the bounded worker before saving', async () => {
    const context = makeService();
    const archive = parseZip(createPresentation('压缩附件'));
    archive.entries = archive.entries.map((entry) => {
      const compressed = deflateRawSync(entry.compressedData);
      const header = entry.localRecord.slice(0, 30 + entry.nameBytes.length);
      const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
      view.setUint16(8, 8, true);
      view.setUint32(18, compressed.length, true);
      const localRecord = new Uint8Array(header.length + compressed.length);
      localRecord.set(header);
      localRecord.set(compressed, header.length);
      return {
        ...entry,
        compressionMethod: 8,
        compressedSize: compressed.length,
        compressedData: compressed,
        localRecord
      };
    });
    const attachmentId = newEntityId();
    await context.attachments.publish(actor, attachmentId, '压缩附件.pptx', writeZip(archive));
    const imported = (await context.service.invoke(
      actor,
      'open',
      JSON.stringify({ attachmentId }),
      'import-compressed'
    )) as {
      documentId: string;
      version: number;
      digest: string;
      metadata: { slides: { slideId: string }[] };
    };
    const slideId = imported.metadata.slides[0]!.slideId;
    const saved = (await scopedCall(
      context.service,
      [
        {
          documentId: imported.documentId,
          version: imported.version,
          digest: imported.digest,
          format: 'pptx',
          slideId
        }
      ],
      'transact',
      {
        documentId: imported.documentId,
        baseVersion: imported.version,
        baseDigest: imported.digest,
        commands: [{ type: 'setNotes', slideId, text: '范围内已保存' }]
      },
      'compressed-scope'
    )) as { version: number };
    expect(saved.version).toBe(imported.version + 1);
  });

  async function deckWithTwoSlides(): Promise<{
    service: OfficeService;
    documentId: string;
    version: number;
    digest: string;
    slideIds: string[];
  }> {
    const context = await createdDeck();
    const first = await firstSlideId(context);
    const view = await inspectView(context);
    const slideIds = view.metadata.slides.map((slide) => slide.slideId);
    void first;
    return { ...context, version: view.version, digest: view.digest, slideIds };
  }

  function scopedCall(
    service: OfficeService,
    reviews: ReviewScope[],
    operation: string,
    body: unknown,
    key: string
  ): Promise<unknown> {
    return service.invokeWithReviews(
      humanContext({ callId: `scoped-${key}` }),
      reviews,
      operation,
      JSON.stringify(body),
      key
    );
  }

  test('a scope for another document never authorizes anything', async () => {
    const context = await deckWithTwoSlides();
    const scope: ReviewScope = {
      documentId: 'office-elsewhere',
      version: 1,
      digest: 'a'.repeat(64),
      format: 'pptx'
    };
    await expect(
      scopedCall(context.service, [scope], 'inspect', { documentId: context.documentId }, '')
    ).rejects.toMatchObject({ code: 'review_scope_denied' });
  });

  test('a stale scope (older version) is rejected for inspect and render', async () => {
    const context = await deckWithTwoSlides();
    const stale: ReviewScope = {
      documentId: context.documentId,
      version: 99,
      digest: context.digest,
      format: 'pptx'
    };
    await expect(
      scopedCall(context.service, [stale], 'inspect', { documentId: context.documentId }, '')
    ).rejects.toMatchObject({ code: 'review_scope_denied' });
    await expect(
      scopedCall(
        context.service,
        [stale],
        'render',
        { documentId: context.documentId, slideId: context.slideIds[0] },
        ''
      )
    ).rejects.toMatchObject({ code: 'review_scope_denied' });
  });

  test('a scoped transact outside the selected slide is denied; inside it commits', async () => {
    const context = await deckWithTwoSlides();
    const scope: ReviewScope = {
      documentId: context.documentId,
      version: context.version,
      digest: context.digest,
      format: 'pptx',
      slideId: context.slideIds[0]!
    };
    // Outside the sealed slide: denied before any mutation.
    await expect(
      scopedCall(
        context.service,
        [scope],
        'transact',
        {
          documentId: context.documentId,
          baseVersion: context.version,
          baseDigest: context.digest,
          commands: [{ type: 'setNotes', slideId: context.slideIds[1], text: '越权' }]
        },
        'scope-out'
      )
    ).rejects.toMatchObject({ code: 'review_scope_denied' });
    // Inside the sealed slide: commits as a new version.
    const saved = (await scopedCall(
      context.service,
      [scope],
      'transact',
      {
        documentId: context.documentId,
        baseVersion: context.version,
        baseDigest: context.digest,
        commands: [{ type: 'setNotes', slideId: context.slideIds[0], text: '范围内' }]
      },
      'scope-in'
    )) as { version: number };
    expect(saved.version).toBe(context.version + 1);
  });

  test('scoped propose seals covered reviewScopes; scoped listing filters; scoped confirm is denied', async () => {
    const context = await deckWithTwoSlides();
    const scope: ReviewScope = {
      documentId: context.documentId,
      version: context.version,
      digest: context.digest,
      format: 'pptx',
      slideId: context.slideIds[0]!
    };
    const proposed = (await scopedCall(
      context.service,
      [scope],
      'propose',
      {
        documentId: context.documentId,
        baseVersion: context.version,
        baseDigest: context.digest,
        commands: [{ type: 'setNotes', slideId: context.slideIds[0], text: '提案备注' }]
      },
      'scope-propose'
    )) as { proposalId: string; reviewScopes: ReviewScope[]; candidate: { reviewScopes: unknown } };
    expect(proposed.reviewScopes).toHaveLength(1);
    expect(proposed.reviewScopes[0]).toMatchObject({ slideId: context.slideIds[0] });
    expect(proposed.candidate.reviewScopes).toEqual(proposed.reviewScopes);
    // The sealed selection rides on the stored proposal: a scoped human sees it.
    const scopedList = (await scopedCall(
      context.service,
      [scope],
      'listproposals',
      { documentId: context.documentId },
      ''
    )) as {
      proposals: Array<{ proposalId: string; reviewScopes?: ReviewScope[]; candidate?: unknown }>;
    };
    const entry = scopedList.proposals.find((item) => item.proposalId === proposed.proposalId);
    expect(entry).toBeTruthy();
    expect(entry!.reviewScopes).toEqual(proposed.reviewScopes);
    expect(entry!.candidate).toBeUndefined(); // scoped listing hides full candidates
    // confirm/reject/create/export are human operations outside any scope.
    await expect(
      scopedCall(
        context.service,
        [scope],
        'confirm',
        { documentId: context.documentId, proposalId: proposed.proposalId },
        'scope-confirm'
      )
    ).rejects.toMatchObject({ code: 'review_scope_denied' });
    await expect(
      scopedCall(
        context.service,
        [scope],
        'export',
        { documentId: context.documentId },
        'scope-export'
      )
    ).rejects.toMatchObject({ code: 'review_scope_denied' });
  });

  test('review scope validation: duplicates, invalid shapes and >16 scopes are refused', async () => {
    const context = await deckWithTwoSlides();
    const scope: ReviewScope = {
      documentId: context.documentId,
      version: context.version,
      digest: context.digest,
      format: 'pptx'
    };
    await expect(
      scopedCall(context.service, [scope, scope], 'inspect', { documentId: context.documentId }, '')
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      scopedCall(
        context.service,
        [{ ...scope, digest: 'not-hex' }],
        'inspect',
        { documentId: context.documentId },
        ''
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      scopedCall(
        context.service,
        Array.from({ length: 17 }, () => ({ ...scope })),
        'inspect',
        { documentId: context.documentId },
        ''
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });
});

describe('propose/confirm approval semantics on real bytes', () => {
  test('confirm commits the candidate content: notes change in the real package', async () => {
    const context = await createdDeck();
    const slideId = await firstSlideId(context);
    const proposed = (await context.service.invoke(
      actor,
      'propose',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: context.version,
        baseDigest: context.digest,
        commands: [{ type: 'setNotes', slideId, text: '人类批准的备注' }]
      }),
      'approve-propose'
    )) as { proposalId: string; proposalDigest: string; status: string };
    expect(proposed.status).toBe('pending');
    // Current document does not yet carry the note.
    const before = await inspectView(context);
    expect(before.metadata.slides[0]!.notes ?? '').not.toContain('人类批准的备注');
    const confirmed = (await context.service.invoke(
      actor,
      'confirm',
      JSON.stringify({
        documentId: context.documentId,
        proposalId: proposed.proposalId,
        proposalDigest: proposed.proposalDigest
      }),
      'approve-confirm'
    )) as { version: number; status: string };
    expect(confirmed.status).toBe('committed');
    expect(confirmed.version).toBe(context.version + 1);
    // The actual bytes changed: inspect reads the committed package.
    const after = await inspectView(context);
    expect(after.version).toBe(confirmed.version);
    expect(after.metadata.slides[0]!.notes ?? '').toContain('人类批准的备注');
    // Re-confirm is a conflict (already terminal).
    await expect(
      context.service.invoke(
        actor,
        'confirm',
        JSON.stringify({
          documentId: context.documentId,
          proposalId: proposed.proposalId,
          proposalDigest: proposed.proposalDigest
        }),
        'approve-reconfirm'
      )
    ).rejects.toMatchObject({ code: 'version_conflict' });
  });

  test('model invocations cannot self-approve; they may propose', async () => {
    const context = await createdDeck();
    const slideId = await firstSlideId(context);
    const model = humanContext({ source: 'model', callId: 'model-1' });
    const proposed = (await context.service.invokeWithContext(
      model,
      'propose',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: context.version,
        baseDigest: context.digest,
        commands: [{ type: 'setNotes', slideId, text: '模型提案' }]
      }),
      'model-propose'
    )) as { proposalId: string };
    await expect(
      context.service.invokeWithContext(
        humanContext({ source: 'model', callId: 'model-2' }),
        'confirm',
        JSON.stringify({ documentId: context.documentId, proposalId: proposed.proposalId }),
        'model-confirm'
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });

  test('partial confirm applies only the selected commands and keeps a continuation', async () => {
    const context = await createdDeck();
    const slideId = await firstSlideId(context);
    const proposed = (await context.service.invoke(
      actor,
      'propose',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: context.version,
        baseDigest: context.digest,
        commands: [
          { type: 'setNotes', slideId, text: '第一条' },
          { type: 'setNotes', slideId, text: '第二条' }
        ]
      }),
      'partial-propose'
    )) as { proposalId: string; proposalDigest: string };
    const partial = (await context.service.invoke(
      actor,
      'confirm',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: context.version,
        baseDigest: context.digest,
        proposalId: proposed.proposalId,
        proposalDigest: proposed.proposalDigest,
        acceptedCommandIndexes: [1]
      }),
      'partial-confirm'
    )) as { status: string; continuationProposalId: string; version: number };
    expect(partial.status).toBe('partially_committed');
    expect(partial.version).toBe(context.version + 1);
    expect(isEntityId(partial.continuationProposalId)).toBe(true);
    const after = await inspectView(context);
    expect(after.metadata.slides[0]!.notes ?? '').toContain('第二条');
    expect(after.metadata.slides[0]!.notes ?? '').not.toContain('第一条');
    const listed = (await context.service.invoke(
      actor,
      'listproposals',
      JSON.stringify({ documentId: context.documentId }),
      ''
    )) as { proposals: Array<{ proposalId: string; status: string }> };
    expect(
      listed.proposals.find((item) => item.proposalId === partial.continuationProposalId)
    ).toMatchObject({ status: 'pending' });
  });

  test('confirm after the document moved on merges the candidate into the current revision', async () => {
    const context = await createdDeck();
    const slideId = await firstSlideId(context);
    const proposed = (await context.service.invoke(
      actor,
      'propose',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: context.version,
        baseDigest: context.digest,
        commands: [{ type: 'setNotes', slideId, text: '合并提案' }]
      }),
      'merge-propose'
    )) as { proposalId: string; proposalDigest: string };
    // A direct transact moves the document forward after the propose.
    const moved = (await context.service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: context.version,
        baseDigest: context.digest,
        commands: [{ type: 'insertSlide', clientRef: 'later', title: '后到的页' }]
      }),
      'merge-transact'
    )) as { version: number };
    expect(moved.version).toBe(context.version + 1);
    const confirmed = (await context.service.invoke(
      actor,
      'confirm',
      JSON.stringify({
        documentId: context.documentId,
        proposalId: proposed.proposalId,
        proposalDigest: proposed.proposalDigest
      }),
      'merge-confirm'
    )) as { version: number; status: string };
    expect(confirmed.status).toBe('committed');
    const view = await inspectView(context);
    // Both effects present: the later slide AND the proposal's note.
    expect(view.metadata.slides.length).toBe(2);
    expect(view.metadata.slides[0]!.notes ?? '').toContain('合并提案');
  });
});

describe('CAS version conflicts and idempotent receipt replay', () => {
  test.each(['docx', 'xlsx', 'pptx'] as const)(
    '%s refuses missing and stale save baselines without losing the newer human revision',
    async (format) => {
      const { service } = makeService();
      const created = (await service.invoke(
        actor,
        'create',
        JSON.stringify({ format, title: '版本保护' }),
        `cas-create-${format}`
      )) as { documentId: string; version: number; digest: string };
      const commands =
        format === 'docx'
          ? [{ type: 'insertParagraph', text: '已保存的人工作业' }]
          : format === 'xlsx'
            ? [{ type: 'setTableCell', sheetId: 's1', cell: 'B2', value: '已保存的人工作业' }]
            : [{ type: 'insertSlide', clientRef: 'human-page', title: '已保存的人工作业' }];
      for (const operation of ['transact', 'propose', 'undo']) {
        await expect(
          service.invoke(
            actor,
            operation,
            JSON.stringify({
              documentId: created.documentId,
              ...(operation === 'undo' ? {} : { commands })
            }),
            `missing-${operation}`
          )
        ).rejects.toMatchObject({ code: 'version_conflict' });
      }
      const body = JSON.stringify({
        documentId: created.documentId,
        baseVersion: created.version,
        baseDigest: created.digest,
        commands
      });
      const saved = await service.invoke(actor, 'transact', body, 'human-save');
      expect(saved).toMatchObject({ version: 2 });
      // A lost response must replay its committed receipt, even with an old baseline.
      expect(await service.invoke(actor, 'transact', body, 'human-save')).toEqual(saved);
      await expect(
        service.invoke(actor, 'transact', body, 'stale-agent-save')
      ).rejects.toMatchObject({ code: 'version_conflict' });
      await expect(
        service.invoke(
          actor,
          'undo',
          JSON.stringify({
            documentId: created.documentId,
            baseVersion: created.version,
            baseDigest: created.digest
          }),
          'stale-undo'
        )
      ).rejects.toMatchObject({ code: 'version_conflict' });
      const reopened = await service.invoke(
        actor,
        'inspect',
        JSON.stringify({
          documentId: created.documentId
        }),
        ''
      );
      expect(reopened).toMatchObject({ version: 2, digest: (saved as { digest: string }).digest });
    }
  );

  test('a theme transact with a stale base is a version_conflict and never commits', async () => {
    const context = await createdDeck();
    await expect(
      context.service.invoke(
        actor,
        'transact',
        JSON.stringify({
          documentId: context.documentId,
          baseVersion: 99,
          baseDigest: 'b'.repeat(64),
          commands: [{ type: 'applyTheme', theme: 'business' }]
        }),
        'cas-theme'
      )
    ).rejects.toMatchObject({ code: 'version_conflict' });
    const view = await inspectView(context);
    expect(view.version).toBe(context.version); // untouched
  });

  test('render preview with a stale base is a version_conflict', async () => {
    const context = await createdDeck();
    const slideId = await firstSlideId(context);
    await expect(
      context.service.invoke(
        actor,
        'render',
        JSON.stringify({
          documentId: context.documentId,
          slideId,
          baseVersion: 99,
          baseDigest: 'b'.repeat(64),
          theme: 'business'
        }),
        ''
      )
    ).rejects.toMatchObject({ code: 'version_conflict' });
  });

  test('transact replay with the same key and body replays the receipt without re-applying', async () => {
    const context = await createdDeck();
    const slideId = await firstSlideId(context);
    const body = JSON.stringify({
      documentId: context.documentId,
      baseVersion: context.version,
      baseDigest: context.digest,
      commands: [{ type: 'setNotes', slideId, text: '只改一次' }]
    });
    const first = (await context.service.invoke(actor, 'transact', body, 'replay-1')) as {
      version: number;
      digest: string;
    };
    const replay = (await context.service.invoke(actor, 'transact', body, 'replay-1')) as {
      version: number;
      digest: string;
    };
    expect(replay.version).toBe(first.version);
    expect(replay.digest).toBe(first.digest);
    // Same key, different input: explicit conflict, still no third mutation.
    await expect(
      context.service.invoke(
        actor,
        'transact',
        JSON.stringify({
          documentId: context.documentId,
          baseVersion: context.version,
          baseDigest: context.digest,
          commands: [{ type: 'setNotes', slideId, text: '别的输入' }]
        }),
        'replay-1'
      )
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
    const view = await inspectView(context);
    expect(view.version).toBe(first.version);
  });

  test('create replay maps the domain idempotency error to the tool contract', async () => {
    const context = await createdDeck();
    await expect(
      context.service.invoke(
        actor,
        'create',
        JSON.stringify({ format: 'pptx', title: '不同内容', theme: 'business' }),
        'create-1'
      )
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
  });
});

describe('input budgets and authorized image assets', () => {
  test('opens and exports an authorized Office attachment above 20 MiB without losing bytes', async () => {
    const context = makeService();
    const huge = new OoxmlPackage(deckBytes()).replaceParts({
      'custom/preserved.bin': randomBytes(21 * 1024 * 1024)
    });
    await context.attachments.publish(actor, 'att-huge', 'huge.pptx', huge);
    const opened = (await context.service.invoke(
      actor,
      'open',
      JSON.stringify({ attachmentId: 'att-huge' }),
      'open-huge'
    )) as { documentId: string; version: number };
    const exported = (await context.service.invoke(
      actor,
      'export',
      JSON.stringify({ documentId: opened.documentId, targetVersion: opened.version }),
      'export-huge'
    )) as { attachmentId: string };
    expect(
      Buffer.from(context.attachments.published.get(exported.attachmentId)!).equals(
        Buffer.from(huge)
      )
    ).toBe(true);
  });

  test('a control body above 1 MiB is refused', async () => {
    const context = await createdDeck();
    await expect(
      context.service.invoke(
        actor,
        'inspect',
        JSON.stringify({ documentId: context.documentId, textSearch: 'x'.repeat(1_100_000) }),
        ''
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });

  test('generatepage resolves each photograph and screenshot in the same native canvas', async () => {
    const context = await createdDeck();
    const { service, documentId, attachments } = context;
    await attachments.publish(actor, 'photo', 'photo.png', tinyPng(30, 10));
    await attachments.publish(actor, 'screen', 'screen.png', tinyPng(10, 30));
    const started = (await service.invoke(
      actor,
      'startgeneration',
      JSON.stringify({
        documentId,
        outline: {
          title: 'Gallery',
          designMode: 'newTheme',
          theme: 'plain',
          replaceExisting: true,
          pages: [{ title: 'Gallery', purpose: 'Show both assets', layout: 'canvas' }]
        }
      }),
      'gallery-start'
    )) as { metadata: { generation: { id: string } } };
    const page = (screen: string) =>
      JSON.stringify({
        documentId,
        generationId: started.metadata.generation.id,
        pageIndex: 1,
        plan: {
          title: 'Gallery',
          images: [
            {
              assetId: 'photo',
              name: 'Hero',
              frame: { x: 0, y: 0, w: 100, h: 100 },
              picture: { fit: 'cover', behindText: true }
            },
            {
              assetId: screen,
              name: 'Screen',
              frame: { x: 60, y: 20, w: 35, h: 70 },
              picture: { fit: 'contain' }
            }
          ]
        }
      });
    const before = await inspectView(context);
    await expect(
      service.invoke(actor, 'generatepage', page('missing'), 'gallery-denied')
    ).rejects.toThrow();
    expect((await inspectView(context)).digest).toBe(before.digest);
    await service.invoke(actor, 'generatepage', page('screen'), 'gallery-save');
    const saved = await inspectView(context);
    expect(saved.metadata.slides).toHaveLength(1);
    expect(saved.metadata.slides[0]?.elements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Hero' }),
        expect.objectContaining({ name: 'Screen' })
      ])
    );
  });

  test('insertImage resolves an authorized attachment; a corrupt PNG is rejected by full decode', async () => {
    const context = await createdDeck();
    const slideId = await firstSlideId(context);
    await context.attachments.publish(actor, 'img-good', 'ok.png', tinyPng());
    await context.attachments.publish(actor, 'img-bad', 'bad.png', tinyPng(16, 16, true));
    const saved = (await context.service.invoke(
      actor,
      'transact',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: context.version,
        baseDigest: context.digest,
        commands: [{ type: 'insertImage', slideId, clientRef: 'hero', assetId: 'img-good' }]
      }),
      'img-good'
    )) as { version: number; digest: string };
    expect(saved.version).toBe(context.version + 1);
    // Corrupt IDAT CRC: the worker's full decode rejects before any commit.
    await expect(
      context.service.invoke(
        actor,
        'transact',
        JSON.stringify({
          documentId: context.documentId,
          baseVersion: saved.version,
          baseDigest: saved.digest,
          commands: [{ type: 'insertImage', slideId, clientRef: 'hero2', assetId: 'img-bad' }]
        }),
        'img-bad'
      )
    ).rejects.toThrow();
    // An asset the actor never published is not authorized.
    await expect(
      context.service.invoke(
        actor,
        'transact',
        JSON.stringify({
          documentId: context.documentId,
          baseVersion: saved.version,
          baseDigest: saved.digest,
          commands: [{ type: 'insertImage', slideId, clientRef: 'hero3', assetId: 'img-missing' }]
        }),
        'img-missing'
      )
    ).rejects.toThrow(/not found/);
  });
});

describe('generation state machine', () => {
  test.each(['initial', 'generated'])(
    'preserves human changes to the %s slide during newTheme generation',
    async (stage) => {
      const context = await createdDeck();
      const { service, documentId } = context;
      let call = 0;
      const invoke = (operation: string, input: Record<string, unknown>) =>
        service.invokeWithContext(
          humanContext({ source: operation === 'transact' ? 'human' : 'model' }),
          operation,
          JSON.stringify({ documentId, ...input }),
          `manual-slide-${++call}`
        );
      const generate = (pageIndex: number, text: string, overwrite = false) =>
        invoke('generatepage', {
          pageIndex,
          plan: { slides: [{ bullets: [text] }] },
          ...(overwrite ? { overwrite } : {})
        });
      await invoke('startgeneration', {
        outline: {
          title: '季度总结',
          designMode: 'newTheme',
          theme: 'tech',
          replaceExisting: true,
          pages: [
            { title: '进度', purpose: '进度概览', layout: 'bullets' },
            { title: '计划', purpose: '下一步', layout: 'bullets' }
          ]
        }
      });
      if (stage === 'generated') await generate(1, '初稿');
      const before = await inspectView(context);
      const slideId = before.metadata.slides[0]!.slideId;
      const notes = '现场补充的口径说明';
      await invoke('transact', {
        baseVersion: before.version,
        baseDigest: before.digest,
        commands: [{ type: 'setNotes', slideId, text: notes }]
      });
      const edited = await inspectView(context);
      await expect(generate(1, '改写进度')).rejects.toThrow('手动修改');
      expect(await inspectView(context)).toEqual(edited);
      if (stage === 'generated') {
        await generate(2, '下季度计划');
        const next = await inspectView(context);
        expect(next.metadata.slides).toHaveLength(2);
        expect(next.metadata.slides[0]).toMatchObject({ slideId, notes });
        expect(next.metadata.slides[1]!.elements).toContainEqual(
          expect.objectContaining({ text: '下季度计划' })
        );
      }
      await expect(generate(1, '改写进度', true)).resolves.toMatchObject({
        metadata: { generatedPage: 1 }
      });
    }
  );

  test('uses the matching opening as a cover and keeps it when revising its subtitle', async () => {
    const { service } = makeService();
    const title = '两地配送试行结果';
    const { documentId } = (await service.invoke(
      actor,
      'create',
      JSON.stringify({ title, format: 'pptx' }),
      'new-slide-deck'
    )) as { documentId: string };
    const outline = {
      title,
      designMode: 'newTheme',
      replaceExisting: true,
      pages: [
        { title, purpose: '介绍试行范围' },
        { title: '配送费减少', purpose: '说明变化' }
      ]
    };
    await service.invoke(
      actor,
      'startgeneration',
      JSON.stringify({ documentId, outline }),
      'start'
    );
    for (const [pageIndex, sentence] of [
      [1, '配送记录'],
      [2, '减少一次中转。'],
      [1, '本周配送记录']
    ] as const)
      await service.invoke(
        actor,
        'generatepage',
        JSON.stringify({ documentId, pageIndex, plan: { slides: [{ bullets: [sentence] }] } }),
        sentence
      );
    const { slides } = (await inspectView({ service, documentId })).metadata;
    expect(slides).toMatchObject([
      { layout: 'cover', elements: [{ text: title }, { text: '本周配送记录' }] },
      { layout: 'bullets' }
    ]);
  });

  test.each(['studio', 'launch', 'plain'])(
    'installs the %s outline theme when create used the default',
    async (theme) => {
      const { service, store } = makeService();
      const created = (await service.invoke(
        actor,
        'create',
        JSON.stringify({ title: 'Theme selection', format: 'pptx' }),
        'create-theme'
      )) as { documentId: string };
      const documentId = created.documentId;
      await service.invoke(
        actor,
        'startgeneration',
        JSON.stringify({
          documentId,
          outline: {
            title: 'Theme selection',
            designMode: 'newTheme',
            theme,
            replaceExisting: true,
            pages: [{ title: 'First', purpose: 'Summary', layout: 'bullets' }]
          }
        }),
        'start-theme'
      );
      await service.invoke(
        actor,
        'generatepage',
        JSON.stringify({
          documentId,
          pageIndex: 1,
          plan: { slides: [{ bullets: ['Saved fact 12'] }] }
        }),
        'generate-theme'
      );
      const saved = await store.readDocument(actor, documentId, 0);
      const xml = new TextDecoder().decode(
        new OoxmlPackage(saved.content).part('ppt/theme/theme1.xml')
      );
      const accents = { studio: 'E85D04', launch: '3DDCFF', plain: '444444' };
      expect(xml).toContain(accents[theme as keyof typeof accents]);
      expect((await inspectView({ service, documentId })).metadata.slides).toHaveLength(1);
    }
  );

  test('retains a selected theme variant during generation in the same family', async () => {
    const { service, store } = makeService();
    const created = (await service.invoke(
      actor,
      'create',
      JSON.stringify({ title: 'Variant', format: 'pptx', theme: 'studio', variant: 'vibrant' }),
      'create-variant'
    )) as { documentId: string };
    const documentId = created.documentId;
    const before = new OoxmlPackage((await store.readDocument(actor, documentId, 0)).content).part(
      'ppt/theme/theme1.xml'
    );
    await service.invoke(
      actor,
      'startgeneration',
      JSON.stringify({
        documentId,
        outline: {
          title: 'Variant',
          designMode: 'newTheme',
          theme: 'studio',
          replaceExisting: true,
          pages: [{ title: 'First', purpose: 'Summary', layout: 'bullets' }]
        }
      }),
      'start-variant'
    );
    await service.invoke(
      actor,
      'generatepage',
      JSON.stringify({ documentId, pageIndex: 1, plan: { slides: [{ bullets: ['Saved fact'] }] } }),
      'page-variant'
    );
    expect(
      new OoxmlPackage((await store.readDocument(actor, documentId, 0)).content).part(
        'ppt/theme/theme1.xml'
      )
    ).toEqual(before);
  });

  test('replays outline and explicit page requests across different call keys without advancing the draft', async () => {
    const context = await createdDeck();
    const { service, documentId } = context;
    const invoke = (operation: string, args: Record<string, unknown>, key: string) =>
      service.invoke(actor, operation, JSON.stringify({ documentId, ...args }), key) as Promise<{
        version: number;
        digest: string;
        metadata: { generation: GenerationState };
      }>;
    const outline = {
      title: 'Draft <&> literal \\u003c',
      designMode: 'newTheme',
      theme: 'tech',
      replaceExisting: true,
      pages: [{ title: 'One', purpose: 'Summary', layout: 'bullets' }]
    };
    const started = await invoke('startgeneration', { outline }, 'start-one');
    const again = await invoke('startgeneration', { outline }, 'start-two');
    expect(again).toEqual(started);
    const args = {
      generationId: started.metadata.generation.id,
      pageIndex: 1,
      plan: { slides: [{ bullets: ['Saved content'] }] }
    };
    const first = await invoke('generatepage', args, 'page-one');
    const replay = await invoke('generatepage', args, 'page-two');
    expect(replay).toEqual(first);
    expect((await inspectView(context)).metadata.slides).toHaveLength(1);
    const changed = await invoke(
      'generatepage',
      { ...args, plan: { slides: [{ bullets: ['Revised content'] }] } },
      'page-edit'
    );
    expect(changed.version).toBe(first.version + 1);
    expect((await inspectView(context)).metadata.slides).toHaveLength(1);
    await expect(
      invoke('generatepage', { ...args, generationId: 'different' }, 'wrong-generation')
    ).rejects.toThrow();
  });

  test.each([
    {
      layout: 'agenda',
      bullets: [
        '什么是 AgentOS',
        '核心概念与生命周期',
        '系统架构与核心组件',
        '工具编排与能力体系',
        '记忆与上下文管理',
        '多 Agent 协作',
        '安全与治理',
        '趋势与展望'
      ]
    },
    { layout: 'bullets', bullets: ['智能体运行环境与资源治理'] },
    { layout: 'columns', bullets: ['预算 | 120 | 万元'] },
    { layout: 'quote', bullets: ['谢谢观看'] }
  ])(
    'generatepage commits $layout content as exactly one page through the compute worker',
    async ({ layout, bullets }) => {
      const context = await createdDeck();
      const invoke = (operation: string, args: Record<string, unknown>, key: string) =>
        context.service.invoke(
          actor,
          operation,
          JSON.stringify({ documentId: context.documentId, ...args }),
          key
        );
      await invoke(
        'startgeneration',
        {
          outline: {
            title: '排版验收',
            designMode: 'newTheme',
            theme: 'tech',
            replaceExisting: true,
            pages: [{ title: '正文', purpose: '保留全部内容', layout }]
          }
        },
        'start'
      );
      const result = (await invoke(
        'generatepage',
        { pageIndex: 1, plan: { slides: [{ bullets }] } },
        'generate'
      )) as { metadata: { generation: GenerationState } };
      expect(result.metadata.generation).toMatchObject({ completedPages: 1, status: 'completed' });
      const view = await inspectView(context);
      expect(view.metadata.slides).toHaveLength(1);
      const saved = JSON.stringify(view.metadata.slides);
      for (const bullet of bullets)
        for (const part of bullet.split('|').map((value) => value.trim()))
          expect(saved).toContain(part);
    }
  );

  test.each([false, true])(
    'rejects actual text overflow without advancing or corrupting the page, replacing=%s',
    async (replacing) => {
      const context = await createdDeck();
      const invoke = (operation: string, args: Record<string, unknown>, key: string) =>
        context.service.invoke(
          actor,
          operation,
          JSON.stringify({ documentId: context.documentId, ...args }),
          key
        );
      await invoke(
        'startgeneration',
        {
          outline: {
            title: '固定页数',
            designMode: 'newTheme',
            theme: 'tech',
            replaceExisting: true,
            pages: [{ title: '结束', purpose: '总结', layout: 'cover' }]
          }
        },
        'single-page-outline'
      );
      if (replacing)
        await invoke(
          'generatepage',
          { pageIndex: 1, plan: { slides: [{ bullets: ['原正文'] }] } },
          'initial-page'
        );
      const before = await inspectView(context);
      await expect(
        invoke(
          'generatepage',
          {
            pageIndex: 1,
            plan: {
              slides: [{ bullets: Array.from({ length: 10 }, (_, index) => `第${index + 1}段`) }]
            }
          },
          'overflow-page'
        )
      ).rejects.toThrow(/占位符放不下这段内容/);
      const rejected = await inspectView(context);
      expect(rejected.version).toBe(before.version);
      expect(rejected.digest).toBe(before.digest);
      expect(rejected.metadata.slides).toEqual(before.metadata.slides);
      const retried = (await invoke(
        'generatepage',
        {
          pageIndex: 1,
          plan: { slides: [{ bullets: ['第一段；第二段；第三段'] }] }
        },
        'corrected-page'
      )) as { metadata: { generation: GenerationState } };
      expect(retried.metadata.generation).toMatchObject({ completedPages: 1, status: 'completed' });
      const saved = await inspectView(context);
      expect(saved.metadata.slides).toHaveLength(1);
      expect(JSON.stringify(saved.metadata.slides)).toContain('第一段；第二段；第三段');
    }
  );

  test.each(['section', 'end'])(
    'refuses body text on a title-only layout without saving: %s',
    async (layout) => {
      const context = await createdDeck();
      const invoke = (operation: string, args: Record<string, unknown>, key: string) =>
        context.service.invoke(
          actor,
          operation,
          JSON.stringify({ documentId: context.documentId, ...args }),
          key
        );
      await invoke(
        'startgeneration',
        {
          outline: {
            title: '只有标题',
            designMode: 'newTheme',
            theme: 'tech',
            replaceExisting: true,
            pages: [{ title: '分隔', purpose: '不放正文', layout }]
          }
        },
        'title-only'
      );
      const before = await inspectView(context);
      await expect(
        invoke(
          'generatepage',
          { pageIndex: 1, plan: { slides: [{ bullets: ['这段不能塞进标题页'] }] } },
          'title-only-body'
        )
      ).rejects.toThrow(/只有标题.*选用有正文框的版式.*保留原文/);
      const after = await inspectView(context);
      expect(after.version).toBe(before.version);
      expect(after.digest).toBe(before.digest);
      await invoke(
        'updateoutline',
        {
          outline: {
            title: '只有标题',
            pages: [{ title: '分隔', purpose: '保留结论', layout: 'bullets' }]
          }
        },
        'choose-body-layout'
      );
      await invoke(
        'generatepage',
        { pageIndex: 1, plan: { slides: [{ bullets: ['这段不能塞进标题页'] }] } },
        'retry-with-body'
      );
      const saved = await inspectView(context);
      expect(saved.metadata.slides).toHaveLength(1);
      expect(JSON.stringify(saved.metadata.slides)).toContain('这段不能塞进标题页');
    }
  );

  test.each([
    { pages: [{ title: '封面', purpose: '介绍', layout: 'cover' }] },
    { theme: 'tech', pages: [{ title: '封面', purpose: '介绍' }] },
    { designMode: 'newTheme', theme: 'unknown', pages: [{ title: '封面', purpose: '介绍' }] },
    { designMode: 'newTheme', pages: [{ title: '封面', purpose: '介绍', layout: 'title' }] }
  ])('rejects unusable outline before saving: %j', async (fields) => {
    const context = await createdDeck();
    await expect(
      context.service.invoke(
        actor,
        'startgeneration',
        JSON.stringify({
          documentId: context.documentId,
          outline: { title: '测试', ...fields }
        }),
        'invalid-outline'
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });
    const after = await inspectView(context);
    expect(after.version).toBe(context.version);
    expect(after.digest).toBe(context.digest);
  });

  test('corrects and persists the mode before generation, resumes after restart and exports actual pages', async () => {
    const context = await createdDeck();
    const templateSlideId = await firstSlideId(context);
    const invoke = (operation: string, args: Record<string, unknown>, key: string) =>
      context.service.invoke(
        actor,
        operation,
        JSON.stringify({ documentId: context.documentId, ...args }),
        key
      );
    const started = (await invoke(
      'startgeneration',
      {
        outline: { title: '旧设计', pages: [{ title: '旧封面', purpose: '介绍', templateSlideId }] }
      },
      'start-template'
    )) as { metadata: { generation: GenerationState } };
    expect(started.metadata.generation.designMode).toBe('preserveTemplate');
    await expect(
      invoke(
        'generatepage',
        { plan: { designMode: 'newTheme', theme: 'tech', slides: [{ layout: 'cover' }] } },
        'wrong-level'
      )
    ).rejects.toThrow(/office.updateoutline/);
    const outline = {
      title: '新设计',
      designMode: 'newTheme',
      theme: 'tech',
      replaceExisting: true,
      pages: [
        { title: '封面', purpose: '介绍', layout: 'cover' },
        { title: '实施', purpose: '行动', layout: 'bullets' }
      ]
    };
    const corrected = (await invoke('updateoutline', { outline }, 'correct-mode')) as {
      metadata: { generation: GenerationState };
    };
    expect(corrected.metadata.generation).toMatchObject({
      id: started.metadata.generation.id,
      title: '新设计',
      designMode: 'newTheme',
      theme: 'tech',
      replaceExisting: true,
      completedPages: 0
    });
    await expect(invoke('startgeneration', { outline }, 'duplicate-start')).resolves.toEqual(
      corrected
    );
    await expect(
      invoke(
        'startgeneration',
        { outline: { ...outline, title: 'Different task' } },
        'different-start'
      )
    ).rejects.toThrow(/office.updateoutline/);
    const revived = makeService(context.store);
    for (const pageIndex of [1, 2]) {
      const result = (await revived.service.invoke(
        actor,
        'generatepage',
        JSON.stringify({
          documentId: context.documentId,
          generationId: corrected.metadata.generation.id,
          pageIndex,
          plan: { slides: [{ bullets: [`第${pageIndex}页实际内容`] }] }
        }),
        `corrected-page-${pageIndex}`
      )) as { metadata: { generation: GenerationState } };
      expect(result.metadata.generation.completedPages).toBe(pageIndex);
      if (pageIndex === 2) expect(result.metadata.generation.status).toBe('completed');
    }
    const inspected = await inspectView({ ...context, service: revived.service });
    expect(inspected.metadata.slides).toHaveLength(2);
    await revived.service.invoke(
      actor,
      'export',
      JSON.stringify({
        documentId: context.documentId,
        baseVersion: inspected.version,
        baseDigest: inspected.digest
      }),
      'corrected-export'
    );
    const bytes = [...revived.attachments.published.values()][0]!;
    expect(bytes).toBeDefined();
    expect(JSON.stringify(inspected.metadata.slides)).toContain('第2页实际内容');
  });

  test('updating pending pages preserves generated receipts and disallows changing the saved design', async () => {
    const context = await startedGeneration();
    const invoke = (operation: string, args: Record<string, unknown>, key: string) =>
      context.service.invoke(
        actor,
        operation,
        JSON.stringify({ documentId: context.documentId, ...args }),
        key
      );
    const first = (await invoke(
      'generatepage',
      { plan: { slides: [{ bullets: ['已保存'] }] } },
      'first'
    )) as { metadata: { generation: GenerationState } };
    const state = first.metadata.generation;
    const pages = state.pages.map(({ title, purpose, layout }) => ({ title, purpose, layout }));
    pages[1]!.purpose = '更新待生成页';
    const updated = (await invoke(
      'updateoutline',
      { outline: { title: state.title, pages } },
      'pending-update'
    )) as { metadata: { generation: GenerationState } };
    expect(updated.metadata.generation.pages[0]).toEqual(state.pages[0]);
    expect(updated.metadata.generation).toMatchObject({
      completedPages: 1,
      status: 'generating',
      designMode: 'newTheme',
      theme: 'business'
    });
    for (const change of [
      { theme: 'tech' },
      { replaceExisting: true },
      { designMode: 'preserveTemplate' }
    ]) {
      await expect(
        invoke(
          'updateoutline',
          { outline: { title: state.title, pages, ...change } },
          JSON.stringify(change)
        )
      ).rejects.toMatchObject({ code: 'invalid_request' });
    }
    await expect(
      invoke('updateoutline', { outline: { title: state.title, pages: [] } }, 'remove-complete')
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect((await inspectView(context)).version).toBe(
      (updated as unknown as { version: number }).version
    );
  });

  async function startedGeneration(): Promise<{
    service: OfficeService;
    store: InMemoryDocumentStore;
    documentId: string;
    generationId: string;
  }> {
    const context = await createdDeck();
    const started = (await context.service.invoke(
      actor,
      'startgeneration',
      JSON.stringify({
        documentId: context.documentId,
        outline: {
          title: '生成流程',
          designMode: 'newTheme',
          theme: 'business',
          pages: [
            { title: '第一页', purpose: '封面', layout: 'cover' },
            { title: '第二页', purpose: '要点', layout: 'bullets' },
            { title: '第三页', purpose: '结尾', layout: 'bullets' }
          ]
        }
      }),
      'gen-start'
    )) as { metadata: { generation: { id: string } } };
    return {
      ...context,
      generationId: started.metadata.generation.id
    };
  }

  test('pages generate in outline order; skipping ahead is refused', async () => {
    const context = await startedGeneration();
    await expect(
      context.service.invoke(
        actor,
        'generatepage',
        JSON.stringify({
          documentId: context.documentId,
          generationId: context.generationId,
          pageIndex: 3,
          plan: { slides: [{ bullets: ['跳页'] }] }
        }),
        'gen-skip'
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });
    const page1 = (await context.service.invoke(
      actor,
      'generatepage',
      JSON.stringify({
        documentId: context.documentId,
        generationId: context.generationId,
        pageIndex: 1,
        plan: { slides: [{ bullets: ['封面内容'] }] }
      }),
      'gen-p1'
    )) as { metadata: { generation: { completedPages: number; status: string } } };
    expect(page1.metadata.generation.completedPages).toBe(1);
    expect(page1.metadata.generation.status).toBe('generating');
  });

  test('a mismatched generationId is refused; completed outline pages are immutable', async () => {
    const context = await startedGeneration();
    await expect(
      context.service.invoke(
        actor,
        'generatepage',
        JSON.stringify({
          documentId: context.documentId,
          generationId: 'generation-other',
          pageIndex: 1,
          plan: { slides: [{ bullets: ['x'] }] }
        }),
        'gen-wrong-id'
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });
    // Generate page 1, then rewriting its outline entry is refused.
    await context.service.invoke(
      actor,
      'generatepage',
      JSON.stringify({
        documentId: context.documentId,
        generationId: context.generationId,
        pageIndex: 1,
        plan: { slides: [{ bullets: ['内容'] }] }
      }),
      'gen-first'
    );
    await expect(
      context.service.invoke(
        actor,
        'updateoutline',
        JSON.stringify({
          documentId: context.documentId,
          outline: {
            title: '生成流程',
            designMode: 'newTheme',
            theme: 'business',
            pages: [{ title: '改写完成页', purpose: '不许', layout: 'cover' }]
          }
        }),
        'gen-rewrite'
      )
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });

  test('a completed page can be regenerated, replacing its slide', async () => {
    const context = await startedGeneration();
    await context.service.invoke(
      actor,
      'generatepage',
      JSON.stringify({
        documentId: context.documentId,
        generationId: context.generationId,
        pageIndex: 1,
        plan: { slides: [{ bullets: ['第一版'] }] }
      }),
      'gen-v1'
    );
    const before = await inspectView(context);
    const regenerated = (await context.service.invoke(
      actor,
      'generatepage',
      JSON.stringify({
        documentId: context.documentId,
        generationId: context.generationId,
        pageIndex: 1,
        plan: { slides: [{ bullets: ['第二版'] }] }
      }),
      'gen-v2'
    )) as { metadata: { generation: { completedPages: number } } };
    // completedPages does not double count on regeneration.
    expect(regenerated.metadata.generation.completedPages).toBe(1);
    const after = await inspectView(context);
    expect(after.metadata.slides.length).toBe(before.metadata.slides.length);
  });

  test('restart recovery: a new service instance continues from the stored state', async () => {
    const context = await startedGeneration();
    await context.service.invoke(
      actor,
      'generatepage',
      JSON.stringify({
        documentId: context.documentId,
        generationId: context.generationId,
        pageIndex: 1,
        plan: { slides: [{ bullets: ['第一页'] }] }
      }),
      'gen-restart-1'
    );
    const revived = new OfficeService({
      store: context.store,
      attachments: memoryAttachments(),
      compute: (job, signal) => new ComputeHost().run(job, signal),
      installationAuthorizer: { authorize: async () => true }
    });
    liveServices.push(revived);
    const page2 = (await revived.invoke(
      actor,
      'generatepage',
      JSON.stringify({
        documentId: context.documentId,
        generationId: context.generationId,
        pageIndex: 2,
        plan: { slides: [{ bullets: ['第二页'] }] }
      }),
      'gen-restart-2'
    )) as { metadata: { generation: { completedPages: number; status: string } } };
    expect(page2.metadata.generation.completedPages).toBe(2);
    expect(page2.metadata.generation.status).toBe('generating');
  });
});

test('fills a preserved template page in place, keeps its identity and resumes/retries without appending', async () => {
  const context = await createdDeck();
  const before = await inspectView(context);
  const originalIds = before.metadata.slides.map((page) => page.slideId);
  const sourceId = originalIds[0]!;
  const start = (await context.service.invoke(
    actor,
    'startgeneration',
    JSON.stringify({
      documentId: context.documentId,
      outline: {
        title: '模板填写',
        designMode: 'preserveTemplate',
        pages: [{ title: '实际项目', purpose: '介绍', templateSlideId: sourceId }]
      }
    }),
    'preserve-start'
  )) as { metadata: { generation: GenerationState } };
  const revived = makeService(context.store);
  const args = {
    documentId: context.documentId,
    generationId: start.metadata.generation.id,
    pageIndex: 1,
    plan: { slides: [{}] }
  };
  const first = await revived.service.invoke(
    actor,
    'generatepage',
    JSON.stringify(args),
    'preserve-fill'
  );
  expect(
    await revived.service.invoke(actor, 'generatepage', JSON.stringify(args), 'preserve-retry')
  ).toEqual(first);
  const after = await inspectView({ ...context, service: revived.service });
  expect(after.metadata.slides.map((page) => page.slideId)).toEqual(originalIds);
  expect(JSON.stringify(after.metadata.slides[0])).toContain('实际项目');
});

test('lays out repeated prototypes atomically, protects edits, restores versions and exports clean PPTX files', async () => {
  const ctx = await createdDeck();
  const { service, store, documentId, attachments } = ctx;
  let request = 0;
  const invoke = (
    operation: string,
    input: Record<string, unknown>,
    source: 'model' | 'human' = 'human'
  ) =>
    service.invokeWithContext(
      humanContext({ source }),
      operation,
      JSON.stringify({ documentId, ...input }),
      `layout-${++request}`
    );
  const head = () => store.readDocument(actor, documentId, 0);
  const deck = await inspectView(ctx);
  const prototype = deck.metadata.slides[0]!.slideId;
  const originalIds = deck.metadata.slides.map((slide) => slide.slideId);
  const outline = (titles: string[]) => ({
    title: 'Progress',
    designMode: 'preserveTemplate',
    pages: titles.map((title) => ({ title, purpose: 'Report', templateSlideId: prototype }))
  });
  const generationOf = async (operation: string, input: Record<string, unknown>) => {
    const receipt = (await invoke(operation, input)) as {
      metadata: { generation: GenerationState };
    };
    return receipt.metadata.generation;
  };
  const titles = ['First', 'Second', 'Third'];
  const start = await generationOf('startgeneration', { outline: outline(titles) });
  const ids = start.pages.map((page) => page.slideId!);
  expect(new Set(ids).size).toBe(3);
  expect(start.baseVersion).toBe(ctx.version);
  expect(ids[0]).toBe(prototype);
  expect((await inspectView(ctx)).metadata.slides.map((slide) => slide.slideId)).toEqual([
    ...ids,
    ...originalIds.slice(1)
  ]);
  await expect(invoke('inspect', {})).resolves.toMatchObject({
    generation: { id: start.id, baseVersion: ctx.version }
  });
  expect(
    (await generationOf('updateoutline', { outline: outline(titles) })).pages.map(
      (page) => page.slideId
    )
  ).toEqual(ids);
  await expect(invoke('export', {}, 'model')).rejects.toThrow('生成尚未完成');
  const draft = (await invoke('export', {})) as { attachmentId: string };
  const assertClean = (bytes: Uint8Array) => {
    const pkg = new OoxmlPackage(bytes);
    expect(pkg.has('docProps/keecoGeneration.xml')).toBe(false);
    for (const name of ['_rels/.rels', '[Content_Types].xml'])
      expect(new TextDecoder().decode(pkg.part(name))).not.toContain('keecoGeneration');
  };
  assertClean(attachments.published.get(draft.attachmentId)!);
  const written = (index: number, overwrite = false) =>
    invoke('generatepage', {
      generationId: start.id,
      pageIndex: index,
      plan: { slides: [{}] },
      ...(overwrite ? { overwrite } : {})
    });
  await written(1);
  const more = await generationOf('updateoutline', { outline: outline([...titles, 'Fourth']) });
  expect(more.pages.slice(0, 3).map((page) => page.slideId)).toEqual(ids);
  expect(more.copies).toHaveLength(3);
  await expect(
    invoke('updateoutline', {
      outline: outline(titles),
      baseVersion: ctx.version,
      baseDigest: ctx.digest
    })
  ).rejects.toMatchObject({ code: 'version_conflict' });
  const fewer = await generationOf('updateoutline', { outline: outline(titles.slice(0, 2)) });
  expect(fewer.copies).toHaveLength(1);
  const beforeEdit = await head();
  await invoke('transact', {
    baseVersion: beforeEdit.version,
    baseDigest: beforeEdit.digest,
    commands: [{ type: 'setNotes', slideId: ids[1], text: 'Manual notes' }]
  });
  const edited = await head();
  await expect(written(2)).rejects.toThrow('手动修改');
  await expect(invoke('updateoutline', { outline: outline(['First']) })).rejects.toThrow(
    '已被编辑'
  );
  expect((await head()).version).toBe(edited.version);
  // Files saved by an older version may contain the original document's live generation.
  const legacy = await attachments.publish(
    actor,
    'legacy-progress-file',
    'legacy.pptx',
    edited.content
  );
  const imported = (await service.invoke(
    actor,
    'open',
    JSON.stringify({ attachmentId: legacy.id }),
    'layout-legacy-import'
  )) as { documentId: string };
  const copy = await store.readDocument(actor, imported.documentId, 0);
  expect(copy.version).toBe(1);
  assertClean(copy.content);
  const filled = await written(2, true);
  expect(await written(2, true)).toEqual(filled);
  const beforeSecondEdit = await head();
  await invoke('transact', {
    baseVersion: beforeSecondEdit.version,
    baseDigest: beforeSecondEdit.digest,
    commands: [{ type: 'setNotes', slideId: ids[1], text: 'Updated again' }]
  });
  await expect(written(2)).rejects.toThrow('手动修改');
  await expect(written(2, true)).resolves.toMatchObject({ version: beforeSecondEdit.version + 2 });
  const final = (await invoke('export', {}, 'model')) as { attachmentId: string };
  assertClean(attachments.published.get(final.attachmentId)!);
  expect(new OoxmlPackage(attachments.published.get(final.attachmentId)!).styleDigests()).toEqual(
    new OoxmlPackage(
      (await store.readDocument(actor, documentId, ctx.version)).content
    ).styleDigests()
  );
  const next = await generationOf('startgeneration', { outline: outline(['First', 'Second']) });
  expect(next.id).not.toBe(start.id);
  const latest = await head();
  await invoke('undo', {
    baseVersion: latest.version,
    baseDigest: latest.digest,
    targetVersion: start.baseVersion
  });
  expect((await head()).digest).toBe(ctx.digest);
  expect(await invoke('inspect', {})).not.toHaveProperty('generation');
});

test('model slide text reads keep the full inspection and respect selected slides', async () => {
  const context = await createdDeck();
  const { service, documentId, digest, version } = context;
  const raw = await inspectView(context);
  const slideId = raw.metadata.slides[0]!.slideId;
  const args = JSON.stringify({ documentId, offset: 0, targetVersion: version });
  const model = humanContext({ source: 'model' });
  const view = await service.invokeWithContext(model, 'inspect', args, '');
  expect(view).toMatchObject({
    version,
    digest,
    metadata: {
      coverage: 'slide-text',
      slideCount: raw.metadata.slides.length,
      slides: expect.arrayContaining([
        expect.objectContaining({ slideId, text: expect.stringContaining('季度总结') })
      ])
    }
  });
  const title = raw.metadata.slides[0]!.elements[0] as { elementId: string };
  const page = view as { metadata: { slides: Array<{ elements: unknown[] }> } };
  expect(page.metadata.slides[0]!.elements).toEqual([
    { elementId: title.elementId, kind: 'shape', name: 'Title', firstLine: '季度总结' }
  ]);
  expect(
    await service.invokeWithContext(model, 'inspect', JSON.stringify({ documentId }), '')
  ).toEqual({ ...raw, metadata: { ...raw.metadata, issues: [] } });
  await expect(
    service.invokeWithReviews(
      model,
      [{ documentId, version, digest, format: 'pptx', slideId }],
      'inspect',
      args,
      ''
    )
  ).rejects.toMatchObject({ code: 'invalid_request' });
});

test('Word model receipts index saved chapters and tables, with bounded reads pinned to their revision', async () => {
  const { service } = makeService();
  const invoke = (operation: string, args: object) =>
    service.invokeWithContext(
      humanContext({ source: 'model' }),
      operation,
      JSON.stringify(args),
      newEntityId()
    );
  const title = '研究报告';
  const text = '正文🧭「示例」'.repeat(2600);
  const saved = (await invoke('create', {
    format: 'docx',
    title,
    plan: {
      kind: 'docx',
      title,
      blocks: [
        { type: 'paragraph', style: 'Heading1', text: '研究方法' },
        { type: 'paragraph', text },
        ...Array.from({ length: 32 }, (_, i) => ({
          type: 'paragraph',
          style: 'Heading2',
          text: '方法细节 ' + i
        })),
        { type: 'paragraph', style: 'Heading1', text: '研究结果' },
        {
          type: 'table',
          rows: [
            ['名称', '数量'],
            ['样本', '19']
          ]
        }
      ]
    }
  })) as {
    documentId: string;
    digest: string;
    version: number;
    metadata: { outline: { blockId: string; text?: string; type?: string; offset: number }[] };
  };
  const { documentId, version, digest } = saved;
  expect(Buffer.byteLength(JSON.stringify(saved))).toBeLessThan(4096);
  expect(saved.metadata).toMatchObject({
    statistics: { tables: 1 },
    outlineOmitted: expect.any(Number)
  });
  expect(saved.metadata).not.toHaveProperty('blocks');
  const heading = saved.metadata.outline.find((b) => b.text === '研究结果')!;
  const table = saved.metadata.outline.find((b) => b.type === 'table')!;
  const inspect = (input: object) =>
    invoke('inspect', input) as Promise<{
      metadata: { blocks: { blockId: string; text?: string }[] };
      next?: { input: object };
    }>;
  const first = await inspect({ documentId, offset: 0 });
  expect(first.metadata).toMatchObject({ partial: true, outline: saved.metadata.outline });
  expect(first.next?.input).toMatchObject({ documentId, targetVersion: version });
  const cells = await inspect({ documentId, target: { blockId: table.blockId } });
  expect(cells.metadata.blocks.filter((b) => b.text).map((b) => b.text)).toEqual([
    '名称',
    '数量',
    '样本',
    '19'
  ]);
  expect((await inspect({ documentId, offset: heading.offset })).metadata.blocks[0]).toMatchObject({
    text: '研究结果'
  });
  await expect(
    service.invokeWithReviews(
      humanContext({ source: 'model' }),
      [{ documentId, version, digest, format: 'docx', blockId: heading.blockId }],
      'inspect',
      JSON.stringify({ documentId, offset: 0 }),
      ''
    )
  ).rejects.toMatchObject({ code: 'invalid_request' });
  const updated = await invoke('transact', {
    documentId,
    baseVersion: version,
    baseDigest: digest,
    commands: [{ type: 'setTextBody', blockId: heading.blockId, text: '修订结果' }]
  });
  expect(updated).toMatchObject({
    metadata: { outline: expect.arrayContaining([expect.objectContaining({ text: '修订结果' })]) }
  });
  let page = first;
  let body = '';
  for (let i = 0; i < 10; i++) {
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(32 * 1024);
    body += page.metadata.blocks.map((b) => b.text).join('');
    if (!page.next) break;
    page = await inspect(page.next.input);
  }
  expect(page.next).toBeUndefined();
  expect(body).toContain(text);
  expect(body).toContain('研究结果');
  expect(body).not.toContain('修订结果');
});

test('native model writes return compact receipts and explicit inspection still reads the saved workbook', async () => {
  const { service } = makeService();
  const made = (await service.invoke(
    actor,
    'create',
    JSON.stringify({ format: 'xlsx', title: '财务核对' }),
    'model-receipt-create'
  )) as { documentId: string; version: number; digest: string };
  const saved = (await service.invokeWithContext(
    humanContext({ source: 'model' }),
    'transact',
    JSON.stringify({
      documentId: made.documentId,
      baseVersion: made.version,
      baseDigest: made.digest,
      commands: [{ type: 'setTableCell', sheetId: 's1', cell: 'A1', value: '已保存的值' }]
    }),
    'model-receipt-write'
  )) as { version: number; metadata: Record<string, unknown> };
  expect(saved.version).toBe(made.version + 1);
  expect(saved.metadata.inspectionRequired).toBe(true);
  expect(saved.metadata).not.toHaveProperty('sheets');
  expect(saved.metadata).not.toHaveProperty('inspect');
  const inspected = await service.invokeWithContext(
    humanContext({ source: 'model' }),
    'inspect',
    JSON.stringify({ documentId: made.documentId }),
    ''
  );
  expect(JSON.stringify(inspected)).toContain('已保存的值');
});

test('pins ordinary previews to the selected saved revision without mutating it', async () => {
  const { service, store } = makeService();
  const doc = (await service.invoke(
    actor,
    'create',
    JSON.stringify({ format: 'xlsx', title: 'Pinned preview' }),
    'preview-pin-create'
  )) as { documentId: string; version: number; digest: string };
  await expect(
    service.invoke(
      actor,
      'render',
      JSON.stringify({
        documentId: doc.documentId,
        baseVersion: doc.version,
        baseDigest: doc.digest
      }),
      ''
    )
  ).resolves.toMatchObject({ version: doc.version, digest: doc.digest });
  await expect(
    service.invoke(
      actor,
      'render',
      JSON.stringify({
        documentId: doc.documentId,
        baseVersion: doc.version,
        baseDigest: '0'.repeat(64)
      }),
      ''
    )
  ).rejects.toMatchObject({ code: 'version_conflict' });
  await expect(
    service.invoke(
      actor,
      'render',
      JSON.stringify({ documentId: doc.documentId, baseVersion: doc.version }),
      ''
    )
  ).rejects.toThrow('同时传入');
  expect((await store.readDocument(actor, doc.documentId, 0)).version).toBe(doc.version);
});

test('a saved text receipt uses the actual output bytes and preserves the inspection requirement', async () => {
  const context = await createdDeck();
  const { service, documentId, version, digest } = context;
  const slide = (await inspectView(context)).metadata.slides[0]!;
  const element = slide.elements[0] as { elementId: string };
  const saved = (await service.invokeWithContext(
    humanContext({ source: 'model' }),
    'transact',
    JSON.stringify({
      documentId,
      baseVersion: version,
      baseDigest: digest,
      commands: [
        {
          type: 'replaceText',
          elementId: element.elementId,
          expectedText: '季度总结',
          text: '年度总结'
        }
      ]
    }),
    newEntityId()
  )) as Record<string, unknown>;
  expect(saved).toMatchObject({
    version: version + 1,
    metadata: {
      inspectionRequired: true,
      savedText: {
        coverage: 'slide-text',
        partial: false,
        slides: expect.arrayContaining([
          expect.objectContaining({
            slideId: slide.slideId,
            text: expect.stringContaining('年度总结')
          })
        ])
      }
    }
  });
  expect(saved).toStrictEqual(JSON.parse(JSON.stringify(saved)));
  expect(modelWriteReceipt('transact', saved)).toEqual(saved);
  expect(modelWriteReceipt('transact', saved, true).metadata).not.toHaveProperty('savedText');
});

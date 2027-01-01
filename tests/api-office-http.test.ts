import { createHash } from 'node:crypto';
import { isEntityId } from '@keeco/ids';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { DocumentHostAttachments } from '@keeco/execution-plane';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  InMemoryDocumentStore,
  assertDocumentResources,
  type DocumentActor,
  type DocumentAttachments
} from '@keeco/document';
import { ComputeHost, OfficeService } from '@keeco/office';
import { createOfficePlugin } from '@keeco/plugins/documents';
import { Context } from '@keeco/cordis';
import { DocxFormatEngine } from '../packages/office/src/docx-format.js';
import {
  registerAgentAttachmentRoutes,
  type AgentAttachmentRouteOptions
} from '../apps/api/src/agent-attachments.js';
import {
  OFFICE_HTTP_INSTALLATION,
  createOfficePluginToolInvoker,
  firstPartyOfficeAuthorizer,
  officeAttachmentsFromDocumentHost,
  officeHttpEnvelope
} from '../apps/api/src/office-invoker.js';
import { registerPluginToolRoutes } from '../apps/api/src/plugin-tools.js';
import type { SessionPrincipal } from '../apps/api/src/session-auth.js';

/**
 * P14-5b production HTTP: frontend invokeOffice
 * POST /api/self/v1/plugins/deployment:keeco.office.office/tools/{op}
 * is a human caller over the Document authority. Other installations 404.
 * Render preview bytes download through GET /api/self/v1/agent-attachments/download.
 */

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const PRINCIPAL = {
  user: { tenantId: 'tenant-1', id: 'user-1' }
} as unknown as SessionPrincipal;

function memoryDocumentAttachments(): DocumentAttachments {
  const meta = new InMemoryArtifactMetaStore();
  return new DocumentHostAttachments(new ArtifactService(meta, new InMemoryBlobStore()), meta);
}

async function officeApp(
  attachments: DocumentAttachments | null = memoryDocumentAttachments(),
  callbacks?: {
    revision: Parameters<typeof createOfficePluginToolInvoker>[1];
    failure: () => void;
  },
  extractAttachmentText?: NonNullable<AgentAttachmentRouteOptions['extractAttachmentText']>
): Promise<FastifyInstance> {
  const computeHost = new ComputeHost();
  const service =
    attachments === null
      ? null
      : new OfficeService({
          store: new InMemoryDocumentStore(),
          attachments: officeAttachmentsFromDocumentHost(attachments),
          compute: (job, signal) => computeHost.run(job, signal),
          installationAuthorizer: firstPartyOfficeAuthorizer({
            installations: [OFFICE_HTTP_INSTALLATION]
          })
        });
  const app = Fastify({ logger: false, routerOptions: { maxParamLength: 256 } });
  app.decorateRequest('sessionPrincipal', null);
  app.addHook('onRequest', async (request) => {
    if (request.headers['x-test-principal'] === 'yes') {
      request.sessionPrincipal = PRINCIPAL;
    }
  });
  registerPluginToolRoutes(app, {
    invoker: service
      ? createOfficePluginToolInvoker(service, callbacks?.revision, callbacks?.failure)
      : null
  });
  registerAgentAttachmentRoutes(app, {
    attachments,
    ...(extractAttachmentText ? { extractAttachmentText } : {})
  });
  await app.ready();
  cleanup.push(async () => {
    await app.close();
    await service?.close();
    await computeHost.dispose();
  });
  return app;
}

const AUTHED = { 'x-test-principal': 'yes' } as const;
const OFFICE = `/api/self/v1/plugins/${encodeURIComponent(OFFICE_HTTP_INSTALLATION)}`;

describe('office HTTP plugin-tool invoker', () => {
  it.each(['blank', 'plain'])(
    'submits header page numbers through HTTP for %s documents',
    async (theme) => {
      const app = await officeApp();
      const created = await app.inject({
        method: 'POST',
        url: `${OFFICE}/tools/create`,
        headers: { ...AUTHED, 'idempotency-key': `page-number-create-${theme}` },
        payload: { input: { title: 'Header page number', format: 'docx', theme } }
      });
      expect(created.statusCode, created.body).toBe(200);
      const { documentId, version, digest } = created.json();
      const response = await app.inject({
        method: 'POST',
        url: `${OFFICE}/tools/transact`,
        headers: { ...AUTHED, 'idempotency-key': `page-number-header-${theme}` },
        payload: {
          input: {
            documentId,
            baseVersion: version,
            baseDigest: digest,
            commands: [{ type: 'insertPageNumber', target: 'header' }]
          }
        }
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ documentId, version: version + 1 });
      const receipt = response.json();
      const removed = await app.inject({
        method: 'POST',
        url: `${OFFICE}/tools/transact`,
        headers: { ...AUTHED, 'idempotency-key': `page-number-remove-${theme}` },
        payload: {
          input: {
            documentId,
            baseVersion: receipt.version,
            baseDigest: receipt.digest,
            commands: [{ type: 'removePageNumber', target: 'header' }]
          }
        }
      });
      expect(removed.statusCode, removed.body).toBe(200);
      expect(removed.json()).toMatchObject({ documentId, version: version + 2 });
      const inspected = await app.inject({
        method: 'POST',
        url: `${OFFICE}/tools/inspect`,
        headers: AUTHED,
        payload: { input: { documentId } }
      });
      expect(inspected.statusCode, inspected.body).toBe(200);
      expect(
        inspected
          .json()
          .result.inspect.pageStories.at(-1)
          .header.some((paragraph: { runs: Array<{ field?: string }> }) =>
            paragraph.runs.some((run) => run.field === 'page')
          )
      ).toBe(false);
    }
  );

  it('returns the resource owner reason through the HTTP error boundary', async () => {
    const attachments = memoryDocumentAttachments();
    attachments.read = async () => {
      assertDocumentResources(Number.MAX_SAFE_INTEGER, 'Office 附件读取');
      throw new Error('Expected the resource owner to reject this allocation');
    };
    const app = await officeApp(attachments);
    const response = await app.inject({
      method: 'POST',
      url: `${OFFICE}/tools/open`,
      headers: { ...AUTHED, 'idempotency-key': 'resource-error' },
      payload: { input: { attachmentId: 'attachment' } }
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      code: 'compute_unavailable',
      message: expect.stringContaining('Office 附件读取需要处理')
    });
    expect(response.json().message).toContain('原文件未修改');
  });
  it('opens a legacy attachment alias and its canonical artifact UUID as one saved document', async () => {
    const attachments = memoryDocumentAttachments();
    const bytes = new DocxFormatEngine().create('同一份原件', '').document;
    const actor = { tenantId: 'tenant-1', userId: 'user-1' };
    const published = await attachments.publish(actor, {
      id: 'legacy-import-alias',
      name: '同一份.docx',
      mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      content: Buffer.from(bytes)
    });
    expect(isEntityId(published.artifactId)).toBe(true);
    const app = await officeApp(attachments);
    const open = (attachmentId: string, key: string) =>
      app.inject({
        method: 'POST',
        url: `${OFFICE}/tools/open`,
        headers: { ...AUTHED, 'idempotency-key': key },
        payload: { input: { attachmentId } }
      });
    const first = await open('legacy-import-alias', 'open-legacy');
    expect(first.statusCode, first.body).toBe(200);
    const second = await open(published.artifactId!, 'open-canonical');
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json().documentId).toBe(first.json().documentId);
    expect(isEntityId(second.json().documentId)).toBe(true);
  });
  it('preserves a committed Document response when derived resource projection fails', async () => {
    const revision = vi.fn(async () => {
      throw new Error('catalog temporarily unavailable');
    });
    const failure = vi.fn();
    const app = await officeApp(memoryDocumentAttachments(), { revision, failure });
    const created = await app.inject({
      method: 'POST',
      url: `${OFFICE}/tools/create`,
      headers: { ...AUTHED, 'idempotency-key': 'create-projection-failure' },
      payload: { input: { title: 'Still saved', format: 'docx' } }
    });
    expect(created.statusCode, created.body).toBe(200);
    expect(revision).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      ownerUserId: 'user-1',
      documentId: created.json().documentId,
      version: 1
    });
    expect(failure).toHaveBeenCalledOnce();
    const inspected = await app.inject({
      method: 'POST',
      url: `${OFFICE}/tools/inspect`,
      headers: AUTHED,
      payload: { input: { documentId: created.json().documentId } }
    });
    expect(inspected.statusCode, inspected.body).toBe(200);
    expect(inspected.json()).toMatchObject({ documentId: created.json().documentId, version: 1 });
  });

  it('wraps capabilities under result for the frontend envelope', () => {
    const envelope = officeHttpEnvelope({
      handler: 'keeco-office',
      formats: { pptx: { available: true } }
    });
    expect(envelope.result).toMatchObject({
      handler: 'keeco-office',
      formats: { pptx: { available: true } }
    });
  });

  it('answers 404 for a non-office installation (does not 503-fake other plugins)', async () => {
    const app = await officeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/self/v1/plugins/inst-1/tools/transact',
      headers: AUTHED,
      payload: { input: {} }
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ code: 'plugin_tool_not_found' });
  });

  it('answers 404 for an unknown office tool name', async () => {
    const app = await officeApp();
    const response = await app.inject({
      method: 'POST',
      url: `${OFFICE}/tools/not-a-tool`,
      headers: AUTHED,
      payload: { input: {} }
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ code: 'plugin_tool_not_found' });
  });

  it('serves capabilities and create/inspect over the human HTTP path', async () => {
    const app = await officeApp();
    const caps = await app.inject({
      method: 'POST',
      url: `${OFFICE}/tools/capabilities`,
      headers: AUTHED,
      payload: { input: {} }
    });
    expect(caps.statusCode).toBe(200);
    const capBody = caps.json() as { result?: { formats?: { pptx?: { available: boolean } } } };
    expect(capBody.result?.formats?.pptx?.available).toBe(true);

    const created = await app.inject({
      method: 'POST',
      url: `${OFFICE}/tools/create`,
      headers: { ...AUTHED, 'idempotency-key': 'create-http-1' },
      payload: { input: { title: 'HTTP deck', format: 'pptx', theme: 'business' } }
    });
    expect(created.statusCode).toBe(200);
    const createdBody = created.json() as {
      documentId: string;
      version: number;
      digest: string;
      format: string;
    };
    expect(isEntityId(createdBody.documentId)).toBe(true);
    expect(createdBody.version).toBe(1);
    expect(createdBody.format).toBe('pptx');

    const inspected = await app.inject({
      method: 'POST',
      url: `${OFFICE}/tools/inspect`,
      headers: AUTHED,
      payload: { input: { documentId: createdBody.documentId } }
    });
    expect(inspected.statusCode).toBe(200);
    const inspectBody = inspected.json() as {
      documentId: string;
      result?: { inspect?: { slides?: unknown[] }; slides?: unknown[] };
    };
    expect(inspectBody.documentId).toBe(createdBody.documentId);
    const slides = inspectBody.result?.inspect?.slides ?? inspectBody.result?.slides;
    expect(Array.isArray(slides) && slides.length > 0).toBe(true);
  });

  it('serves source create, edit and inspect through the canonical API and legacy alias', async () => {
    const app = await officeApp();
    const canonical = `/api/v1/plugins/${encodeURIComponent(OFFICE_HTTP_INSTALLATION)}`;
    const created = await app.inject({
      method: 'POST',
      url: `${canonical}/tools/create`,
      headers: { ...AUTHED, 'idempotency-key': 'create-source-http' },
      payload: { input: { title: 'HTTP notes', format: 'markdown' } }
    });
    expect(created.statusCode).toBe(200);
    const source = created.json() as { documentId: string; format: string; name: string };
    expect(source).toMatchObject({ format: 'markdown', name: 'HTTP notes.md' });
    const edited = await app.inject({
      method: 'POST',
      url: `${canonical}/tools/transact`,
      headers: { ...AUTHED, 'idempotency-key': 'edit-source-http' },
      payload: {
        input: {
          documentId: source.documentId,
          commands: [
            {
              type: 'patchSourceRange',
              startCharacter: 0,
              endCharacter: 1,
              expectedText: '\n',
              replacement: '# HTTP notes\n'
            }
          ]
        }
      }
    });
    expect(edited.statusCode).toBe(200);
    const inspected = await app.inject({
      method: 'POST',
      url: `${OFFICE}/tools/inspect`,
      headers: AUTHED,
      payload: { input: { documentId: source.documentId } }
    });
    expect(inspected.statusCode).toBe(200);
    expect(inspected.json()).toMatchObject({
      format: 'markdown',
      result: { text: '# HTTP notes\n', inspect: { text: '# HTTP notes\n' } }
    });
  });

  it('serves the existing Word editor envelope through the canonical API and legacy alias', async () => {
    const app = await officeApp();
    const canonical = `/api/v1/plugins/${encodeURIComponent(OFFICE_HTTP_INSTALLATION)}`;
    const created = await app.inject({
      method: 'POST',
      url: `${canonical}/tools/create`,
      headers: { ...AUTHED, 'idempotency-key': 'create-word-http' },
      payload: { input: { title: 'HTTP Word', format: 'docx', theme: 'blank' } }
    });
    expect(created.statusCode).toBe(200);
    const word = created.json() as {
      documentId: string;
      version: number;
      digest: string;
      result: { inspect: { blocks: Array<{ blockId: string; text: string }> } };
    };
    expect(word.result.inspect.blocks[0]?.text).toBe('HTTP Word');
    const blockId = word.result.inspect.blocks[0]!.blockId;
    const edited = await app.inject({
      method: 'POST',
      url: `${OFFICE}/tools/transact`,
      headers: { ...AUTHED, 'idempotency-key': 'edit-word-http' },
      payload: {
        input: {
          documentId: word.documentId,
          baseVersion: word.version,
          baseDigest: word.digest,
          commands: [{ type: 'setTextBody', blockId, text: 'Edited HTTP Word' }]
        }
      }
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json()).toMatchObject({
      format: 'docx',
      result: { inspect: { blocks: [{ text: 'Edited HTTP Word' }] } }
    });
    const searched = await app.inject({
      method: 'POST',
      url: `${canonical}/tools/inspect`,
      headers: AUTHED,
      payload: { input: { documentId: word.documentId, textSearch: 'Edited', target: { blockId } } }
    });
    expect(searched.statusCode).toBe(200);
    expect(searched.json()).toMatchObject({ result: { textSearch: { matchCount: 1 } } });
  });

  it('exposes the exported Word attachment at the root for the existing editor', async () => {
    const app = await officeApp();
    const created = await app.inject({
      method: 'POST',
      url: `${OFFICE}/tools/create`,
      headers: { ...AUTHED, 'idempotency-key': 'create-export-word-http' },
      payload: { input: { title: 'HTTP Word Export', format: 'docx', theme: 'briefing' } }
    });
    expect(created.statusCode).toBe(200);
    const documentId = (created.json() as { documentId: string }).documentId;
    const exported = await app.inject({
      method: 'POST',
      url: `${OFFICE}/tools/export`,
      headers: { ...AUTHED, 'idempotency-key': 'export-word-http' },
      payload: { input: { documentId, targetVersion: 1 } }
    });
    expect(exported.statusCode).toBe(200);
    const receipt = exported.json() as { attachmentId: string; name: string };
    expect(isEntityId(receipt.attachmentId)).toBe(true);
    expect(receipt.name).toBe('HTTP Word Export.docx');
    const download = await app.inject({
      method: 'GET',
      url: `/api/self/v1/agent-attachments/download?attachmentId=${receipt.attachmentId}`,
      headers: AUTHED
    });
    expect(download.statusCode).toBe(200);
    expect(download.rawPayload.subarray(0, 2).toString()).toBe('PK');
  });

  it('refuses a mutation without an idempotency key', async () => {
    const app = await officeApp();
    const response = await app.inject({
      method: 'POST',
      url: `${OFFICE}/tools/create`,
      headers: AUTHED,
      payload: { input: { title: 'no key' } }
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ code: 'invalid_request', message: 'office: 请求无效' });
  });

  it('publishes render preview bytes and serves them on the agent-attachments download', async () => {
    const app = await officeApp();
    const created = await app.inject({
      method: 'POST',
      url: `${OFFICE}/tools/create`,
      headers: { ...AUTHED, 'idempotency-key': 'create-preview-1' },
      payload: { input: { title: 'Preview deck', format: 'pptx', theme: 'business' } }
    });
    expect(created.statusCode).toBe(200);
    const documentId = (created.json() as { documentId: string }).documentId;

    const rendered = await app.inject({
      method: 'POST',
      url: `${OFFICE}/tools/render`,
      headers: AUTHED,
      payload: { input: { documentId } }
    });
    expect(rendered.statusCode).toBe(200);
    const body = rendered.json() as {
      result?: {
        svg?: string;
        preview?: {
          attachmentId: string;
          mediaType: string;
          sizeBytes: number;
          digest: string;
        };
      };
    };
    const preview = body.result?.preview;
    expect(preview?.mediaType).toBe('image/svg+xml');
    expect(isEntityId(preview?.attachmentId)).toBe(true);
    expect(preview?.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof preview?.sizeBytes).toBe('number');
    expect((preview?.sizeBytes ?? 0) > 0).toBe(true);

    const download = await app.inject({
      method: 'GET',
      url: `/api/self/v1/agent-attachments/download?attachmentId=${preview!.attachmentId}`,
      headers: AUTHED
    });
    expect(download.statusCode).toBe(200);
    expect(download.headers['content-type']).toMatch(/image\/svg\+xml/);
    expect(download.rawPayload.length).toBe(preview!.sizeBytes);
    expect(createHash('sha256').update(download.rawPayload).digest('hex')).toBe(preview!.digest);
    expect(download.payload).toMatch(/<svg/);
    expect(body.result?.svg).toMatch(/<svg/);
  });

  it('answers 401/404/503 honestly on the preview download route', async () => {
    const available = await officeApp();
    const unauth = await available.inject({
      method: 'GET',
      url: '/api/self/v1/agent-attachments/download?attachmentId=document-preview-abc'
    });
    expect(unauth.statusCode).toBe(401);

    const missing = await available.inject({
      method: 'GET',
      url: '/api/self/v1/agent-attachments/download?attachmentId=document-preview-missing',
      headers: AUTHED
    });
    expect(missing.statusCode).toBe(404);

    const unavailable = await officeApp(null);
    const none = await unavailable.inject({
      method: 'GET',
      url: '/api/self/v1/agent-attachments/download?attachmentId=document-preview-abc',
      headers: AUTHED
    });
    expect(none.statusCode).toBe(503);
    expect(none.json()).toMatchObject({ error: { code: 'agent_attachment_unavailable' } });
  });
});

describe('agent attachment text window (G5 pinned reads)', () => {
  it('labels verified UTF-8 Markdown previews without relabeling other encodings', async () => {
    const owner = { tenantId: 'tenant-1', userId: 'user-1' };
    const files = memoryDocumentAttachments();
    const app = await officeApp(files);
    for (const [id, bytes, mime, expectedType] of [
      ['brief', Buffer.from('# 工程周报'), 'text/markdown', 'text/markdown; charset=utf-8'],
      ['legacy', Buffer.from([0xd6, 0xd0]), 'text/markdown', 'text/markdown'],
      ['declared', Buffer.from('body'), 'text/markdown; charset=gbk', 'text/markdown; charset=gbk']
    ] as const) {
      const file = await files.publish(owner, {
        id,
        name: id + '.md',
        mediaType: mime,
        content: bytes
      });
      const response = await app.inject({
        url: '/api/v1/agent-attachments/download?attachmentId=' + file.artifactId,
        headers: AUTHED
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toBe(expectedType);
      expect(response.rawPayload).toEqual(bytes);
    }
  });
  // G5 recovery contract: a refresh resumes the read on the SAME content
  // digest and parse version. The server half is enforcement — a pinned read
  // whose version changed fails honestly (409, typed code) instead of
  // splicing a different version into the same paged stream.
  const ACTOR: DocumentActor = { tenantId: 'tenant-1', userId: 'user-1' };
  const TEXT_URL = '/api/self/v1/agent-attachments/text';
  const sha = (value: string | Buffer): string =>
    `sha256:${createHash('sha256').update(value).digest('hex')}`;

  async function seed(
    files: DocumentAttachments,
    id: string,
    mediaType: string,
    content: Buffer
  ): Promise<void> {
    await files.publish(ACTOR, { id, name: `${id}.bin`, mediaType, content });
  }

  function windowUrl(
    attachmentId: string,
    pins: { contentDigest?: string; parseDigest?: string },
    offset: number,
    limit: number
  ): string {
    const params = new URLSearchParams({
      attachmentId,
      offset: String(offset),
      limit: String(limit)
    });
    if (pins.contentDigest) params.set('contentDigest', pins.contentDigest);
    if (pins.parseDigest) params.set('parseDigest', pins.parseDigest);
    return `${TEXT_URL}?${params.toString()}`;
  }

  it('pages an unpinned read and echoes the digests the caller may pin', async () => {
    const files = memoryDocumentAttachments();
    const app = await officeApp(files);
    const text = '0123456789abcdefghij';
    await seed(files, 'atch-window-1', 'text/plain', Buffer.from(text, 'utf8'));

    const first = await app.inject({
      method: 'GET',
      url: windowUrl('atch-window-1', {}, 0, 10),
      headers: AUTHED
    });
    expect(first.statusCode, first.body).toBe(200);
    const w1 = first.json() as {
      contentDigest: string;
      parseDigest: string;
      offset: number;
      nextOffset: number;
      content: string;
      sourceTruncated: boolean;
    };
    expect(w1).toMatchObject({ offset: 0, nextOffset: 10, content: '0123456789' });
    expect(w1.contentDigest).toBe(sha(text));
    expect(w1.parseDigest).toBe(sha(text));

    const second = await app.inject({
      method: 'GET',
      url: windowUrl('atch-window-1', w1, 10, 10),
      headers: AUTHED
    });
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json()).toMatchObject({ offset: 10, nextOffset: 0, content: 'abcdefghij' });
  });

  it('refuses a pinned read whose content changed; an unpinned read stays open', async () => {
    const files = memoryDocumentAttachments();
    const app = await officeApp(files);
    const original = 'original attachment body';
    await seed(files, 'atch-window-2', 'text/plain', Buffer.from(original, 'utf8'));
    const pinned = await app.inject({
      method: 'GET',
      url: windowUrl('atch-window-2', {}, 0, 20000),
      headers: AUTHED
    });
    expect(pinned.statusCode, pinned.body).toBe(200);
    const pins = pinned.json() as { contentDigest: string; parseDigest: string };

    // Production publications are immutable. Inject a corrupted read explicitly
    // to verify the HTTP pin still refuses unexpected storage changes.
    await expect(
      seed(files, 'atch-window-2', 'text/plain', Buffer.from('replaced body', 'utf8'))
    ).rejects.toThrow(/不同的内容或元数据/);
    const read = files.read.bind(files);
    vi.spyOn(files, 'read').mockImplementation(async (actor, id) => ({
      ...(await read(actor, id)),
      content: Buffer.from('replaced body', 'utf8')
    }));
    const stale = await app.inject({
      method: 'GET',
      url: windowUrl('atch-window-2', pins, 0, 20000),
      headers: AUTHED
    });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json()).toMatchObject({ error: { code: 'attachment_content_changed' } });
    expect(typeof (stale.json() as { error: { requestId?: unknown } }).error.requestId).toBe(
      'string'
    );

    // The honest affordance: drop the pin, read the current version.
    const fresh = await app.inject({
      method: 'GET',
      url: windowUrl('atch-window-2', {}, 0, 20000),
      headers: AUTHED
    });
    expect(fresh.statusCode, fresh.body).toBe(200);
    expect((fresh.json() as { contentDigest: string }).contentDigest).toBe(sha('replaced body'));
  });

  it('refuses a pinned read whose parse version changed while bytes stayed identical', async () => {
    let parsedText = '第一版解析';
    const files = memoryDocumentAttachments();
    const app = await officeApp(files, undefined, async () => ({
      text: parsedText,
      truncated: false,
      parserVersion: 'office-inspect-v2' as const,
      contentDigest: 'sha256:computed-by-route',
      parseDigest: 'sha256:computed-by-route'
    }));
    const bytes = Buffer.from('%PDF-1.4 stable bytes');
    await seed(files, 'atch-window-3', 'application/pdf', bytes);

    const first = await app.inject({
      method: 'GET',
      url: windowUrl('atch-window-3', {}, 0, 20000),
      headers: AUTHED
    });
    expect(first.statusCode, first.body).toBe(200);
    const pins = first.json() as { contentDigest: string; parseDigest: string };
    expect(pins.contentDigest).toBe(sha(bytes));
    expect(pins.parseDigest).toBe(sha(parsedText));

    // Same bytes, new extraction — only the parse digest moves.
    parsedText = '第二版解析';
    const stale = await app.inject({
      method: 'GET',
      url: windowUrl('atch-window-3', { parseDigest: pins.parseDigest }, 0, 20000),
      headers: AUTHED
    });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json()).toMatchObject({ error: { code: 'attachment_parse_changed' } });

    const fresh = await app.inject({
      method: 'GET',
      url: windowUrl('atch-window-3', {}, 0, 20000),
      headers: AUTHED
    });
    expect(fresh.statusCode, fresh.body).toBe(200);
    expect((fresh.json() as { parseDigest: string }).parseDigest).toBe(sha(parsedText));
  });
});

describe('binary attachment parsing through the Office host', () => {
  it('settles real Office bytes through detail and returns the same digest-bound text', async () => {
    const files = memoryDocumentAttachments();
    const actor = { tenantId: 'tenant-1', userId: 'user-1' };
    const bytes = Buffer.from(new DocxFormatEngine().create('Attachment source', '').document);
    await files.publish(actor, {
      id: 'binary-source',
      name: 'source.docx',
      mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      content: bytes
    });
    const root = new Context();
    const fiber = root.plugin(
      createOfficePlugin({
        store: new InMemoryDocumentStore(),
        attachments: officeAttachmentsFromDocumentHost(files),
        installationAuthorizer: { authorize: async () => true }
      })
    );
    await fiber;
    cleanup.push(() => fiber.dispose());
    const app = await officeApp(files, undefined, (owner, id) =>
      root.office.extractAttachmentText(owner, id)
    );
    const detail = await app.inject({
      url: '/api/self/v1/agent-attachments/detail?attachmentId=binary-source',
      headers: AUTHED
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({
      status: 'ready',
      preview: 'Attachment source',
      parserVersion: 'office-inspect-v2'
    });
    const text = await app.inject({
      url: '/api/self/v1/agent-attachments/text?attachmentId=binary-source&offset=0&limit=1000',
      headers: AUTHED
    });
    expect(text.json()).toMatchObject({
      parseStatus: 'ready',
      content: 'Attachment source',
      parseDigest: detail.json().parseDigest,
      contentDigest: detail.json().contentDigest
    });
    expect(
      (
        await app.inject({
          url: '/api/self/v1/agent-attachments/detail?attachmentId=binary-source'
        })
      ).statusCode
    ).toBe(401);
    await expect(
      root.office.extractAttachmentText({ ...actor, userId: 'other' }, 'binary-source')
    ).rejects.toMatchObject({ code: 'document_not_found' });
  });
});

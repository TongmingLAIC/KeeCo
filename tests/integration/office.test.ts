import { testDocumentContent } from '../helpers/document-content.js';
import { randomBytes } from 'node:crypto';
import { newEntityId, isEntityId } from '@keeco/ids';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqlDocumentStore, type DocumentStore, type DocumentActor } from '@keeco/document';
import { OfficeService } from '../../packages/plugins/src/modules/office/service/src/service.js';
import type {
  AttachmentsPort,
  OfficeInvocationContext
} from '../../packages/plugins/src/modules/office/service/src/service.js';
import type { ReviewScope } from '../../packages/plugins/src/modules/office/service/src/review-scope.js';
import { ComputeHost } from '../../packages/plugins/src/modules/office/service/src/worker-host.js';
import { dropTestSchema, migrateTestSchema } from '../helpers/bounded-test-database.js';

/**
 * P14-5b — Office service over the PostgreSQL Document authority with the
 * REAL first-party kernel (worker compute host). Written by the Office
 * writer; executed only by root in its exclusive PostgreSQL window against
 * `.local/test-database.yaml`. The schema is created and dropped per run so
 * the shared database is never polluted.
 */
const file = resolve('.local/test-database.yaml');
const describePg = existsSync(file) ? describe : describe.skip;

describePg('office 16-tool service over PostgreSQL document authority', () => {
  let admin: Pool;
  let pool: Pool;
  let schema: string;
  let store: DocumentStore;
  let computeHost: ComputeHost;
  let attachments: AttachmentsPort & { files: Map<string, { name: string; content: Uint8Array }> };
  let service: OfficeService;
  let documentId = '';
  let version = 0;
  let digest = '';
  let slideId = '';

  // A unique tenant per run keeps rows isolated even without TRUNCATE.
  const actor: DocumentActor = {
    tenantId: `p145b_${randomBytes(6).toString('hex')}`,
    userId: 'alice'
  };
  const stranger: DocumentActor = { tenantId: actor.tenantId, userId: 'mallory' };

  beforeAll(async () => {
    const config = await loadConfig(file);
    if (!config.database) throw new Error('Explicit database configuration required');
    schema = `p145b_office_${randomBytes(8).toString('hex')}`;
    admin = createPool({ ...config.database, maxConnections: 2 }, () => undefined);
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = createPool({ ...config.database, schema, maxConnections: 8 }, () => undefined);
    await migrateTestSchema(pool, schema);
    store = new SqlDocumentStore(postgresEngine(pool), testDocumentContent(pool));
    computeHost = new ComputeHost();
    const files = new Map<string, { name: string; content: Uint8Array }>();
    const publications = new Map<string, string>();
    attachments = {
      files,
      async read(owner, id) {
        if (owner.userId !== actor.userId) throw new Error('office: attachment not found');
        const found = files.get(id);
        if (!found) throw new Error('office: attachment not found');
        return { name: found.name, content: found.content };
      },
      async publish(_owner, publicationKey, name, content) {
        const id = publications.get(publicationKey) ?? newEntityId();
        publications.set(publicationKey, id);
        files.set(id, { name, content });
        return { id, name };
      }
    };
    service = new OfficeService({
      store,
      attachments,
      compute: (job, signal) => computeHost.run(job, signal),
      installationAuthorizer: { authorize: async () => true }
    });
  });

  afterAll(async () => {
    await service?.close();
    await pool?.end();
    if (schema && admin) await dropTestSchema(admin, schema);
    await admin?.end();
  });

  const human = (base?: Partial<OfficeInvocationContext>): OfficeInvocationContext => ({
    actor,
    installationId: 'p145b-install',
    callId: `call-${randomBytes(4).toString('hex')}`,
    turnId: `turn-${randomBytes(4).toString('hex')}`,
    source: 'human',
    ...base
  });

  const invoke = (operation: string, body: unknown, key: string): Promise<unknown> =>
    service.invoke(actor, operation, JSON.stringify(body), key);

  it('create stores real kernel bytes in the durable authority', async () => {
    const created = (await invoke(
      'create',
      { format: 'pptx', title: 'PG 权威契约', theme: 'business' },
      'pg-create-1'
    )) as { documentId: string; version: number; digest: string };
    expect(isEntityId(created.documentId)).toBe(true);
    expect(created.version).toBe(1);
    expect(created.digest).toMatch(/^[0-9a-f]{64}$/);
    documentId = created.documentId;
    version = created.version;
    digest = created.digest;
    // The durable row is a real PPTX the kernel can reopen.
    const inspect = (await invoke('inspect', { documentId }, '')) as {
      version: number;
      metadata: { slides: Array<{ slideId: string; notes?: string }> };
    };
    expect(inspect.version).toBe(1);
    expect(inspect.metadata.slides.length).toBeGreaterThan(0);
    slideId = inspect.metadata.slides[0]!.slideId;
  });

  it('persists source revisions and exports their exact bytes through PostgreSQL', async () => {
    const created = (await invoke(
      'create',
      { format: 'markdown', title: 'PG source' },
      'pg-source-create'
    )) as {
      documentId: string;
      version: number;
      digest: string;
      sourceName: string;
    };
    expect(created).toMatchObject({ version: 1, sourceName: 'PG source.md' });
    const edited = (await invoke(
      'transact',
      {
        documentId: created.documentId,
        commands: [
          {
            type: 'patchSourceRange',
            startCharacter: 0,
            endCharacter: 1,
            expectedText: '\n',
            replacement: '# PG source\r\n'
          }
        ]
      },
      'pg-source-edit'
    )) as { version: number; digest: string };
    expect(edited.version).toBe(2);
    const stored = await store.readDocument(actor, created.documentId, 2);
    expect(stored.content).toEqual(Buffer.from('# PG source\r\n'));
    expect(stored.digest).toBe(edited.digest);
    const exported = (await invoke(
      'export',
      { documentId: created.documentId },
      'pg-source-export'
    )) as {
      attachmentId: string;
    };
    const attachment = attachments.files.get(exported.attachmentId);
    expect(attachment?.name).toBe('PG source.md');
    expect(Buffer.from(attachment!.content)).toEqual(Buffer.from('# PG source\r\n'));
    await expect(
      service.invoke(stranger, 'inspect', JSON.stringify({ documentId: created.documentId }), '')
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('create replay is idempotent against PG receipts; reuse with new input conflicts', async () => {
    const replay = (await invoke(
      'create',
      { format: 'pptx', title: 'PG 权威契约', theme: 'business' },
      'pg-create-1'
    )) as { documentId: string; version: number };
    expect(replay.documentId).toBe(documentId);
    expect(replay.version).toBe(1);
    await expect(
      invoke('create', { format: 'pptx', title: '别的输入' }, 'pg-create-1')
    ).rejects.toMatchObject({
      code: 'idempotency_conflict'
    });
  });

  it('render returns real vector output from the stored package', async () => {
    const render = (await invoke('render', { documentId, slideId }, '')) as {
      metadata: { svg: string; slideId: string; f3: string };
    };
    expect(render.metadata.svg).toMatch(/<svg/);
    expect(render.metadata.slideId).toBe(slideId);
  });

  it('propose keeps the current version; confirm commits real note bytes', async () => {
    const proposed = (await invoke(
      'propose',
      {
        documentId,
        baseVersion: version,
        baseDigest: digest,
        commands: [{ type: 'setNotes', slideId, text: 'PG 确认后的备注' }]
      },
      'pg-propose-1'
    )) as { proposalId: string; proposalDigest: string; status: string; candidate: unknown };
    expect(proposed.status).toBe('pending');
    expect(proposed.candidate).toBeTruthy();
    const unchanged = (await invoke('inspect', { documentId }, '')) as { version: number };
    expect(unchanged.version).toBe(version);
    const confirmed = (await invoke(
      'confirm',
      {
        documentId,
        proposalId: proposed.proposalId,
        proposalDigest: proposed.proposalDigest
      },
      'pg-confirm-1'
    )) as { version: number; status: string; digest: string };
    expect(confirmed.status).toBe('committed');
    expect(confirmed.version).toBe(version + 1);
    version = confirmed.version;
    digest = confirmed.digest;
    const after = (await invoke('inspect', { documentId }, '')) as {
      metadata: { slides: Array<{ notes?: string }> };
    };
    expect(after.metadata.slides[0]!.notes ?? '').toContain('PG 确认后的备注');
  });

  it('transact commits a command batch and undo restores content as a new version', async () => {
    const saved = (await invoke(
      'transact',
      {
        documentId,
        baseVersion: version,
        baseDigest: digest,
        commands: [{ type: 'insertSlide', clientRef: 'pg-page', title: '事务页' }]
      },
      'pg-tx-1'
    )) as { version: number; digest: string };
    expect(saved.version).toBe(version + 1);
    const undone = (await invoke(
      'undo',
      { documentId, targetVersion: version, baseVersion: saved.version, baseDigest: saved.digest },
      'pg-undo-1'
    )) as {
      version: number;
      restoredVersion: number;
      digest: string;
    };
    expect(undone.restoredVersion).toBe(version);
    expect(undone.version).toBe(saved.version + 1);
    expect(undone.digest).toBe(digest);
    version = undone.version;
  });

  it('theme transact CAS: a stale base conflicts and never writes', async () => {
    await expect(
      invoke(
        'transact',
        {
          documentId,
          baseVersion: 999,
          baseDigest: 'f'.repeat(64),
          commands: [{ type: 'applyTheme', theme: 'business' }]
        },
        'pg-cas-1'
      )
    ).rejects.toMatchObject({ code: 'version_conflict' });
    const unchanged = (await invoke('inspect', { documentId }, '')) as { version: number };
    expect(unchanged.version).toBe(version);
  });

  it('two independent writers cannot commit over the same base; receipt replay adds no revision', async () => {
    const created = (await invoke(
      'create',
      { format: 'text', title: 'Concurrent writers' },
      'pg-concurrent-create'
    )) as { documentId: string; version: number; digest: string };
    const peer = new OfficeService({
      store: new SqlDocumentStore(postgresEngine(pool), testDocumentContent(pool)),
      attachments,
      compute: (job, signal) => computeHost.run(job, signal),
      installationAuthorizer: { authorize: async () => true }
    });
    const bodies = ['Writer A\n', 'Writer B\n'].map((replacement) =>
      JSON.stringify({
        documentId: created.documentId,
        baseVersion: created.version,
        baseDigest: created.digest,
        commands: [
          {
            type: 'patchSourceRange',
            startCharacter: 0,
            endCharacter: 1,
            expectedText: '\n',
            replacement
          }
        ]
      })
    );
    try {
      const results = await Promise.allSettled(
        [service, peer].map((writer, index) =>
          writer.invoke(actor, 'transact', bodies[index]!, `pg-concurrent-${index}`)
        )
      );
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const loser = results.find((result) => result.status === 'rejected');
      expect(loser).toMatchObject({ status: 'rejected', reason: { code: 'version_conflict' } });
      const winner = results.findIndex((result) => result.status === 'fulfilled');
      const replay = await peer.invoke(
        actor,
        'transact',
        bodies[winner]!,
        `pg-concurrent-${winner}`
      );
      expect(replay).toEqual((results[winner] as PromiseFulfilledResult<unknown>).value);
      const current = await store.readDocument(actor, created.documentId, 0);
      expect(current.version).toBe(2);
      expect(Buffer.from(current.content).toString()).toBe(
        winner === 0 ? 'Writer A\n' : 'Writer B\n'
      );
      const original = await store.readDocument(actor, created.documentId, 1);
      expect(Buffer.from(original.content).toString()).toBe('\n');
    } finally {
      await peer.close();
    }
  });

  it('export publishes the exact current version with a stable artifact id', async () => {
    const view = (await invoke('inspect', { documentId }, '')) as {
      version: number;
      digest: string;
    };
    const exported = (await invoke(
      'export',
      { documentId, targetVersion: view.version },
      'pg-export-1'
    )) as { attachmentId: string; contentDigest: string; sizeBytes: number };
    expect(isEntityId(exported.attachmentId)).toBe(true);
    expect(exported.contentDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(exported.sizeBytes).toBeGreaterThan(0);
    const bytes = attachments.files.get(exported.attachmentId);
    expect(bytes?.content.length).toBe(exported.sizeBytes);
    await expect(
      invoke('export', { documentId, targetVersion: 999 }, 'pg-export-2')
    ).rejects.toMatchObject({ code: 'version_conflict' });
  });

  it('sealed review scopes: scoped transact outside the slide is denied on PG too', async () => {
    const inspect = (await invoke('inspect', { documentId }, '')) as {
      version: number;
      digest: string;
      metadata: { slides: Array<{ slideId: string }> };
    };
    const scopedSlide = inspect.metadata.slides[0]!.slideId;
    const outsideSlide = inspect.metadata.slides[1]?.slideId ?? scopedSlide;
    const scope: ReviewScope = {
      documentId,
      version: inspect.version,
      digest: inspect.digest,
      format: 'pptx',
      slideId: scopedSlide
    };
    const call = (operation: string, body: unknown, key: string): Promise<unknown> =>
      service.invokeWithReviews(
        human({ installationId: 'p145b-install' }),
        [scope],
        operation,
        JSON.stringify(body),
        key
      );
    if (outsideSlide !== scopedSlide)
      await expect(
        call(
          'transact',
          { documentId, commands: [{ type: 'setNotes', slideId: outsideSlide, text: 'x' }] },
          'pg-scope-out'
        )
      ).rejects.toMatchObject({ code: 'review_scope_denied' });
    const saved = (await call(
      'transact',
      {
        documentId,
        baseVersion: inspect.version,
        baseDigest: inspect.digest,
        commands: [{ type: 'setNotes', slideId: scopedSlide, text: 'PG 范围内' }]
      },
      'pg-scope-in'
    )) as { version: number };
    expect(saved.version).toBe(inspect.version + 1);
    version = saved.version;
  });

  it('generation state survives a service restart over the same PG authority', async () => {
    const started = (await invoke(
      'startgeneration',
      {
        documentId,
        outline: {
          title: 'PG 生成',
          designMode: 'newTheme',
          theme: 'business',
          pages: [
            { title: '第一页', purpose: '封面', layout: 'cover' },
            { title: '第二页', purpose: '要点', layout: 'bullets' }
          ]
        }
      },
      'pg-gen-1'
    )) as { metadata: { generation: { id: string } } };
    const generationId = started.metadata.generation.id;
    // A brand-new service instance (fresh compute host) continues from PG.
    const revivedHost = new ComputeHost();
    const revived = new OfficeService({
      store,
      attachments,
      compute: (job, signal) => revivedHost.run(job, signal),
      installationAuthorizer: { authorize: async () => true }
    });
    try {
      const page1 = (await revived.invoke(
        actor,
        'generatepage',
        JSON.stringify({
          documentId,
          generationId,
          pageIndex: 1,
          plan: { slides: [{ bullets: ['PG 第一页'] }] }
        }),
        'pg-gen-p1'
      )) as { metadata: { generation: { completedPages: number; status: string } } };
      expect(page1.metadata.generation.completedPages).toBe(1);
      expect(page1.metadata.generation.status).toBe('generating');
    } finally {
      await revived.close();
    }
  });

  it('cross-subject access is not_found and never leaks the document', async () => {
    await expect(
      service.invoke(stranger, 'inspect', JSON.stringify({ documentId }), '')
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});

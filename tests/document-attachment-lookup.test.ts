// Real isolated SQLite, owner-scoped attachment bytes and Office parsing; no model calls.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, FsBlobStore, openSqliteArtifactMetaStore } from '@keeco/artifacts';
import { DocumentHostAttachments } from '@keeco/execution-plane';
import { InMemoryDocumentStore } from '@keeco/document';
import { ComputeHost } from '@keeco/office';
import { createOfficePlugin } from '@keeco/plugins/documents';
import { officeAttachmentsFromDocumentHost } from '@keeco/plugins/documents';
import { DocxFormatEngine } from '../packages/plugins/src/modules/office/service/src/docx-format.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-document-lookup-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  cleanups.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  const actor = { tenantId: owner.tenantId, userId: owner.userId };
  const meta = await openSqliteArtifactMetaStore(db);
  const artifacts = new ArtifactService(meta, new FsBlobStore(join(root, 'attachments')));
  const attachments = new DocumentHostAttachments(artifacts, meta);
  const source = await attachments.publish(actor, {
    id: 'source-publication',
    name: 'source.docx',
    mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    content: Buffer.from(new DocxFormatEngine().create('Real source text', '').document)
  });
  await db.query('CREATE TABLE lookup_policy (enabled INTEGER)');
  await db.query('INSERT INTO lookup_policy VALUES (1)');
  const guard = <T>(action: () => Promise<T>) =>
    db.withCommitGuard(
      [{ sql: 'SELECT 1 FROM lookup_policy WHERE enabled=1', expectRows: 1 }],
      action
    );
  const port = {
    read: (who: typeof actor, id: string) => guard(() => attachments.read(who, id)),
    find: (who: typeof actor, id: string) => guard(() => attachments.find(who, id)),
    publish: attachments.publish.bind(attachments)
  };
  const context = new Context();
  const fiber = context.plugin(
    createOfficePlugin({
      store: new InMemoryDocumentStore(),
      attachments: officeAttachmentsFromDocumentHost(port),
      installationAuthorizer: { authorize: async () => true }
    })
  );
  cleanups.push(() => fiber.dispose());
  await fiber;
  return { db, actor, attachments, artifacts, source, port, context };
}

it('returns absence under the same retained read guard and keeps canonical and legacy owner identity', async () => {
  const w = await fixture();
  expect(await w.db.withReadConsumerGuard(() => w.port.find(w.actor, 'missing-cache'))).toBeNull();
  const original = await w.port.find(w.actor, w.source.artifactId!);
  expect(original?.artifactId).toBe(w.source.artifactId);
  expect(await w.port.find(w.actor, 'source-publication')).toEqual({
    ...original,
    id: 'source-publication'
  });
  expect(await w.port.find({ ...w.actor, userId: newEntityId() }, w.source.artifactId!)).toBeNull();
  await w.artifacts.remove(w.actor.tenantId, w.source.artifactId!);
  expect(await w.port.find(w.actor, w.source.artifactId!)).toBeNull();
  await expect(w.port.read(w.actor, w.source.artifactId!)).rejects.toMatchObject({
    code: 'document_not_found'
  });
});

it('parses real DOCX after a normal optional-cache miss without poisoning the read consumer', async () => {
  const w = await fixture();
  const found = vi.spyOn(w.port, 'find');
  const result = await w.db.withReadConsumerGuard(() =>
    w.context.office.extractAttachmentText(w.actor, w.source.artifactId!)
  );
  expect(result.text).toContain('Real source text');
  expect(found).toHaveBeenCalledTimes(1);
  expect(found.mock.calls[0]![1]).toMatch(/^parsed_/);
});

it('does not turn an optional-lookup authorization failure into parsing and permits restoration', async () => {
  const w = await fixture();
  const dispatches = vi.spyOn(ComputeHost.prototype, 'run');
  const find = w.port.find;
  vi.spyOn(w.port, 'find').mockImplementation(async (...args) => {
    await w.db.query('UPDATE lookup_policy SET enabled=0');
    return find(...args);
  });
  await expect(
    w.db.withReadConsumerGuard(() =>
      w.context.office.extractAttachmentText(w.actor, w.source.artifactId!)
    )
  ).rejects.toThrow();
  expect(dispatches).not.toHaveBeenCalled();
  vi.mocked(w.port.find).mockRestore();
  await w.db.query('UPDATE lookup_policy SET enabled=1');
  expect(
    (
      await w.db.withReadConsumerGuard(() =>
        w.context.office.extractAttachmentText(w.actor, w.source.artifactId!)
      )
    ).text
  ).toContain('Real source text');
});

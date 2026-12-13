import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { SqliteDocumentStore } from '@keeco/document';
import { ArtifactService, FsBlobStore, openSqliteArtifactMetaStore } from '@keeco/artifacts';
import { DocumentHostAttachments } from '@keeco/execution-plane';
import type { DataInvocation, VersionRef } from '@keeco/plugins/data';
import { SqliteFileCatalog } from '../packages/files/src/sqlite.js';
import { localDataResources } from '@keeco/plugins/data/host/resources';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function world(
  overrides: Partial<
    Pick<
      Parameters<typeof localDataResources>[0],
      'projectFiles' | 'documentAccess' | 'authorizeProject'
    >
  > = {}
) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-data-resource-scope-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  const actor = { tenantId: owner.tenantId, userId: owner.userId };
  const documents = new SqliteDocumentStore(db);
  await documents.initialize();
  const meta = await openSqliteArtifactMetaStore(db);
  const artifacts = new ArtifactService(meta, new FsBlobStore(join(root, 'blobs')));
  const attachments = new DocumentHostAttachments(artifacts, meta);
  const catalog = await SqliteFileCatalog.open(db, documents);
  const created = await catalog.command(actor, {
    commandId: 'source',
    expectedVersion: await catalog.version(actor),
    operation: { action: 'create-file', name: 'source.md', parentId: null }
  });
  const doc = await documents.readDocument(actor, created.id!, 0);
  const file = await artifacts.put({
    tenantId: actor.tenantId,
    createdBy: actor.userId,
    name: 'source.txt',
    mediaType: 'text/plain',
    content: (async function* () {
      yield Buffer.from('owned source');
    })()
  });
  if (!file.record.digest) throw new Error('available artifact digest missing');
  const sources: VersionRef[] = [
    {
      resource: { kind: 'keeco', owner: 'document', entityId: created.id! },
      revision: String(doc.version),
      digest: `sha256:${doc.digest.replace(/^sha256:/, '')}`,
      readMode: 'conditional'
    },
    {
      resource: { kind: 'keeco', owner: 'artifact', entityId: file.record.id },
      revision: file.record.digest,
      digest: file.record.digest,
      readMode: 'immutable'
    }
  ];
  const controller = new AbortController();
  const inv: DataInvocation = {
    subjectId: owner.ownerId,
    sessionId: newEntityId(),
    operationId: newEntityId(),
    installationId: newEntityId(),
    releaseDigest: `sha256:${'a'.repeat(64)}`,
    signal: new AbortController().signal
  };
  const adapters = localDataResources({
    documents,
    attachments,
    artifacts,
    actor,
    sessionId: inv.sessionId!,
    subjectId: owner.ownerId,
    invocation: inv,
    signal: controller.signal,
    validate: async () => {},
    documentAccess: async (_actor, _operation, validate, action) => {
      await validate();
      return action();
    },
    extractAttachmentText: async () => {
      throw new Error('unexpected extraction');
    },
    authorizeProject: async () => {
      throw new Error('unexpected project');
    },
    ...overrides
  });
  return { ...adapters, inv, sources, documents, attachments, controller, owner };
}

it.each(['subjectId', 'sessionId', 'operationId', 'installationId', 'releaseDigest'] as const)(
  'rejects a foreign %s before document or attachment consumption',
  async (field) => {
    const w = await world();
    expect(w.owner.ownerId).not.toBe(w.owner.userId);
    for (const source of w.sources) await w.resources.read(w.inv, source);
    const readDocument = vi.spyOn(w.documents, 'readDocument');
    const readAttachment = vi.spyOn(w.attachments, 'read');
    const foreign = {
      ...w.inv,
      [field]: field === 'releaseDigest' ? `sha256:${'b'.repeat(64)}` : newEntityId()
    };
    for (const source of w.sources) {
      await expect(w.resources.read(foreign, source)).rejects.toThrow(
        'data_resource_scope_changed'
      );
      await expect(w.resources.authorizeRead!(foreign, source)).rejects.toThrow(
        'data_resource_scope_changed'
      );
      await expect(w.resources.validateRead!(foreign, source)).rejects.toThrow(
        'data_resource_scope_changed'
      );
      await expect(w.resources.visible!(foreign, source)).rejects.toThrow(
        'data_resource_scope_changed'
      );
    }
    expect(readDocument).not.toHaveBeenCalled();
    expect(readAttachment).not.toHaveBeenCalled();
  }
);

it('honors the original bound cancellation even when the supplied invocation signal is still active', async () => {
  const w = await world();
  w.controller.abort(new Error('original data operation stopped'));
  for (const source of w.sources) {
    await expect(w.resources.read(w.inv, source)).rejects.toThrow(
      'original data operation stopped'
    );
    await expect(w.resources.visible!(w.inv, source)).rejects.toThrow(
      'original data operation stopped'
    );
  }
});

it('requires the original document admission before cached project extraction can read bytes', async () => {
  const readBytes = vi.fn(async () => {
    throw new Error('unexpected bytes');
  });
  let documentAdmissions = 0;
  const documentAccess: Parameters<typeof localDataResources>[0]['documentAccess'] = async () => {
    documentAdmissions++;
    throw new Error('document_read_denied');
  };
  let cacheScopes = 0;
  const w = await world({
    authorizeProject: async () => {},
    documentAccess,
    projectFiles: {
      target: async () => ({ projectId: newEntityId() }),
      files: {
        readBytes,
        sourcePath: async () => 'owned.pptx',
        list: async () => {
          throw new Error('unexpected listing');
        }
      },
      extract: async () => {
        throw new Error('unexpected parsing');
      },
      withCachedExtraction: async (task) => {
        cacheScopes++;
        return task(() => undefined);
      }
    }
  });
  const source: VersionRef = {
    resource: { kind: 'keeco', owner: 'project-file', entityId: newEntityId() },
    revision: '1',
    digest: 'sha256:' + 'a'.repeat(64),
    extraction: { digest: 'sha256:' + 'b'.repeat(64), parserVersion: 'office-inspect-v2' },
    readMode: 'conditional'
  };
  await expect(w.resources.validateRead!(w.inv, source)).rejects.toThrow('document_read_denied');
  await expect(w.resources.authorizeRead!(w.inv, source)).rejects.toThrow('document_read_denied');
  expect(documentAdmissions).toBe(2);
  expect(cacheScopes).toBe(0);
  expect(readBytes).not.toHaveBeenCalled();
});

it('rejects an invocation whose session changes during the original document read', async () => {
  const w = await world();
  const mutable = { ...w.inv };
  const original = w.documents.readDocument.bind(w.documents);
  vi.spyOn(w.documents, 'readDocument').mockImplementation(async (...args) => {
    const result = await original(...args);
    mutable.sessionId = newEntityId();
    return result;
  });
  await expect(w.resources.read(mutable, w.sources[0]!)).rejects.toThrow(
    'data_resource_scope_changed'
  );
});

it.each(['bound', 'replaced-invocation'] as const)(
  'retains %s cancellation through an awaited owner read',
  async (mode) => {
    const w = await world();
    const controller = new AbortController();
    const mutable = { ...w.inv, signal: controller.signal };
    const original = w.attachments.read.bind(w.attachments);
    vi.spyOn(w.attachments, 'read').mockImplementation(async (...args) => {
      const result = await original(...args);
      (mode === 'bound' ? w.controller : controller).abort(new Error('original read stopped'));
      mutable.signal = new AbortController().signal;
      return result;
    });
    await expect(w.resources.read(mutable, w.sources[1]!)).rejects.toThrow('original read stopped');
  }
);

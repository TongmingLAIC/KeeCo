import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteDocumentStore } from '@keeco/document';
import { ArtifactService, FsBlobStore, openSqliteArtifactMetaStore } from '@keeco/artifacts';
import { newEntityId } from '@keeco/ids';
import type { ApplicationInvocation } from '@keeco/contracts';
import { PersonalFilesService, SqliteFileCatalog } from '@keeco/files';
import {
  WhiteboardService,
  type BoardActor
} from '../packages/plugins/src/modules/whiteboard/service.js';
import { openSqliteWhiteboardStore } from '../packages/plugins/src/modules/whiteboard/store.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
function gate() {
  let release!: () => void;
  let enter!: () => void;
  const ready = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    ready,
    release,
    wait: async () => {
      enter();
      await waiting;
    }
  };
}
async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-files-board-lifetime-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
  cleanup.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  const actor = { tenantId: owner.tenantId, userId: owner.userId };
  const invocation: ApplicationInvocation = {
    kind: 'human',
    principal: {
      kind: 'local-owner',
      ownerId: owner.ownerId,
      deviceId: owner.deviceId,
      scope: actor,
      proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: new Date().toISOString() }
    }
  };
  return { root, db, owner, actor, invocation };
}

it('lists the owner’s attachment named preview.svg and preserves direct access to generated previews', async () => {
  const { root, db, actor } = await world();
  const documents = new SqliteDocumentStore(db);
  await documents.initialize();
  const meta = await openSqliteArtifactMetaStore(db);
  const artifacts = new ArtifactService(meta, new FsBlobStore(join(root, 'attachments')));
  const catalog = await SqliteFileCatalog.open(db, documents);
  const ids = [];
  for (const publication of [
    newEntityId(),
    'document-preview-' + 'a'.repeat(40),
    'theme-preview-' + 'b'.repeat(40)
  ]) {
    const { record } = await artifacts.put({
      tenantId: actor.tenantId,
      createdBy: actor.userId,
      name: 'preview.svg',
      mediaType: 'image/svg+xml',
      idempotencyKey: `document-host:${actor.userId}:${publication}`,
      content: (async function* () {
        yield Buffer.from('<svg/>');
      })()
    });
    ids.push(record.id);
  }
  for (const view of [undefined, 'library'] as const) {
    const page = await catalog.list(actor, {
      ...(view ? { view } : {}),
      query: 'preview.svg',
      type: 'attachment',
      offset: 0
    });
    expect(page.data.map((file) => file.id)).toEqual([ids[0]]);
  }
  expect((await catalog.get(actor, { kind: 'attachment', id: ids[1]! })).name).toBe('preview.svg');
});

it.each(['read finalizer', 'write admission', 'probe'] as const)(
  'refuses files %s completing after its host closes',
  async (phase) => {
    const w = await world();
    const documents = new SqliteDocumentStore(w.db);
    await documents.initialize();
    await openSqliteArtifactMetaStore(w.db);
    const catalog = await SqliteFileCatalog.open(w.db, documents);
    await catalog.createFolder(w.actor, { name: 'Private retained folder' });
    const before = await catalog.list(w.actor, { query: '', type: 'all', offset: 0 });
    const pending = gate();
    const service = new PersonalFilesService(
      catalog,
      async (_inv, _owner, _cap, _args, action) => {
        if (phase === 'write admission') await pending.wait();
        const result = await action();
        if (phase === 'read finalizer') await pending.wait();
        return result;
      },
      async () => {
        if (phase === 'probe') await pending.wait();
      },
      async () => true
    );
    const access = service.forInvocation(w.invocation);
    const operation =
      phase === 'probe'
        ? service.probe()
        : phase === 'read finalizer'
          ? access.list(w.actor, { query: '', type: 'all', offset: 0 })
          : access.createFolder(w.actor, { name: 'Must not exist' });
    const outcome = operation.then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    );
    try {
      await pending.ready;
      service.dispose();
      pending.release();
      expect(await outcome).toMatchObject({ error: { status: 503 } });
      expect(await catalog.list(w.actor, { query: '', type: 'all', offset: 0 })).toEqual(before);
      const reopened = new PersonalFilesService(
        catalog,
        async (_inv, _owner, _cap, _args, action) => action(),
        async () => {},
        async () => true
      );
      try {
        expect(
          await reopened
            .forInvocation(w.invocation)
            .list(w.actor, { query: '', type: 'all', offset: 0 })
        ).toEqual({ ...before, access: { manage: true, commands: true } });
        await expect(reopened.probe()).resolves.toMatchObject({ version: '0.1.0' });
      } finally {
        reopened.dispose();
      }
    } finally {
      pending.release();
      await outcome;
      service.dispose();
    }
  }
);

it.each([
  ['application', 'dispose'],
  ['application', 'abort'],
  ['session', 'dispose'],
  ['session', 'abort']
] as const)(
  'refuses a whiteboard read after %s finalization is interrupted by %s',
  async (boundary, stop) => {
    const w = await world();
    const store = await openSqliteWhiteboardStore(w.db);
    const pending = gate();
    const controller = new AbortController();
    const actor: BoardActor = {
      ownerId: w.owner.ownerId,
      source: 'human',
      sessionId: newEntityId(),
      signal: controller.signal
    };
    let defer = false;
    const finalize = async <T>(action: () => Promise<T>) => {
      const result = await action();
      if (defer) await pending.wait();
      return result;
    };
    const service = new WhiteboardService(store, {
      application: async (_actor, _permission, action) =>
        boundary === 'application' ? finalize(action) : action(),
      session: async (_actor, _write, action) =>
        boundary === 'session' ? finalize(action) : action()
    });
    const original = await service.create(actor, 'Private retained board');
    defer = true;
    const outcome = service.read(actor, original.id).then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    );
    let closing: Promise<void> | undefined;
    try {
      await pending.ready;
      if (stop === 'dispose') closing = service.dispose();
      else controller.abort(new Error('read_cancelled'));
      pending.release();
      expect(await outcome).toMatchObject({
        error: stop === 'dispose' ? { statusCode: 503 } : { message: 'read_cancelled' }
      });
      await closing;
      const reopened = new WhiteboardService(store);
      try {
        expect(
          await reopened.read({ ownerId: w.owner.ownerId, source: 'human' }, original.id)
        ).toEqual(original);
      } finally {
        await reopened.dispose();
      }
    } finally {
      pending.release();
      await outcome;
      await closing;
      await service.dispose();
    }
  }
);

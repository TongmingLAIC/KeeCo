import {
  hostPluginAuthority,
  hostPluginBinding,
  stopHostPluginDuring,
  setHostPluginEnabled
} from './helpers/host-plugin.js';
import { expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { ArtifactService, FsBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { resolvePersonalDataRoot, sqliteEngine } from '@keeco/storage';
import {
  CapabilityPermissions,
  SqliteCapabilityPermissionStorage,
  DocumentHostAttachments
} from '@keeco/execution-plane';
import { SqliteRunStore, PgMirroringSessionLedgerQueries } from '@keeco/agent-runtime';
import { SqliteApplicationPermissionDeclarations } from '../packages/execution-plane/src/application-permission-declarations.js';
import { localWhiteboardAuthority } from '../packages/plugins/src/modules/whiteboard/host/authority.js';
import {
  localMaterialPublication,
  localMaterialAccess
} from '../apps/api/src/local-material-access.js';
import { localWhiteboardMaterial } from '../packages/plugins/src/modules/whiteboard/host/material.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('fences late whiteboard artifact publication, retained multi-source reads and original scope expiry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'whiteboard-material-fence-')),
    key = randomBytes(32);
  const host = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'whiteboard_material_fence'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    }),
    {
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'isolated',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  try {
    const owner = (await host.owners.current())!,
      db = host.runtime.context.sqliteDatabase;
    const runs = await SqliteRunStore.open(db, {
      sessions: new PgMirroringSessionLedgerQueries(db)
    });
    const ready = await hostPluginBinding(host, 'whiteboard');
    const permissions = new CapabilityPermissions(
      await SqliteCapabilityPermissionStorage.open(db, runs),
      () =>
        ['read', 'create', 'edit', 'notes', 'share', 'export'].map((operation) => ({
          id: `whiteboard.${operation}`,
          capability: `whiteboard.${operation}`,
          title: operation,
          description: operation,
          domain: 'whiteboard',
          sideEffect: 'none' as const,
          schema: { type: 'object', properties: {} },
          registered: true
        }))
    );
    permissions.attachApplications(
      await SqliteApplicationPermissionDeclarations.open(db, runs, async () => null, {
        ownerId: owner.ownerId,
        itemId: ready.installationId,
        domain: 'whiteboard'
      })
    );
    const meta = new SqlArtifactMetaStore(sqliteEngine(db)),
      blobs = new FsBlobStore(resolvePersonalDataRoot(join(root, 'data')).objectsDir),
      artifacts = new ArtifactService(meta, blobs),
      attachmentOwner = new DocumentHostAttachments(artifacts, meta);
    const authority = localWhiteboardAuthority({
      plugin: () => hostPluginAuthority(host, 'whiteboard'),
      owner: () => host.owners.current(),
      policy: (_id, permission, work) =>
        permissions.withApplicationPolicy(owner.userId, permission, work),
      fence: async () => {
        await db.query('SELECT 1');
      }
    });
    const currentOwner = () => host.owners.current();
    const { guard, publish } = localWhiteboardMaterial({
      ...localMaterialPublication('whiteboard', db, artifacts, meta, currentOwner),
      service: () => host.runtime.context.whiteboard,
      application: authority
    });
    const access = (guards: Map<string, typeof guard>) =>
      localMaterialAccess({ db, meta, owner: currentOwner, guards });
    const material = { publish, ...access(new Map([['whiteboard', guard]])) };
    let service = host.runtime.context.whiteboard;
    const human = { ownerId: owner.ownerId, source: 'human' as const };
    let board = await service.create(human, 'Snapshot');
    board = await service.command(human, board.id, {
      action: 'apply',
      batch: {
        key: 'source',
        creates: [
          { ref: 'a', body: { kind: 'rect', x: 0, y: 0, width: 100, height: 80, text: 'Selected' } }
        ]
      }
    });
    let selection = { version: board.version, ids: board.objects.map((object) => object.id) };
    const originalCommit = blobs.commit.bind(blobs);
    let entered!: () => void, release!: () => void;
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    blobs.commit = async (...args) => {
      const result = await originalCommit(...args);
      entered();
      await gate;
      return result;
    };
    const pending = material.publish(owner, board.id, selection).then(
      (value) => ({ value }),
      (error) => ({ error })
    );
    await reached;
    await stopHostPluginDuring(host, ready.installationId, release);
    expect(await pending).toHaveProperty('error');
    expect(
      (
        await db.query(
          "SELECT id FROM artifacts WHERE idempotency_key LIKE 'whiteboard-image-v%' AND status='available'"
        )
      ).rows
    ).toEqual([]);
    blobs.commit = originalCommit;
    await setHostPluginEnabled(host, ready.installationId, true);
    await expect(service.read(human, board.id)).rejects.toThrow('白板插件暂不可用');
    service = host.runtime.context.whiteboard;
    await expect(material.publish(owner, board.id, selection)).rejects.toThrow('恢复');
    // Original recovery retires guarded interrupted bytes; then exact-key retry is legal.
    const recovery = new ArtifactService(meta, blobs, () => new Date(Date.now() + 16 * 60_000));
    expect((await recovery.reconcile()).failed).toBeGreaterThan(0);
    const recovered = await material.publish(owner, board.id, selection);
    expect((await material.publish(owner, board.id, selection)).attachmentId).toBe(
      recovered.attachmentId
    );
    board = await service.command(human, board.id, {
      action: 'apply',
      batch: {
        key: 'next-pixels',
        creates: [
          { ref: 'b', body: { kind: 'rect', x: 120, y: 0, width: 80, height: 80, fill: '#00ff00' } }
        ]
      }
    });
    selection = { version: board.version, ids: board.objects.map((object) => object.id) };
    // A concurrent authorized board change must invalidate the selected render/publication.
    let changedReached!: () => void, changedRelease!: () => void;
    const changeReached = new Promise<void>((resolve) => {
      changedReached = resolve;
    });
    const changeGate = new Promise<void>((resolve) => {
      changedRelease = resolve;
    });
    blobs.commit = async (...args) => {
      const value = await originalCommit(...args);
      changedReached();
      await changeGate;
      return value;
    };
    const changing = material.publish(owner, board.id, selection).then(
      (value) => ({ value }),
      (error) => ({ error })
    );
    await Promise.race([
      changeReached,
      changing.then((result) => {
        if ('error' in result) throw result.error;
        throw new Error('Publication completed before the tested byte boundary');
      })
    ]);
    board = await service.command(human, board.id, {
      action: 'rename',
      version: board.version,
      title: 'Changed during publication'
    });
    changedRelease();
    expect(await changing).toHaveProperty('error');
    blobs.commit = originalCommit;
    selection = { ...selection, version: board.version };
    const published = await material.publish(owner, board.id, selection);
    expect((await material.publish(owner, board.id, selection)).attachmentId).toBe(
      published.attachmentId
    );
    const removed = access(new Map());
    await expect(
      removed.read(owner, published.attachmentId, async () => 'never disclosed')
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(removed.assertTransferable(owner, published.attachmentId)).rejects.toMatchObject({
      statusCode: 403
    });
    expect(await material.read(owner, published.attachmentId, async () => 'visible')).toBe(
      'visible'
    );
    await expect(material.assertTransferable(owner, published.attachmentId)).rejects.toThrow(
      '跨设备'
    );
    const publicationKey = (await meta.readPublicationKey(owner.tenantId, published.attachmentId))!;
    for (const invalidKey of [
      publicationKey + ':foreign',
      publicationKey.replace(owner.ownerId, newEntityId()),
      publicationKey
        .split(':')
        .map((part, index) => (index === 7 ? newEntityId() : part))
        .join(':')
    ]) {
      await db.query('UPDATE artifacts SET idempotency_key=? WHERE id=?', [
        invalidKey,
        published.attachmentId
      ]);
      await expect(
        material.read(owner, published.attachmentId, async () => 'never disclosed')
      ).rejects.toThrow();
    }
    await db.query('UPDATE artifacts SET idempotency_key=? WHERE id=?', [
      publicationKey,
      published.attachmentId
    ]);

    const ordinary = await attachmentOwner.publish(owner, {
      id: newEntityId(),
      name: 'ordinary.png',
      mediaType: 'image/png',
      content: Buffer.from('ordinary user bytes')
    });
    await expect(material.assertTransferable(owner, ordinary.artifactId!)).resolves.toBeUndefined();
    // Capture both sources in one model-material consumer interval. The first source cannot
    // lose its read predicate while the ordinary attachment's original consumer awaits.
    let reachedRead!: () => void, releaseRead!: () => void;
    const readReached = new Promise<void>((resolve) => {
      reachedRead = resolve;
    });
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const reading = material
      .readMany(owner, [published.attachmentId, ordinary.artifactId!], async () => {
        reachedRead();
        await readGate;
        return 'never disclosed';
      })
      .then(
        (value) => ({ value }),
        (error) => ({ error })
      );
    await readReached;
    await stopHostPluginDuring(host, ready.installationId, releaseRead);
    expect(await reading).toHaveProperty('error');
    expect(await material.read(owner, ordinary.artifactId!, async () => 'ordinary')).toBe(
      'ordinary'
    );
    await setHostPluginEnabled(host, ready.installationId, true);
    await expect(service.read(human, board.id)).rejects.toThrow('白板插件暂不可用');
    service = host.runtime.context.whiteboard;
    // Historical pixels remain a valid historical source after an authorized board edit.
    await service.command(human, board.id, {
      action: 'rename',
      version: board.version,
      title: 'Changed later'
    });
    expect(await material.read(owner, published.attachmentId, async () => 'historical')).toBe(
      'historical'
    );
    const sessionId = newEntityId();
    await host.runtime.context.personalLocalSessions.store.createSession({
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      sessionId,
      ownerType: 'human',
      ownerId: owner.userId,
      title: 'Scope',
      now: new Date()
    });
    board = await service.read(human, board.id);
    const scopedInput = { ...selection, version: board.version, sessionId };
    const scoped = await material.publish(owner, board.id, scopedInput);
    const scopeVersion = (await service.read(human, board.id)).version;
    expect((await material.publish(owner, board.id, scopedInput)).attachmentId).toBe(
      scoped.attachmentId
    );
    expect((await service.read(human, board.id)).version).toBe(scopeVersion);
    const beforeConcurrentEdit = await service.read(human, board.id);
    const {
      id: editedId,
      version: editedVersion,
      ...editedBody
    } = beforeConcurrentEdit.objects[0]!;
    const edited = await service.command(human, board.id, {
      action: 'apply',
      batch: {
        key: 'after-old-scope',
        updates: [
          {
            id: editedId,
            version: editedVersion,
            body: { ...editedBody, text: 'Changed after selection' }
          }
        ]
      }
    });
    const boardPublications = async () =>
      (
        await db.query(
          'SELECT id FROM artifacts WHERE tenant_id=? AND idempotency_key LIKE ? ORDER BY id',
          [owner.tenantId, `whiteboard-image-%:${owner.ownerId}:${board.id}:%`]
        )
      ).rows;
    const beforeStalePublish = await boardPublications();
    expect(beforeStalePublish).toContainEqual({ id: scoped.attachmentId });
    // Other host services may publish unrelated artifacts concurrently. Observe
    // this material owner's write entry points as well as this board's rows.
    const freshWrite = vi.spyOn(artifacts, 'put');
    const retiredRetry = vi.spyOn(artifacts, 'retryRetiredPublication');
    try {
      await expect(
        material.publish(owner, board.id, { ...scopedInput, version: scopeVersion })
      ).rejects.toThrow();
      expect(freshWrite).not.toHaveBeenCalled();
      expect(retiredRetry).not.toHaveBeenCalled();
      expect((await service.read(human, board.id)).version).toBe(edited.version);
      expect(await boardPublications()).toEqual(beforeStalePublish);
    } finally {
      freshWrite.mockRestore();
      retiredRetry.mockRestore();
    }
    await expect(material.publish(owner, board.id, { ...scopedInput, ids: [] })).rejects.toThrow();
    expect(await material.read(owner, scoped.attachmentId, async () => 'scoped')).toBe('scoped');
    await db.query(
      "UPDATE session_memberships SET status='left' WHERE session_id=? AND principal_id=?",
      [sessionId, owner.userId]
    );
    await expect(
      material.read(owner, scoped.attachmentId, async () => 'former member')
    ).rejects.toThrow();
    await db.query(
      "UPDATE session_memberships SET status='active' WHERE session_id=? AND principal_id=?",
      [sessionId, owner.userId]
    );
    const saved = await service.read(human, board.id);
    saved.scopes[0]!.expiresAt = '2000-01-01T00:00:00.000Z';
    await db.query('UPDATE whiteboards SET body=? WHERE id=?', [JSON.stringify(saved), saved.id]);
    await expect(
      material.read(owner, scoped.attachmentId, async () => 'expired')
    ).rejects.toThrow();
    await service.command(human, board.id, {
      action: 'scope',
      sessionId,
      version: saved.version,
      ids: selection.ids
    });
    await expect(material.publish(owner, board.id, scopedInput)).rejects.toThrow();
    const stableKey = (await meta.readPublicationKey(owner.tenantId, published.attachmentId))!;
    expect(
      (
        await db.query('SELECT id FROM artifacts WHERE tenant_id=? AND idempotency_key=?', [
          owner.tenantId,
          stableKey
        ])
      ).rows
    ).toHaveLength(1);
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

import {
  hostPluginAuthority,
  hostPluginBinding,
  stopHostPluginDuring,
  setHostPluginEnabled
} from './helpers/host-plugin.js';
import { expect, it } from 'vitest';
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
import { localMeetingAuthority } from '../apps/api/src/local-meeting-authority.js';
import { localMeetingAudio } from '../apps/api/src/local-meeting-audio.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('fences late audio publication and receipt, stream reads and every original linked Session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meeting-audio-fence-')),
    key = randomBytes(32);
  const host = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'audio_fence'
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
    const ready = await hostPluginBinding(host, 'meeting');
    const permissions = new CapabilityPermissions(
      await SqliteCapabilityPermissionStorage.open(db, runs),
      () =>
        ['read', 'capture', 'organize', 'research'].map((operation) => ({
          id: `meeting.${operation}`,
          capability: `meeting.${operation}`,
          title: operation,
          description: operation,
          domain: 'meeting',
          sideEffect: 'none' as const,
          schema: { type: 'object', properties: {} },
          registered: true
        }))
    );
    permissions.attachApplications(
      await SqliteApplicationPermissionDeclarations.open(db, runs, async () => null, {
        ownerId: owner.ownerId,
        itemId: ready.installationId,
        domain: 'meeting'
      })
    );
    const meta = new SqlArtifactMetaStore(sqliteEngine(db)),
      blobs = new FsBlobStore(resolvePersonalDataRoot(join(root, 'data')).objectsDir),
      artifacts = new ArtifactService(meta, blobs),
      attachmentOwner = new DocumentHostAttachments(artifacts, meta);
    const authority = localMeetingAuthority({
      plugin: () => hostPluginAuthority(host, 'meeting'),
      owner: () => host.owners.current(),
      policy: (_id, permission, work) =>
        permissions.withApplicationPolicy(owner.userId, permission, work),
      fence: async () => {
        await db.query('SELECT 1');
      }
    });
    const audio = localMeetingAudio({
      db,
      artifacts,
      meta,
      sessions: host.runtime.context.personalLocalSessions.store,
      owner: () => host.owners.current(),
      application: authority
    });
    const create = async () => {
      const sessionId = newEntityId();
      await host.runtime.context.personalLocalSessions.store.createSession({
        tenantId: owner.tenantId,
        workspaceId: 'personal',
        sessionId,
        ownerType: 'human',
        ownerId: owner.userId,
        title: '音频权限测试',
        now: new Date()
      });
      const started = await host.runtime.context.meeting.command(owner, sessionId, {
        action: 'start'
      });
      await host.runtime.context.meeting.command(owner, sessionId, {
        action: 'state',
        status: 'ended',
        durationMs: 1
      });
      return { meetingSessionId: sessionId, meetingCaptureId: started.meeting!.captureId! };
    };
    const scope = await create();
    const attachment = () => ({
      id: newEntityId(),
      name: 'record.webm',
      mediaType: 'audio/webm',
      content: Buffer.from('original audio bytes')
    });
    const originalCommit = blobs.commit.bind(blobs);
    let entered!: () => void, release!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    blobs.commit = async (...args) => {
      const result = await originalCommit(...args);
      entered();
      await released;
      return result;
    };
    const first = attachment();
    const publishing = audio.publish(
      owner,
      scope,
      first,
      () => attachmentOwner.publish(owner, first),
      async (value) => value
    );
    const outcome = publishing.then(
      (value) => ({ value }),
      (error) => ({ error })
    );
    await enteredPromise;
    await stopHostPluginDuring(host, ready.installationId, release);
    expect(await outcome).toHaveProperty('error');
    const firstKey = `meeting-audio-v1:${owner.ownerId}:${scope.meetingSessionId}:${scope.meetingCaptureId}:${owner.userId}:${first.id}`;
    expect((await meta.findByIdempotencyKey(owner.tenantId, firstKey))?.status).not.toBe(
      'available'
    );
    blobs.commit = originalCommit;
    await setHostPluginEnabled(host, ready.installationId, true);
    const second = attachment();
    const saved = await audio.publish(
      owner,
      scope,
      second,
      () => attachmentOwner.publish(owner, second),
      async (value) => value
    );
    const id = saved.artifactId!;
    const stream = await audio.read(owner, id, () => attachmentOwner.openReader(owner, id));
    await setHostPluginEnabled(host, ready.installationId, false);
    await expect(audio.read(owner, id, () => stream.reader.next())).rejects.toThrow();
    await stream.reader.close();
    await setHostPluginEnabled(host, ready.installationId, true);
    const other = await create();
    await host.runtime.context.meeting.command(owner, other.meetingSessionId, {
      action: 'audio',
      id
    });
    await db.query(
      "UPDATE session_memberships SET status='removed' WHERE session_id=? AND principal_id=?",
      [other.meetingSessionId, owner.userId]
    );
    await expect(
      audio.read(owner, id, () => attachmentOwner.metadata(owner, id))
    ).rejects.toThrow();
    await db.query(
      "UPDATE session_memberships SET status='active' WHERE session_id=? AND principal_id=?",
      [other.meetingSessionId, owner.userId]
    );
    await audio.read(owner, id, () => attachmentOwner.metadata(owner, id));
    let receiptEntered!: () => void, receiptRelease!: () => void;
    const receiptReady = new Promise<void>((resolve) => {
      receiptEntered = resolve;
    });
    const receiptReleased = new Promise<void>((resolve) => {
      receiptRelease = resolve;
    });
    const third = attachment();
    const receipt = audio
      .publish(
        owner,
        scope,
        third,
        () => attachmentOwner.publish(owner, third),
        async (value) => {
          receiptEntered();
          await receiptReleased;
          return value;
        }
      )
      .then(
        (value) => ({ value }),
        (error) => ({ error })
      );
    await receiptReady;
    await stopHostPluginDuring(host, ready.installationId, receiptRelease);
    expect(await receipt).toHaveProperty('error');
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

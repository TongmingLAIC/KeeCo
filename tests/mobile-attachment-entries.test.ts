import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { openTrustedAttachments } from '../apps/mobile/host/trusted-attachment-entries.js';
import type { TrustedLocalOwnerView } from '../apps/mobile/host/trusted-entries.js';
import { nativeBytes } from './helpers/mobile-artifact-native.js';

it('publishes chunked attachments through the shared owner, fences handles and reads the durable artifact after reopening', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-mobile-attachment-entry-'));
  const dbPath = join(root, 'owner.sqlite3');
  let db = await SqliteDatabase.open(dbPath);
  const native = nativeBytes();
  const owner = await ensureTestLocalOwner(db);
  const account: TrustedLocalOwnerView = {
    kind: 'local-owner',
    accountLinks: [],
    ownerId: owner.ownerId,
    deviceId: owner.deviceId,
    deviceName: owner.deviceName,
    scope: { tenantId: owner.tenantId, userId: owner.userId, status: 'active' }
  };
  let current: TrustedLocalOwnerView | null = account;
  let now = Date.now();
  let host = await openTrustedAttachments(
    db,
    native.facility,
    async () => current,
    () => now
  );
  const call = async (operation: string, payload: unknown) =>
    (await host.entries.get(operation)!(payload)) as Record<string, unknown>;
  try {
    const bytes = Buffer.alloc(90000, 42);
    const upload = await call('attachment.begin', {
      name: 'meeting.webm',
      mediaType: 'audio/webm',
      sizeBytes: bytes.length
    });
    const uploadId = upload.uploadId;
    const first = { uploadId, offset: 0, data: bytes.subarray(0, 65536).toString('base64') };
    expect(await call('attachment.append', first)).toEqual({ receivedBytes: 65536 });
    expect(await call('attachment.append', first)).toEqual({ receivedBytes: 65536 });
    expect(await call('attachment.commit', { uploadId })).toMatchObject({
      ok: false,
      status: 409,
      code: 'attachment_incomplete'
    });
    expect(
      await call('attachment.append', { ...first, data: Buffer.alloc(65536, 2).toString('base64') })
    ).toMatchObject({ ok: false, status: 409 });
    current = {
      ...account,
      ownerId: newEntityId(),
      scope: { ...account.scope!, userId: newEntityId() }
    };
    expect(await call('attachment.append', first)).toMatchObject({ ok: false, status: 404 });
    current = account;
    await call('attachment.append', {
      uploadId,
      offset: 65536,
      data: bytes.subarray(65536).toString('base64')
    });
    const saved = await call('attachment.commit', { uploadId });
    expect(saved).toMatchObject({
      name: 'meeting.webm',
      sizeBytes: bytes.length,
      status: 'ready',
      nativeInputReady: true
    });
    expect(saved.id).not.toBe(uploadId);
    const source = {
      kind: 'attachment' as const,
      attachmentId: String(saved.id),
      mediaType: 'audio/webm',
      byteSize: bytes.length
    };
    const principal = { tenantId: owner.tenantId, userId: owner.userId };
    expect(await host.readMedia(principal, source)).toEqual({
      kind: 'inline',
      mediaType: source.mediaType,
      data: bytes.toString('base64')
    });
    await expect(host.readMedia({ ...principal, userId: newEntityId() }, source)).rejects.toThrow(
      'owner_changed'
    );
    await expect(host.readMedia(principal, { ...source, mediaType: 'image/jpeg' })).rejects.toThrow(
      'media_type_changed'
    );
    await expect(
      host.readMedia(principal, { ...source, digest: 'sha256:' + '0'.repeat(64) })
    ).rejects.toThrow('version_changed');
    await expect(host.readMedia(principal, { ...source, byteSize: 0 })).rejects.toThrow(
      'version_changed'
    );
    expect(await call('attachment.commit', { uploadId })).toEqual(saved);
    expect(native.blobs.size).toBe(1);
    expect(
      await host.attachments.metadata(
        { tenantId: account.scope!.tenantId, userId: account.scope!.userId },
        saved.id as string
      )
    ).toMatchObject({ artifactId: saved.id, sizeBytes: bytes.length });

    const opened = await call('attachment.read.open', { id: saved.id });
    const chunk = await call('attachment.read', { readId: opened.readId, offset: 0 });
    expect(await call('attachment.read', { readId: opened.readId, offset: 0 })).toEqual(chunk);
    const tail = await call('attachment.read', { readId: opened.readId, offset: chunk.nextOffset });
    expect(tail.done).toBe(true);
    expect(
      Buffer.concat([
        Buffer.from(chunk.data as string, 'base64'),
        Buffer.from(tail.data as string, 'base64')
      ])
    ).toEqual(bytes);
    expect(native.reads.size).toBe(0);
    current = null;
    expect(await call('attachment.metadata', { id: saved.id })).toMatchObject({
      ok: false,
      status: 401
    });
    current = { ...account, scope: { ...account.scope!, userId: newEntityId() } };
    expect(await call('attachment.metadata', { id: saved.id })).toMatchObject({
      ok: false,
      status: 404
    });
    expect(await call('attachment.read', { readId: opened.readId, offset: 0 })).toMatchObject({
      ok: false,
      status: 404
    });
    current = account;
    for (const [name, mediaType, status] of [
      ['note.txt', 'text/plain', 'ready'],
      ['table.csv', 'text/csv', 'ready'],
      ['config.json', 'application/json', 'ready'],
      ['binary.bin', 'application/octet-stream', 'failed']
    ] as const) {
      const note = Buffer.from('{"测试":4}');
      const { uploadId } = await call('attachment.begin', {
        name,
        mediaType,
        sizeBytes: note.length
      });
      await call('attachment.append', { uploadId, offset: 0, data: note.toString('base64') });
      const receipt = await call('attachment.commit', { uploadId });
      const state = {
        status,
        nativeInputReady: false,
        textExtractionStatus: status,
        extractedCharacters: status === 'ready' ? note.toString().length : 0
      };
      expect(receipt).toMatchObject(state);
      const details = await call('attachment.metadata', { id: receipt.id });
      expect(details).toMatchObject(state);
      expect(JSON.stringify(details)).not.toContain('测试');
    }
    const stale = await call('attachment.begin', {
      name: 'meeting.webm',
      mediaType: 'audio/webm',
      sizeBytes: 5
    });
    now += 6 * 60 * 1000;
    expect(await call('attachment.cancel', { uploadId: stale.uploadId })).toMatchObject({
      ok: false,
      status: 404
    });
    await host.dispose();
    await db.close();
    db = await SqliteDatabase.open(dbPath);
    host = await openTrustedAttachments(
      db,
      native.facility,
      async () => current,
      () => now
    );
    expect(await call('attachment.metadata', { id: saved.id })).toMatchObject({
      artifactId: saved.id,
      sizeBytes: bytes.length
    });
    expect(
      (
        await host.attachments.read(
          { tenantId: account.scope!.tenantId, userId: account.scope!.userId },
          saved.id as string
        )
      ).content
    ).toEqual(new Uint8Array(bytes));
  } finally {
    await host.dispose();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('bounds upload allocation and rejects malformed payloads before native writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-mobile-attachment-bounds-'));
  const db = await SqliteDatabase.open(join(root, 'owner.sqlite3'));
  const native = nativeBytes();
  const host = await openTrustedAttachments(db, native.facility, async () => null);
  try {
    await expect(
      host.entries.get('attachment.begin')!({
        name: 'recording',
        mediaType: 'audio/webm',
        sizeBytes: 17 * 1024 * 1024
      })
    ).rejects.toMatchObject({ code: 'trusted_payload_invalid' });
    expect(
      await host.entries.get('attachment.begin')!({
        name: 'recording',
        mediaType: 'audio/webm',
        sizeBytes: 1
      })
    ).toMatchObject({ ok: false, status: 401 });
    expect(native.calls.filter((call) => call.operation !== 'dispose')).toHaveLength(0);
  } finally {
    await host.dispose();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

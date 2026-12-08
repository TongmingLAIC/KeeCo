import { randomBytes, createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { configSchema } from '@keeco/config';
import { DocumentHostAttachments } from '@keeco/execution-plane';
import { openSqliteSessionResourceStore } from '@keeco/session';
import { createIsolatedPeerHost } from './helpers/peer-host.js';
import { hostPluginBinding, setHostPluginEnabled } from './helpers/host-plugin.js';

it('uploads through TLS into the session owner and refuses cross-session, altered chunks and revoked grants', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-peer-upload-'));
  const phone = await createIsolatedPeerHost(root, 'phone');
  const desktop = await createIsolatedPeerHost(root, 'desktop');
  try {
    const owner = await desktop.runtime.owners.current();
    if (!owner) throw new Error('Expected original device owner');
    const db = desktop.runtime.runtime.context.sqliteDatabase;
    const sessions = [newEntityId(), newEntityId()] as const;
    for (const sessionId of sessions)
      await desktop.runtime.runtime.context.personalLocalSessions.store.createSession({
        sessionId,
        tenantId: owner.tenantId,
        workspaceId: configSchema.parse({}).runtime.workspaceId,
        ownerType: 'human',
        ownerId: owner.userId,
        title: '附件隔离验收',
        now: new Date()
      });
    const sessionId = sessions[0]!;
    const invitation = await desktop.command<{ code: string }>('invite');
    const { pairingId } = await phone.command<{ pairingId: string }>('join', {
      code: invitation.code
    });
    await desktop.command('decide', { pairingId, approve: true });
    await phone.command('sync', { pairingId });
    const pair = await phone.service.trust.owned(phone.token, pairingId);
    const approve = (actions: string[]) =>
      desktop.command<{ id: string }>('grant', {
        pairingId,
        resourceId: pair.peerDeviceId,
        action: 'session.access',
        session: { sessionIds: sessions, actions },
        purpose: '隔离附件验收',
        ttlSeconds: 900
      });
    let grant = await approve(['read', 'input.submit']);
    const raw = (path: string, body: unknown, selected = sessionId) =>
      phone.post('/api/v1/connectors/devices/lan/sessions-request', {
        version: 1,
        pairingId,
        grantId: grant.id,
        targetDeviceId: pair.peerDeviceId,
        sessionId: selected,
        path,
        method: 'POST',
        query: {},
        body
      });
    const send = async (operation: string, body: unknown) => {
      const response = await raw(`/api/v1/sessions/${sessionId}/attachments/${operation}`, body);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().status, response.body).toBeLessThan(300);
      return response.json().body;
    };
    const bytes = randomBytes(700000);
    const manifest = {
      name: 'selected-photo.bin',
      mediaType: 'application/octet-stream',
      sizeBytes: bytes.length
    };
    expect(
      (await raw(`/api/v1/sessions/${sessionId}/attachments/begin`, manifest)).statusCode
    ).toBe(403);
    grant = await approve(['read', 'input.submit', 'attachment.submit']);
    const upload = await send('begin', manifest);
    expect(upload.chunkBytes).toBe(262144);
    for (let offset = 0; offset < bytes.length; offset += upload.chunkBytes) {
      const body = {
        uploadId: upload.uploadId,
        offset,
        data: bytes.subarray(offset, offset + upload.chunkBytes).toString('base64')
      };
      const appended = await send('append', body);
      expect(appended.receivedBytes).toBe(Math.min(bytes.length, offset + upload.chunkBytes));
      if (offset === 0) {
        expect(await send('append', body)).toEqual(appended);
        const changed = await raw(`/api/v1/sessions/${sessionId}/attachments/append`, {
          ...body,
          data: Buffer.alloc(upload.chunkBytes).toString('base64')
        });
        expect(changed.statusCode, changed.body).toBe(409);
      }
    }
    expect(await send('commit', { uploadId: upload.uploadId })).toEqual({ state: 'pending' });
    let committed:
      { state: string; attachment?: { id: string; contentDigest: string } } | undefined;
    await expect
      .poll(
        async () => {
          committed = await send('status', { uploadId: upload.uploadId });
          return committed?.state;
        },
        { timeout: 15000, interval: 100 }
      )
      .toBe('completed');
    const attachment = committed!.attachment!;
    expect(attachment.contentDigest).toBe(
      'sha256:' + createHash('sha256').update(bytes).digest('hex')
    );
    expect(await send('commit', { uploadId: upload.uploadId })).toEqual(committed);
    expect((await send('detail', { attachmentId: attachment.id })).id).toBe(attachment.id);
    const chunks: Buffer[] = [];
    let offset = 0;
    while (offset < bytes.length) {
      const packet = await send('read', { attachmentId: attachment.id, offset });
      const chunk = Buffer.from(packet.data, 'base64');
      expect(chunk.length).toBeLessThanOrEqual(65536);
      expect(packet.offset).toBe(offset);
      offset += chunk.length;
      expect(packet.nextOffset).toBe(offset);
      expect(packet.done).toBe(offset === bytes.length);
      chunks.push(chunk);
    }
    expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
    const sessionsBinding = await hostPluginBinding(desktop.runtime, 'sessions');
    const setSessionsEnabled = (enabled: boolean) =>
      setHostPluginEnabled(desktop.runtime, sessionsBinding.installationId, enabled);
    await setSessionsEnabled(false);
    for (const operation of ['read', 'detail']) {
      const denied = await raw(`/api/v1/sessions/${sessionId}/attachments/${operation}`, {
        attachmentId: attachment.id,
        ...(operation === 'read' ? { offset: 0 } : {})
      });
      expect.soft(denied.json().status, `disabled sessions plugin ${operation}`).toBe(503);
    }
    await setSessionsEnabled(true);
    expect((await send('detail', { attachmentId: attachment.id })).id).toBe(attachment.id);
    for (const change of ['plugin', 'binding', 'membership'] as const) {
      // Delay the actual metadata read; keep real TLS, storage and authorization in place.
      let readEntered = false;
      let releaseRead!: () => void;
      const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      const metadata = DocumentHostAttachments.prototype.metadata;
      const delayedRead = vi
        .spyOn(DocumentHostAttachments.prototype, 'metadata')
        .mockImplementation(async function (this: DocumentHostAttachments, actor, id) {
          const result = await metadata.call(this, actor, id);
          if (id === attachment.id) {
            readEntered = true;
            await readGate;
          }
          return result;
        });
      const lateRead = raw(`/api/v1/sessions/${sessionId}/attachments/read`, {
        attachmentId: attachment.id,
        offset: 0
      });
      try {
        await expect.poll(() => readEntered).toBe(true);
        if (change === 'plugin') await setSessionsEnabled(false);
        if (change === 'binding')
          await db.query(
            "UPDATE session_peer_attachments SET binding=json_set(binding,'$.sessionId',?) WHERE artifact_id=?",
            [sessions[1], attachment.id]
          );
        if (change === 'membership')
          await db.query(
            "UPDATE session_memberships SET status='removed' WHERE session_id=? AND principal_id=?",
            [sessionId, owner.userId]
          );
        releaseRead();
        const denied = await lateRead;
        if (change === 'plugin')
          expect(denied.json()).toMatchObject({
            status: 503,
            body: { error: { code: 'session_application_unavailable' } }
          });
        else expect.soft(denied.statusCode, `revoked ${change} read`).toBe(403);
        expect.soft(typeof denied.json().body?.data, `revoked ${change} bytes`).toBe('undefined');
      } finally {
        releaseRead();
        await lateRead;
        delayedRead.mockRestore();
        if (change === 'binding')
          await db.query(
            "UPDATE session_peer_attachments SET binding=json_set(binding,'$.sessionId',?) WHERE artifact_id=?",
            [sessionId, attachment.id]
          );
        if (change === 'membership')
          await db.query(
            "UPDATE session_memberships SET status='active' WHERE session_id=? AND principal_id=?",
            [sessionId, owner.userId]
          );
      }
      await setSessionsEnabled(true);
      expect((await send('detail', { attachmentId: attachment.id })).id).toBe(attachment.id);
    }
    const cancelable = await send('begin', manifest);
    await setSessionsEnabled(false);
    const deniedUpload = await raw(`/api/v1/sessions/${sessionId}/attachments/begin`, manifest);
    expect.soft(deniedUpload.json().status, 'disabled sessions plugin upload').toBe(503);
    expect(await send('cancel', { uploadId: cancelable.uploadId })).toEqual({ canceled: true });
    await setSessionsEnabled(true);
    for (const change of ['plugin', 'archived', 'membership'] as const) {
      const held = await send('begin', {
        name: 'must-not-publish.txt',
        mediaType: 'text/plain',
        sizeBytes: 4
      });
      await send('append', {
        uploadId: held.uploadId,
        offset: 0,
        data: Buffer.from('held').toString('base64')
      });
      const originalBindings = (
        await db.query('SELECT * FROM session_peer_attachments ORDER BY artifact_id')
      ).rows;
      let publishEntered = false,
        publishSettled = false;
      let releasePublish!: () => void;
      const publishGate = new Promise<void>((resolve) => {
        releasePublish = resolve;
      });
      const publish = DocumentHostAttachments.prototype.publish;
      const delayedPublish = vi
        .spyOn(DocumentHostAttachments.prototype, 'publish')
        .mockImplementation(async function (this: DocumentHostAttachments, actor, input) {
          if (input.id !== held.uploadId) return publish.call(this, actor, input);
          publishEntered = true;
          try {
            await publishGate;
            return await publish.call(this, actor, input);
          } finally {
            publishSettled = true;
          }
        });
      try {
        expect(await send('commit', { uploadId: held.uploadId })).toEqual({ state: 'pending' });
        await expect.poll(() => publishEntered).toBe(true);
        if (change === 'plugin') await setSessionsEnabled(false);
        if (change === 'archived')
          await db.query("UPDATE sessions SET lifecycle='archived' WHERE id=?", [sessionId]);
        if (change === 'membership')
          await db.query(
            "UPDATE session_memberships SET status='removed' WHERE session_id=? AND principal_id=?",
            [sessionId, owner.userId]
          );
        releasePublish();
        await expect.poll(() => publishSettled).toBe(true);
        if (change === 'archived') {
          await expect
            .poll(() => send('status', { uploadId: held.uploadId }))
            .toEqual({
              state: 'failed',
              code: 'peer_attachment_commit_failed'
            });
          expect((await send('detail', { attachmentId: attachment.id })).id).toBe(attachment.id);
          const denied = await raw(`/api/v1/sessions/${sessionId}/attachments/begin`, manifest);
          expect(denied.statusCode, denied.body).toBe(403);
          await db.query("UPDATE sessions SET lifecycle='open' WHERE id=?", [sessionId]);
        }
        if (change === 'membership')
          await db.query(
            "UPDATE session_memberships SET status='active' WHERE session_id=? AND principal_id=?",
            [sessionId, owner.userId]
          );
        await setSessionsEnabled(true);
        let terminal: { state: string } | undefined;
        await expect
          .poll(async () => {
            terminal = await send('status', { uploadId: held.uploadId });
            return terminal?.state;
          })
          .not.toBe('pending');
        expect.soft(terminal).toEqual({ state: 'failed', code: 'peer_attachment_commit_failed' });
        expect.soft(await send('commit', { uploadId: held.uploadId })).toEqual({
          state: 'failed',
          code: 'peer_attachment_commit_failed'
        });
        expect
          .soft(
            (
              await db.query('SELECT id FROM artifacts WHERE idempotency_key LIKE ?', [
                `%:${held.uploadId}`
              ])
            ).rows
          )
          .toEqual([]);
        expect
          .soft(
            (await db.query('SELECT * FROM session_peer_attachments ORDER BY artifact_id')).rows
          )
          .toEqual(originalBindings);
      } finally {
        releasePublish();
        if (publishEntered) await expect.poll(() => publishSettled).toBe(true);
        delayedPublish.mockRestore();
      }
    }
    const cross = await raw(
      `/api/v1/sessions/${sessions[1]}/attachments/detail`,
      { attachmentId: attachment.id },
      sessions[1]
    );
    expect(cross.statusCode, cross.body).toBe(403);
    const read = await desktop.runtime.app.inject({
      method: 'GET',
      url: `/api/self/v1/agent-attachments/download?attachmentId=${attachment.id}`,
      headers: desktop.headers
    });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.rawPayload.equals(bytes)).toBe(true);
    const draft = await raw('/api/v1/session-drafts', {});
    const submitted = await raw('/api/v1/session-inputs', {
      submissionToken: draft.json().body.submissionToken,
      sessionId,
      kind: 'context',
      text: '所选文件',
      attachmentVersionIds: [attachment.id]
    });
    expect(submitted.json().status, submitted.body).toBeLessThan(300);
    // Exercise each original source independently. These isolated authority-row
    // changes create a final-read race; they are not user-facing history edits.
    const originalInputs = (
      await db.query('SELECT id,attachment_version_ids FROM session_inputs WHERE session_id=?', [
        sessionId
      ])
    ).rows;
    expect(
      originalInputs.some((row) => String(row.attachment_version_ids).includes(attachment.id))
    ).toBe(true);
    const resources = await openSqliteSessionResourceStore(db);
    const linkId = newEntityId();
    await resources.insertLink(owner, {
      sessionId,
      linkId,
      relation: 'working_set',
      resourceId: attachment.id,
      versionRef: attachment.id,
      sourceRef: 'isolated-peer-source',
      audience: 'members',
      now: new Date()
    });
    await resources.unlinkLink(owner, sessionId, linkId, new Date());
    await db.query(
      "UPDATE session_peer_attachments SET binding=json_set(binding,'$.sessionId',?) WHERE artifact_id=?",
      [sessions[1], attachment.id]
    );
    const restoreInputs = async () => {
      for (const row of originalInputs)
        await db.query('UPDATE session_inputs SET attachment_version_ids=? WHERE id=?', [
          String(row.attachment_version_ids),
          String(row.id)
        ]);
    };
    try {
      for (const source of ['input', 'resource'] as const) {
        if (source === 'resource') {
          await db.query(
            "UPDATE session_inputs SET attachment_version_ids='[]' WHERE session_id=?",
            [sessionId]
          );
          await db.query('UPDATE session_resource_links SET unlinked_at=NULL WHERE id=?', [linkId]);
        }
        for (const operation of ['read', 'detail'] as const) {
          const body = {
            attachmentId: attachment.id,
            ...(operation === 'read' ? { offset: 0 } : {})
          };
          expect((await send('detail', { attachmentId: attachment.id })).id).toBe(attachment.id);
          let entered = false;
          let release!: () => void;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          const metadata = DocumentHostAttachments.prototype.metadata;
          const read = DocumentHostAttachments.prototype.read;
          const delayed =
            operation === 'read'
              ? vi
                  .spyOn(DocumentHostAttachments.prototype, 'metadata')
                  .mockImplementation(async function (this: DocumentHostAttachments, actor, id) {
                    const result = await metadata.call(this, actor, id);
                    if (id === attachment.id) {
                      entered = true;
                      await gate;
                    }
                    return result;
                  })
              : vi
                  .spyOn(DocumentHostAttachments.prototype, 'read')
                  .mockImplementation(async function (this: DocumentHostAttachments, actor, id) {
                    const result = await read.call(this, actor, id);
                    if (id === attachment.id) {
                      entered = true;
                      await gate;
                    }
                    return result;
                  });
          const pending = raw(`/api/v1/sessions/${sessionId}/attachments/${operation}`, body);
          try {
            await expect.poll(() => entered).toBe(true);
            if (source === 'input')
              await db.query(
                "UPDATE session_inputs SET attachment_version_ids='[]' WHERE session_id=?",
                [sessionId]
              );
            else await resources.unlinkLink(owner, sessionId, linkId, new Date());
            release();
            const denied = await pending;
            expect(denied.statusCode, `${source} ${operation}: ${denied.body}`).toBe(403);
            expect(denied.json().body?.data).toBeUndefined();
            expect(
              (await raw(`/api/v1/sessions/${sessionId}/attachments/${operation}`, body)).statusCode
            ).toBe(403);
          } finally {
            release();
            await pending;
            delayed.mockRestore();
            if (source === 'input') await restoreInputs();
            else
              await db.query('UPDATE session_resource_links SET unlinked_at=NULL WHERE id=?', [
                linkId
              ]);
          }
          expect((await send('detail', { attachmentId: attachment.id })).id).toBe(attachment.id);
          const restored = await send('read', { attachmentId: attachment.id, offset: 0 });
          expect(Buffer.from(restored.data, 'base64').equals(bytes.subarray(0, 65536))).toBe(true);
        }
      }
    } finally {
      await restoreInputs();
      await resources.unlinkLink(owner, sessionId, linkId, new Date());
      await db.query(
        "UPDATE session_peer_attachments SET binding=json_set(binding,'$.sessionId',?) WHERE artifact_id=?",
        [sessionId, attachment.id]
      );
    }
    expect(
      (
        await db.query('SELECT id,attachment_version_ids FROM session_inputs WHERE session_id=?', [
          sessionId
        ])
      ).rows
    ).toEqual(originalInputs);
    expect((await db.query('SELECT COUNT(*) AS n FROM agent_runs')).rows[0]?.n).toBe(0);
    expect((await db.query('SELECT COUNT(*) AS n FROM identity_accounts')).rows[0]?.n).toBe(0);
    const wrongDraft = await raw('/api/v1/session-drafts', {}, sessions[1]);
    const wrongInput = await raw(
      '/api/v1/session-inputs',
      {
        submissionToken: wrongDraft.json().body.submissionToken,
        sessionId: sessions[1],
        kind: 'context',
        text: '越界附件',
        attachmentVersionIds: [attachment.id]
      },
      sessions[1]
    );
    expect(wrongInput.statusCode, wrongInput.body).toBe(403);
    // A new read-only grant can read session-bound bytes uploaded under an older grant.
    await desktop.command('revoke-grant', { pairingId, grantId: grant.id });
    grant = await approve(['read']);
    expect((await send('detail', { attachmentId: attachment.id })).id).toBe(attachment.id);
    expect(
      (await raw(`/api/v1/sessions/${sessionId}/attachments/begin`, manifest)).statusCode
    ).toBe(403);
    await desktop.restart();
    expect((await send('detail', { attachmentId: attachment.id })).id).toBe(attachment.id);
    await desktop.command('revoke-grant', { pairingId, grantId: grant.id });
    expect(
      (
        await raw(`/api/v1/sessions/${sessionId}/attachments/detail`, {
          attachmentId: attachment.id
        })
      ).statusCode
    ).toBe(403);
  } finally {
    await phone.close();
    await desktop.close();
    await rm(root, { recursive: true, force: true });
  }
}, 90000);

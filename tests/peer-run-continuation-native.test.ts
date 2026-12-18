import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import type { PeerGrantView } from '@keeco/contracts';
import { PeerTrustError } from '@keeco/identity';
import { readRemoteRunContinuation } from '@keeco/agent-runtime';
import { createIsolatedPeerHost } from './helpers/peer-host.js';
import { invokeNativePeerTool } from './helpers/native-peer-tool.js';

it('continues a sealed native predecessor through agent plugins and the same peer inbox, without replaying its tool history', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-peer-continuation-'));
  const a = await createIsolatedPeerHost(root, 'source'),
    b = await createIsolatedPeerHost(root, 'target');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX9kAAAAASUVORK5CYII=',
    'base64'
  );
  let targetCalls = 0,
    failure: unknown;
  const server = createServer(async (req, res) => {
    try {
      const parts: Buffer[] = [];
      for await (const part of req) parts.push(Buffer.from(part));
      const body = JSON.parse(Buffer.concat(parts).toString());
      expect(JSON.stringify(body.messages)).toContain('sealed-remote-continuation-v1');
      expect(JSON.stringify(body.messages)).toContain('已完成的历史步骤');
      expect(JSON.stringify(body.messages)).toContain('历史记录'.repeat(30000));
      expect(JSON.stringify(body.messages).includes('continuation attachment body')).toBe(true);
      const media = body.messages.flatMap((message: { content: unknown }) =>
        Array.isArray(message.content) ? message.content : []
      );
      expect(
        media.some(
          (part: { type?: string; image_url?: { url?: string } }) =>
            part.type === 'image_url' &&
            part.image_url?.url === 'data:image/png;base64,' + png.toString('base64')
        )
      ).toBe(true);
      expect(body.tools ?? []).toHaveLength(0);
      targetCalls++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: '已读取原调用回执，继续剩余工作' }, finish_reason: null }] })}\n\n`
      );
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`
      );
      res.end('data: [DONE]\n\n');
    } catch (error) {
      failure = error;
      res.writeHead(500);
      res.end('fixture failed');
    }
  });
  try {
    const invitation = await b.command<{ code: string }>('invite');
    const { pairingId } = await a.command<{ pairingId: string }>('join', { code: invitation.code });
    await b.command('decide', { pairingId, approve: true });
    await a.command('sync', { pairingId });
    const pair = await a.service.trust.owned(a.token, pairingId);
    const form = new FormData();
    form.set(
      'file',
      new File(['continuation attachment body'], 'continuation.txt', { type: 'text/plain' })
    );
    const uploadRequest = new Request('http://127.0.0.1', { method: 'POST', body: form });
    const upload = await a.runtime.app.inject({
      method: 'POST',
      url: '/api/v1/agent-attachments',
      headers: { ...a.headers, 'content-type': uploadRequest.headers.get('content-type')! },
      payload: Buffer.from(await uploadRequest.arrayBuffer())
    });
    expect(upload.statusCode, upload.body).toBe(201);
    const attachmentId = upload.json().id as string;
    const imageForm = new FormData();
    imageForm.set('file', new File([png], 'continuation.png', { type: 'image/png' }));
    const imageRequest = new Request('http://127.0.0.1', { method: 'POST', body: imageForm });
    const imageUpload = await a.runtime.app.inject({
      method: 'POST',
      url: '/api/v1/agent-attachments',
      headers: { ...a.headers, 'content-type': imageRequest.headers.get('content-type')! },
      payload: Buffer.from(await imageRequest.arrayBuffer())
    });
    expect(imageUpload.statusCode, imageUpload.body).toBe(201);
    const imageId = imageUpload.json().id as string;
    let sourceRunId = '',
      sourceSessionId = '';
    await invokeNativePeerTool(
      a,
      'agent.plan',
      {
        steps: [
          { text: '已完成的历史步骤', status: 'completed' },
          { text: '剩余工作', status: 'pending' }
        ]
      },
      (run, session) => {
        sourceRunId = run;
        sourceSessionId = session;
      },
      '操作完成' + '历史记录'.repeat(30000),
      [attachmentId, imageId]
    );
    expect(sourceRunId).not.toBe('');
    const sourceBefore = await a.runtime.runs!.store.getRun(sourceRunId);
    expect(sourceBefore?.binding?.tools.length).toBeGreaterThan(200);
    const sourceBinding = JSON.stringify(sourceBefore!.binding);
    const sourceWorking = await a.runtime.runs!.store.getWorkingSnapshot(sourceRunId);
    const sourceGrant = await a.command<PeerGrantView>('grant', {
      pairingId,
      resourceId: pair.localDeviceId,
      action: 'resource.sync',
      purpose: 'isolated continuation history',
      ttlSeconds: 3600,
      sync: {
        resourceKind: 'session',
        resourceIds: [sourceSessionId],
        includeContent: true,
        allowImport: true,
        retentionSeconds: 3600
      }
    });
    const targetGrant = await b.command<PeerGrantView>('grant', {
      pairingId,
      resourceId: pair.peerDeviceId,
      action: 'task.execute',
      purpose: 'isolated continuation execution',
      ttlSeconds: 3600,
      execution: { maxCalls: 4, runDeadlineMs: 120000, budgetCents: 100 }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const provider = await b.post('/api/v1/model-providers?scope=own', {
      providerKey: 'continuation-fixture',
      name: 'Continuation',
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      apiKey: 'isolated-fixture'
    });
    expect(provider.statusCode, provider.body).toBe(201);
    const model = await b.post('/api/v1/models?scope=own', {
      providerId: provider.json().data.id,
      modelId: 'continuation-fixture',
      name: 'Continuation',
      upstreamModelId: 'fixture',
      protocol: 'openai.chat'
    });
    expect(model.statusCode, model.body).toBe(201);
    expect(
      (await b.post('/api/self/v1/models/default', { defaultModelId: model.json().data.id }))
        .statusCode
    ).toBe(200);
    let chunks = 0,
      disconnect = true;
    const originalCall = b.service.call.bind(b.service);
    b.service.call = async (...args: Parameters<typeof originalCall>) => {
      if (args[1] === '/v1/sync/content/chunk' && ++chunks >= 2 && disconnect)
        throw new PeerTrustError('isolated_material_offline', 503);
      return originalCall(...args);
    };
    const controlBytes: number[] = [];
    const sourceCall = a.service.call.bind(a.service);
    a.service.call = async (...args: Parameters<typeof sourceCall>) => {
      if (args[1] === '/v1/tasks/submit') {
        controlBytes.push(Buffer.byteLength(JSON.stringify(args[2])));
        expect(controlBytes.at(-1)).toBeLessThanOrEqual(32768);
      }
      return sourceCall(...args);
    };
    const result = (await invokeNativePeerTool(a, 'session.continue.remote', {
      runId: sourceRunId,
      target: `device:${pair.peerDeviceId}:${targetGrant.id}`,
      sourceGrantId: sourceGrant.id
    })) as { delegationId: string; sourceRunId: string; checkpointId: string };
    expect(result, JSON.stringify(result)).toHaveProperty('checkpointId');
    expect(result.sourceRunId).toBe(sourceRunId);
    expect(controlBytes.length).toBeGreaterThan(0);
    // The real transport must still enforce the unchanged control envelope ceiling.
    await expect(
      sourceCall(pair, '/v1/tasks/submit', { padding: 'x'.repeat(32768) })
    ).rejects.toThrow('peer_request_too_large');
    await expect.poll(() => chunks, { timeout: 5000 }).toBeGreaterThanOrEqual(2);
    expect(targetCalls).toBe(0);
    disconnect = false;
    await b.restart();
    await expect
      .poll(
        async () =>
          Number(
            (
              await b.runtime.runtime.context.sqliteDatabase.query(
                "SELECT count(*) AS n FROM material_transfers WHERE direction='incoming' AND state='committed'"
              )
            ).rows[0]?.n
          ),
        { timeout: 15000 }
      )
      .toBe(1);
    expect(
      (await b.runtime.runtime.context.sqliteDatabase.query('SELECT id FROM agent_runs')).rows
    ).toHaveLength(0);
    const attachmentGrant = await a.command<PeerGrantView>('grant', {
      pairingId,
      resourceId: pair.localDeviceId,
      action: 'resource.sync',
      purpose: 'isolated continuation attachment',
      ttlSeconds: 3600,
      sync: {
        resourceKind: 'artifact',
        resourceIds: [attachmentId, imageId],
        includeContent: true,
        allowImport: true,
        retentionSeconds: 3600
      }
    });
    await expect
      .poll(
        async () => {
          if (failure) throw failure;
          const rows = await b.runtime.runtime.context.sqliteDatabase.query(
            'SELECT status FROM agent_runs'
          );
          return rows.rows[0]?.status;
        },
        { timeout: 30000 }
      )
      .toBe('succeeded');
    expect(targetCalls).toBe(1);
    const checkpoint = await a.runtime.runs!.store.getCheckpoint(result.checkpointId);
    expect(readRemoteRunContinuation(checkpoint!.state).capabilities).toEqual([]);
    expect(JSON.stringify((await a.runtime.runs!.store.getRun(sourceRunId))!.binding)).toBe(
      sourceBinding
    );
    expect(await a.runtime.runs!.store.getWorkingSnapshot(sourceRunId)).toEqual(sourceWorking);
    const child = (
      await b.runtime.runtime.context.sqliteDatabase.query('SELECT id,input FROM agent_runs')
    ).rows[0]!;
    expect(child.id).not.toBe(sourceRunId);
    const sealedMedia = JSON.parse(String(child.input)).materialParts;
    expect(sealedMedia.some((part: { type: string }) => part.type === 'image')).toBe(true);
    expect(JSON.stringify(sealedMedia)).not.toContain(imageId);
    expect(JSON.parse(String(child.input)).principal.subject.id).not.toBe(
      (await a.runtime.runs!.store.getRun(sourceRunId))?.input.principal?.subject.id
    );
    expect(JSON.stringify(checkpoint?.state)).toContain('已完成的历史步骤');
    expect(Buffer.byteLength(JSON.stringify(checkpoint?.state))).toBeGreaterThan(20000);

    expect((await a.runtime.runs!.store.getRun(sourceRunId))?.status).toBe('succeeded');
    expect(
      (
        await b.runtime.runtime.context.sqliteDatabase.query(
          "SELECT count(*) AS n FROM agent_call_correlations WHERE kind='tool'"
        )
      ).rows[0]?.n
    ).toBe(0);
    const syncInput = { pairingId, grantId: sourceGrant.id, resourceId: sourceSessionId };
    await expect
      .poll(
        async () => {
          const sync = b.runtime.runtime.context.peerSync.service;
          await sync.execute(
            b.accountId,
            'pull',
            { pairingId, grantId: sourceGrant.id },
            async () => {}
          );
          try {
            await sync.execute(b.accountId, 'content', syncInput, async () => {});
            return true;
          } catch (error) {
            if (error instanceof Error && error.message === 'peer_sync_content_conflict')
              return false;
            throw error;
          }
        },
        { timeout: 15000, interval: 500 }
      )
      .toBe(true);
    const imported = (await invokeNativePeerTool(b, 'device.sync.import', syncInput)) as {
      resourceId: string;
    };
    expect(imported, JSON.stringify(imported)).toHaveProperty('resourceId');
    expect(imported.resourceId).not.toBe(sourceSessionId);
    const independent = (
      await b.runtime.runtime.context.sqliteDatabase.query(
        'SELECT import_origin,main_run_id,next_input_seq FROM sessions WHERE id=?',
        [imported.resourceId]
      )
    ).rows[0]!;
    expect(independent.main_run_id).toBeNull();
    expect(independent.next_input_seq).toBe(1);
    expect(String(independent.import_origin)).toContain('操作完成');
    const replay = await b.runtime.runtime.context.peerSync.service.execute(
      b.accountId,
      'import',
      syncInput,
      async () => {}
    );
    expect(replay).toMatchObject({ resourceId: imported.resourceId });
    await a.command('revoke-grant', { pairingId, grantId: sourceGrant.id });
    await a.command('revoke-grant', { pairingId, grantId: attachmentGrant.id });
    await expect(
      b.runtime.runtime.context.peerSync.service.execute(
        b.accountId,
        'content',
        syncInput,
        async () => {}
      )
    ).rejects.toThrow();
    expect(
      (
        await b.runtime.runtime.context.sqliteDatabase.query('SELECT id FROM sessions WHERE id=?', [
          imported.resourceId
        ])
      ).rows
    ).toHaveLength(1);
    expect(targetCalls).toBe(1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await a.close();
    await b.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120000);

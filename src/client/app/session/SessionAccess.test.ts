import { beforeEach, expect, it, vi } from 'vitest';
import { fragmentPeerSessionRead, PEER_RESOURCE_CHUNK_BYTES } from '@keeco/contracts';
import { createHash } from 'node:crypto';
const command = vi.hoisted(() => vi.fn());
vi.mock('../../shared/api', async () => ({
  ...(await vi.importActual<typeof import('../../shared/api')>('../../shared/api')),
  apiCommand: command
}));
import { ApiError } from '../../shared/api';
import { liveRemoteActions } from './remoteSessionActions';
import { resolveSessionTransport } from '../plugins/sessionTransport';
import {
  createRemoteSessionApi,
  remoteSessionKey,
  remoteSessionLink,
  type RemoteSessionTarget
} from './SessionAccess';

// Backend-issued fixture identities; the UI never allocates entity IDs.
const target: RemoteSessionTarget = {
  deviceId: '019a1234-0000-7000-8000-000000000001',
  pairingId: '019a1234-0000-7000-8000-000000000002',
  grantId: '019a1234-0000-7000-8000-000000000003',
  sessionId: '019a1234-0000-7000-8000-000000000004'
};
beforeEach(() => {
  command.mockReset();
});
it('never falls back to local access for an incomplete device link', () => {
  const { searchParams } = new URL(remoteSessionLink(target), 'https://example.test');
  expect(resolveSessionTransport(searchParams.toString(), target.sessionId)).toMatchObject({
    target
  });
  searchParams.delete('grant');
  expect(resolveSessionTransport(searchParams.toString(), target.sessionId)).toEqual({
    error: '设备会话地址无效'
  });
  expect(resolveSessionTransport('', target.sessionId)).toMatchObject({ target: null });
});

it('keeps original drafts and receipts bound to the explicit device and grant', async () => {
  const api = createRemoteSessionApi(target);
  command.mockResolvedValueOnce({ status: 201, body: { submissionToken: 'original-token' } });
  expect(await api.createSessionDraft()).toEqual({ submissionToken: 'original-token' });
  expect(command).toHaveBeenLastCalledWith(
    '/api/v1/connectors/devices/lan/sessions-request',
    expect.objectContaining({
      version: 1,
      targetDeviceId: target.deviceId,
      pairingId: target.pairingId,
      grantId: target.grantId,
      sessionId: target.sessionId,
      method: 'POST',
      path: '/api/v1/session-drafts'
    }),
    expect.anything()
  );
  command.mockResolvedValueOnce({
    status: 403,
    body: { error: { code: 'peer_resource_denied', message: '授权已撤销' } }
  });
  await expect(api.getSessionSubmissionStatus('original-token')).rejects.toMatchObject({
    status: 403
  });
  expect(command.mock.calls[1]?.[1]).toMatchObject({
    targetDeviceId: target.deviceId,
    grantId: target.grantId,
    path: '/api/v1/session-submissions/original-token'
  });
});
it('stops remote event reads on revocation and never falls back to local resources', async () => {
  const api = createRemoteSessionApi(target);
  command.mockRejectedValue(new ApiError(403, '授权已撤销'));
  const error = vi.fn();
  await api.streamSessionEvents(
    target.sessionId,
    undefined,
    { onEnvelope: vi.fn(), onServerError: error },
    new AbortController().signal
  );
  expect(error).toHaveBeenCalledWith('SESSION_REVOKED');
  expect(command).toHaveBeenCalledTimes(1);
  expect(command.mock.calls[0]?.[1]).toMatchObject({
    targetDeviceId: target.deviceId,
    path: `/api/v1/sessions/${target.sessionId}/events`
  });
});
it.each([false, true])(
  'orders a remote preview before the page replacing it (committed=%s)',
  async (committed) => {
    const abort = new AbortController();
    const frame = {
      sessionId: target.sessionId,
      runId: target.grantId,
      itemId: 'message',
      attemptId: 'attempt',
      streamEpoch: 'epoch',
      chunkIndex: 0,
      delta: '实时片段'
    };
    command.mockResolvedValueOnce({
      status: 200,
      body: {
        events: committed
          ? [
              {
                eventId: 'committed',
                sessionId: target.sessionId,
                seq: '2',
                schemaVersion: 1,
                source: { kind: 'run', id: frame.runId, eventId: 'message-receipt' },
                actor: { type: 'agent', id: frame.runId },
                type: 'agent.message.committed',
                itemId: frame.itemId,
                payload: {}
              }
            ]
          : [],
        cursor: 'cursor-1',
        resyncRequired: false,
        policyRevision: 1,
        previews: [
          { seq: 1, frame: { ...frame, contentKind: 'reasoning' } },
          { seq: 2, frame: { ...frame, contentKind: 'text', chunkIndex: 1 } }
        ],
        nextPreviewSeq: 2,
        previewPending: false,
        previewsTruncated: false
      }
    });
    const envelopes: { kind: string }[] = [];
    await createRemoteSessionApi(target).streamSessionEvents(
      target.sessionId,
      undefined,
      {
        onEnvelope(envelope) {
          envelopes.push(envelope);
          if (envelopes.length === 3) abort.abort();
        }
      },
      abort.signal
    );
    expect(envelopes.map((e) => e.kind)).toEqual(
      committed ? ['preview', 'preview', 'events'] : ['events', 'preview', 'preview']
    );
    expect(command.mock.calls[0]?.[1].query).toEqual({ from: 'head', previewSeq: '0' });
  }
);
it('keeps the cursor and grant while shrinking a rejected page, then reuses the smaller limit', async () => {
  const api = createRemoteSessionApi(target);
  const page = { items: [{ itemId: 'saved' }], through: 15, hasMore: true };
  command.mockImplementation(async (_endpoint, request) => {
    if (Number(request.query.limit) > 5) throw new ApiError(413, 'page too large');
    return { status: 200, body: page };
  });
  for (const after of [10, 15])
    expect(await api.getSessionItems(target.sessionId, { after, limit: 20 })).toEqual(page);
  expect(command.mock.calls.map(([, req]) => [req.query.after, req.query.limit])).toEqual([
    ['10', '20'],
    ['10', '10'],
    ['10', '5'],
    ['15', '5']
  ]);
  expect(
    command.mock.calls.every(
      ([, req]) => req.pairingId === target.pairingId && req.grantId === target.grantId
    )
  ).toBe(true);
});

it('reassembles a single authorized row and stops when a subsequent fragment loses access', async () => {
  const api = createRemoteSessionApi(target);
  const page = {
    items: [{ itemId: 'long', payload: { text: '会话'.repeat(40000) } }],
    through: 20
  };
  let revoked = false;
  command.mockImplementation(async (_endpoint, req) => {
    if (!req.readFragment) return { status: 413, body: { code: 'peer_response_too_large' } };
    if (revoked && req.readFragment.offset > 0) throw new ApiError(403, '授权已撤销');
    return fragmentPeerSessionRead(req.readFragment, { status: 200, body: page });
  });
  expect(await api.getSessionItems(target.sessionId, { after: 10, limit: 1 })).toEqual(page);
  revoked = true;
  await expect(
    api.getSessionItems(target.sessionId, { after: 10, limit: 1 })
  ).rejects.toMatchObject({ status: 403 });
});

it('explains legacy size limits and never replays a remote command after a 413', async () => {
  const api = createRemoteSessionApi(target);
  command.mockImplementation(async (_endpoint, req) => {
    if (req.readFragment) throw new ApiError(400, 'invalid', { code: 'peer_request_invalid' });
    throw new ApiError(413, 'too large');
  });
  await expect(api.getSessionItems(target.sessionId, { limit: 1 })).rejects.toMatchObject({
    status: 413,
    message: expect.stringContaining('读取上限')
  });
  command.mockClear();
  await expect(api.createSessionDraft()).rejects.toMatchObject({ status: 413 });
  expect(command).toHaveBeenCalledTimes(1);
});

it('bounds a tunneled read even when the native transport never completes', async () => {
  vi.useFakeTimers();
  try {
    command.mockImplementation(() => new Promise(() => {}));
    const failed = expect(
      createRemoteSessionApi(target).getSessionDetail(target.sessionId)
    ).rejects.toMatchObject({ status: 408 });
    const signal = command.mock.calls[0]![2].signal;
    await vi.advanceTimersByTimeAsync(30_001);
    await failed;
    expect(signal.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
it('keeps sustained preview polling below the peer request budget', async () => {
  vi.useFakeTimers();
  const abort = new AbortController();
  try {
    command.mockResolvedValue({
      status: 200,
      body: {
        events: [],
        cursor: 'cursor-1',
        resyncRequired: false,
        policyRevision: 1,
        previews: [],
        nextPreviewSeq: 0,
        previewPending: true,
        previewsTruncated: false
      }
    });
    const running = createRemoteSessionApi(target).streamSessionEvents(
      target.sessionId,
      undefined,
      { onEnvelope: vi.fn() },
      abort.signal
    );
    await vi.advanceTimersByTimeAsync(60_000);
    abort.abort();
    await running;
    // Leaves at least half of 180 requests/minute for snapshots and actions.
    expect(command.mock.calls.length).toBeGreaterThan(60);
    expect(command.mock.calls.length).toBeLessThanOrEqual(90);
  } finally {
    abort.abort();
    vi.useRealTimers();
  }
});
it('does not share drafts across devices or send task-wide approvals', async () => {
  expect(remoteSessionKey(target)).not.toBe(
    remoteSessionKey({ ...target, deviceId: '019a1234-0000-7000-8000-000000000005' })
  );
  expect(remoteSessionKey(target)).not.toBe(
    remoteSessionKey({ ...target, grantId: '019a1234-0000-7000-8000-000000000006' })
  );
  const api = createRemoteSessionApi(target);
  await expect(
    api.decideRunApproval('run', 'call', { requestDigest: 'digest', decision: 'task' })
  ).rejects.toMatchObject({ status: 403 });
  expect(command).not.toHaveBeenCalled();
});

it('answers questions through the exact remote session and keeps resource owners authoritative', async () => {
  command.mockResolvedValue({
    status: 200,
    body: { outcome: 'answered', questionId: 'question', followUpInputId: null }
  });
  const api = createRemoteSessionApi(target);
  await api.answerSessionQuestion(target.sessionId, 'question', { answer: 'yes', followUp: false });
  expect(command.mock.calls[0]?.[1]).toMatchObject({
    targetDeviceId: target.deviceId,
    grantId: target.grantId,
    sessionId: target.sessionId,
    path: `/api/v1/genui/sessions/${target.sessionId}/questions/question/answers`,
    body: { answer: 'yes', followUp: false }
  });
  await api.answerSessionQuestions(target.sessionId, [{ questionId: 'question', answer: 'yes' }]);
  expect(command.mock.calls[1]?.[1]).toMatchObject({
    path: `/api/v1/genui/sessions/${target.sessionId}/questions/answers`,
    body: { answers: [{ questionId: 'question', answer: 'yes' }] }
  });
});

it('refuses remote connection choices without falling back to the local authority', async () => {
  const api = createRemoteSessionApi(target);
  await expect(api.getSessionConnectionRequests(target.sessionId)).rejects.toMatchObject({
    status: 403
  });
  await expect(
    api.respondConnectionRequest('run', 'request', {
      requestDigest: 'sha256:' + 'a'.repeat(64),
      expectedRevision: 1,
      response: { kind: 'dismissed' }
    })
  ).rejects.toMatchObject({ status: 403 });
  expect(command).not.toHaveBeenCalled();
});

it('reads a delivered markdown file from the bound device in verified byte ranges', async () => {
  const bytes = Buffer.from('# 电脑端设计稿\n' + '手机可回读。'.repeat(2600), 'utf8');
  const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const api = createRemoteSessionApi(target);
  const offsets: number[] = [];
  command.mockImplementation(async (_path, request) => {
    expect(request).toMatchObject({
      sessionId: target.sessionId,
      pairingId: target.pairingId,
      grantId: target.grantId,
      targetDeviceId: target.deviceId,
      method: 'GET'
    });
    const offset = Number(request.query.offset);
    offsets.push(offset);
    expect(request.query).toEqual({
      resourceId: 'artifact-file',
      versionRef: 'rev-3',
      offset: String(offset)
    });
    return {
      status: 200,
      body: {
        digest,
        total: bytes.length,
        offset,
        mediaType: 'text/markdown',
        data: bytes.subarray(offset, offset + 32768).toString('base64')
      }
    };
  });
  expect(await api.readSessionResourceText(target.sessionId, 'artifact-file', 'rev-3')).toBe(
    bytes.toString('utf8')
  );
  expect(offsets).toEqual([0, 32768]);
  command.mockResolvedValue({
    status: 200,
    body: {
      offset: 0,
      total: 1,
      digest,
      data: 'YQ==',
      mediaType: 'text/markdown'
    }
  });
  await expect(
    api.readSessionResourceText(target.sessionId, 'artifact-file', 'rev-3')
  ).rejects.toThrow('校验失败');
});

it('previews a 12 MiB presentation and a 3 MiB UTF-16 text from the selected device', async () => {
  const api = createRemoteSessionApi(target);
  const serve = (bytes: Buffer, name: string, mediaType: string) => {
    const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    command.mockImplementation(async (_path, request) => {
      const offset = Number(request.query.offset);
      return {
        status: 200,
        body: {
          name,
          mediaType,
          offset,
          total: bytes.length,
          digest,
          data: bytes.subarray(offset, offset + PEER_RESOURCE_CHUNK_BYTES).toString('base64')
        }
      };
    });
  };
  const pptx = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  serve(Buffer.alloc(12 * 1024 * 1024, 7), 'review.pptx', pptx);
  const presentation = await api.readSessionResourceBlob(target.sessionId, 'slides', 'v1', pptx);
  expect(presentation.type).toBe(pptx);
  expect(presentation.size).toBe(12 * 1024 * 1024);

  const note = '设'.repeat(1536 * 1024);
  serve(Buffer.from('\ufeff' + note, 'utf16le'), 'note.md', 'text/markdown');
  expect(await api.readSessionResourceText(target.sessionId, 'note', 'v3')).toBe(note);
});

it.each([
  ['report.pdf', 'application/pdf', 30, 'blob'],
  ['diagram.svg', 'image/svg+xml', 4, 'blob'],
  ['notes.md', 'text/markdown', 4, 'text']
])(
  'stops after the first chunk for a %s exceeding its preview limit',
  async (name, mediaType, limit, mode) => {
    const api = createRemoteSessionApi(target);
    command.mockResolvedValue({
      status: 200,
      body: {
        name,
        mediaType,
        total: Number(limit) * 1024 * 1024 + 1,
        offset: 0,
        digest: 'sha256:' + '0'.repeat(64),
        data: Buffer.alloc(PEER_RESOURCE_CHUNK_BYTES).toString('base64')
      }
    });
    const read =
      mode === 'text'
        ? api.readSessionResourceText(target.sessionId, 'file', 'v1')
        : api.readSessionResourceBlob(target.sessionId, 'file', 'v1', String(mediaType));
    await expect(read).rejects.toThrow('文件超过当前预览大小限制');
    expect(command).toHaveBeenCalledTimes(1);
  }
);

it('keeps the delivery directory, descriptions, and a revoked file in the remote session scope', async () => {
  const api = createRemoteSessionApi(target);
  command
    .mockResolvedValueOnce({ status: 200, body: { links: [] } })
    .mockResolvedValueOnce({ status: 403, body: { error: { message: '此文件已撤销' } } });
  await expect(api.listSessionDeliveries(target.sessionId)).resolves.toEqual({ links: [] });
  expect(command.mock.calls[0]?.[1]).toMatchObject({
    method: 'GET',
    targetDeviceId: target.deviceId,
    path: `/api/v1/sessions/${target.sessionId}/resource-links`,
    query: { relation: 'artifact_delivery', activeOnly: 'true' }
  });
  await expect(
    api.describeSessionResource(target.sessionId, 'artifact-file', 'rev-3')
  ).rejects.toMatchObject({ status: 403 });
  expect(command).toHaveBeenCalledTimes(2);
});

it('limits remote actions to the live selected session and preserves independent approval grants', () => {
  const snapshot = {
    session: {
      id: target.sessionId,
      remoteAccess: {
        deviceId: target.deviceId,
        actions: ['read', 'approval.respond'] as ('read' | 'approval.respond')[]
      }
    },
    status: 'ready' as const,
    connection: 'live' as const,
    needsResync: false
  };
  expect(liveRemoteActions(target, snapshot)).toEqual(['read', 'approval.respond']);
  expect(liveRemoteActions(target, { ...snapshot, error: '设备会话读取失败' })).toEqual([]);
  for (const connection of ['connecting', 'reconnecting', 'offline', 'revoked'] as const)
    expect(liveRemoteActions(target, { ...snapshot, connection })).toEqual([]);
  expect(liveRemoteActions(target, { ...snapshot, needsResync: true })).toEqual([]);
  expect(liveRemoteActions({ ...target, deviceId: target.pairingId }, snapshot)).toEqual([]);
  expect(liveRemoteActions({ ...target, sessionId: target.grantId }, snapshot)).toEqual([]);
});

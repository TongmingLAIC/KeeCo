import { hostPluginBinding, setHostPluginEnabled } from './helpers/host-plugin.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('guards stopped-capture publication and persisted unbound audio reads through original attachment APIs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'meeting-audio-')),
    key = randomBytes(32);
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'meeting_audio_test'
    },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' }
  });
  const options = {
    admissionRuns: true,
    userTerminalHome: join(root, 'home'),
    hostKey: {
      id: 'isolated',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  let host = await startPersonalLocal(config, options);
  try {
    const owner = (await host.owners.current())!,
      sessionId = newEntityId();
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'test' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `meeting_audio_test=${boot.token}`
    };
    const get = (url: string) => host.app.inject({ url, headers });
    const post = (url: string, payload: object) =>
      host.app.inject({ method: 'POST', url, headers, payload });
    const ready = (await hostPluginBinding(host, 'meeting'))!;
    await host.runtime.context.personalLocalSessions.store.createSession({
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      sessionId,
      ownerType: 'human',
      ownerId: owner.userId,
      title: '音频协议测试',
      now: new Date()
    });
    const path = `/api/v1/sessions/${sessionId}/meeting`;
    const started = (await post(path, { action: 'start' })).json().meeting;
    expect((await post(path, { action: 'state', status: 'ended', durationMs: 1 })).statusCode).toBe(
      200
    );
    const upload = async (captureId?: string) => {
      const form = new FormData();
      form.append('file', new File(['audio fixture bytes'], 'record.webm', { type: 'audio/webm' }));
      const body = new Response(form);
      return host.app.inject({
        method: 'POST',
        url:
          '/api/self/v1/agent-attachments' +
          (captureId ? `?meetingSessionId=${sessionId}&meetingCaptureId=${captureId}` : ''),
        headers: { ...headers, 'content-type': body.headers.get('content-type')! },
        payload: Buffer.from(await body.arrayBuffer())
      });
    };
    expect((await upload(newEntityId())).statusCode).toBe(403);
    await setHostPluginEnabled(host, ready.installationId, false);
    expect((await upload(started.captureId)).statusCode).toBe(503);
    await setHostPluginEnabled(host, ready.installationId, true);
    const saved = await upload(started.captureId);
    expect(saved.statusCode, saved.body).toBe(201);
    const id = saved.json().id;
    const ordinary = await upload();
    expect(ordinary.statusCode).toBe(201);
    await setHostPluginEnabled(host, ready.installationId, false);
    expect((await get(`/api/self/v1/agent-attachments/detail?attachmentId=${id}`)).statusCode).toBe(
      503
    );
    expect(
      (await get(`/api/self/v1/agent-attachments/download?attachmentId=${id}`)).statusCode
    ).toBe(503);
    expect(
      (await get(`/api/self/v1/agent-attachments/detail?attachmentId=${ordinary.json().id}`))
        .statusCode
    ).toBe(200);
    await host.close();
    host = await startPersonalLocal(config, options);

    expect((await get(`/api/self/v1/agent-attachments/detail?attachmentId=${id}`)).statusCode).toBe(
      503
    );
    await setHostPluginEnabled(host, ready.installationId, true);
    expect((await get(`/api/self/v1/agent-attachments/detail?attachmentId=${id}`)).statusCode).toBe(
      200
    );
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

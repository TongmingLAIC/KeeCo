import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { hostPluginBinding, setHostPluginEnabled } from './helpers/host-plugin.js';

it.each(['desktop', 'mobile'] as const)(
  'prepares the original meeting on Node %s and enforces persisted application policy',
  async (hostProfile) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-meeting-app-')),
      key = randomBytes(32);
    const config = configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_meeting'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    });
    const options = {
      hostProfile,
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
      const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
      const headers = {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: `isolated_meeting=${boot.token}`
      };
      const get = (url: string) => host.app.inject({ url, headers });
      const post = (url: string, payload: object) =>
        host.app.inject({ method: 'POST', url, headers, payload });
      const first = await get('/api/v1/meetings');
      expect(first.statusCode, first.body).toBe(200);
      const item = await hostPluginBinding(host, 'meeting');
      const path = `/api/v1/plugins/installations/${item.installationId}/permissions`;
      const permissions = await get(path);
      expect(permissions.statusCode, permissions.body).toBe(200);
      expect(
        permissions
          .json()
          .capabilities.map((row: { id: string }) => row.id)
          .sort()
      ).toEqual(['meeting.capture', 'meeting.organize', 'meeting.read', 'meeting.research']);
      await expect.poll(async () => (await get('/api/v1/meetings')).statusCode).toBe(200);
      const owner = (await host.owners.current())!,
        sessionId = newEntityId();
      await host.runtime.context.personalLocalSessions.store.createSession({
        tenantId: owner.tenantId,
        workspaceId: 'personal',
        sessionId,
        ownerType: 'human',
        ownerId: owner.userId,
        title: '隔离会议',
        now: new Date()
      });
      const meetingPath = `/api/v1/sessions/${sessionId}/meeting`;
      expect((await post(meetingPath, { action: 'start' })).statusCode).toBe(200);
      expect(
        (
          await post(meetingPath, {
            action: 'append',
            position: 1,
            elapsedMs: 12,
            text: '隔离会议内容'
          })
        ).statusCode
      ).toBe(200);
      // Seed a saved digest for human-command admission. No inference is involved.
      await host.runtime.context.meeting.update(
        { tenantId: owner.tenantId, userId: owner.userId, ownerId: owner.ownerId },
        sessionId,
        {
          expectedRevision: 0,
          through: 1,
          digest: {
            overview: [],
            notes: [],
            decisions: [],
            questions: [],
            actions: [{ text: '核对隔离会议内容', owner: '待确认', due: '待确认', sources: [1] }]
          }
        },
        { runId: newEntityId(), callId: newEntityId(), modelId: 'stored-digest-fixture' }
      );
      const fromMeeting = {
        sessionId,
        meetingId: (await get(meetingPath)).json().meeting.id,
        revision: 1,
        index: 0
      };
      const todoPath = '/api/v1/personal-todos';
      const todo = await post(todoPath, { fromMeeting });
      expect(todo.statusCode, todo.body).toBe(200);
      expect((await post(todoPath, { fromMeeting })).json().todo.id).toBe(todo.json().todo.id);
      const todoItem = await hostPluginBinding(host, 'todos');
      await setHostPluginEnabled(host, todoItem.installationId, false);
      expect((await post(todoPath, { fromMeeting })).statusCode).toBe(409);
      await setHostPluginEnabled(host, todoItem.installationId, true);
      await setHostPluginEnabled(host, item.installationId, false);
      expect(
        (
          await post(meetingPath, {
            action: 'append',
            position: 2,
            elapsedMs: 15,
            text: '不可写入'
          })
        ).statusCode
      ).toBe(503);
      expect((await post(todoPath, { fromMeeting })).statusCode).toBe(503);
      expect((await get(todoPath)).json().todos).toHaveLength(1);
      expect((await get('/api/v1/meetings')).statusCode).toBe(503);
      expect((await get(meetingPath)).statusCode).toBe(503);
      await host.close();
      host = await startPersonalLocal(config, options);
      const deniedAfterRestart = await get('/api/v1/meetings');
      // Startup may still be preparing the current host incarnation. A public
      // unavailable response must stay distinct from an internal error.
      expect([403, 409, 503], deniedAfterRestart.body).toContain(deniedAfterRestart.statusCode);
      await expect.poll(async () => (await get('/api/v1/meetings')).statusCode).toBe(503);
      await setHostPluginEnabled(host, item.installationId, true);
      await expect.poll(async () => (await get(meetingPath)).statusCode).toBe(200);
      expect((await get(meetingPath)).json().meeting.sources[0].text).toBe('隔离会议内容');
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000
);

import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('keeps the builtin agenda project and manual event in native ownership across retries, rename, restart and archive', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-agenda-project-'));
  const key = randomBytes(32);
  let runtime: PersonalLocalRuntime | undefined;
  let headers: Record<string, string> = {};
  const launches: string[] = [];
  const boot = async () => {
    runtime = await startPersonalLocal(
      configSchema.parse({
        calendarConnections: { outlook: { clientId: '11111111-2222-4333-8444-555555555555' } },
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'isolated_agenda_project'
        },
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        logging: { level: 'silent' }
      }),
      {
        admissionRuns: true,
        userTerminalHome: join(root, 'home'),
        hostKey: {
          id: 'isolated-agenda-key',
          state: async () => 'available',
          current: async () => ({ keyId: 'isolated-agenda-key', key }),
          historical: async () => null,
          close: async () => {},
          openMeetingUrl: async (url) => {
            launches.push(url);
          }
        }
      }
    );
    const bootstrap = await runtime.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-agenda'
    });
    headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_agenda_project=${bootstrap.token}`
    };
  };
  const get = (url: string) => runtime!.app.inject({ url, headers });
  const post = (url: string, payload: object) =>
    runtime!.app.inject({ method: 'POST', url, headers, payload });
  const command = (payload: object) => post('/api/v1/meeting-agenda', payload);
  try {
    await boot();
    // Full strict Cordis composition must resolve both peer dependencies before agenda starts.
    expect(runtime!.runtime.context.peerConnections.service).toBeDefined();
    expect(runtime!.runtime.context.deviceDiscovery.service).toBeDefined();
    await expect.poll(async () => (await get('/api/v1/meeting-agenda')).statusCode).toBe(200);
    expect((await command({ action: 'discover-calendars' })).statusCode).toBe(503);
    expect(
      (await command({ action: 'create-source', provider: 'feishu', label: '日历' })).statusCode
    ).toBe(503);
    expect((await command({ action: 'connect-calendars', calendars: [] })).statusCode).toBe(400);
    expect((await get('/api/v1/meeting-agenda/system-calendars')).statusCode).toBe(404);
    expect(
      (
        await runtime!.app.inject({
          method: 'POST',
          url: '/api/v1/meeting-agenda',
          headers: { ...headers, origin: 'https://untrusted.invalid' },
          payload: { action: 'open-project' }
        })
      ).statusCode
    ).toBe(403);
    const feishu = await get('/api/v1/connectors/feishu');
    expect(feishu.statusCode, feishu.body).toBe(200);
    expect(feishu.json()).toMatchObject({ configured: false, phase: 'idle', connections: [] });
    expect((await get('/api/v1/meeting-agenda/project')).json()).toEqual({ projectId: null });
    const unrelated = await post('/api/v1/projects', {
      name: '日程',
      description: '',
      commandKey: 'user-created-project'
    });
    expect(unrelated.statusCode).toBe(200);
    const opened = await Promise.all(
      Array.from({ length: 4 }, () => command({ action: 'open-project' }))
    );
    for (const response of opened) expect(response.statusCode, response.body).toBe(200);
    const projectId = opened[0]!.json().projectId;
    expect(new Set(opened.map((response) => response.json().projectId)).size).toBe(1);
    expect(projectId).not.toBe(unrelated.json().project.id);
    expect(projectId).toMatch(/^[0-9a-f-]{14}7[0-9a-f-]{21}$/);
    const created = await command({
      action: 'create-personal-event',
      commandKey: 'project-event',
      event: {
        title: '方案评审',
        startsAt: '2026-12-01T10:00:00+08:00',
        endsAt: '2026-12-01T11:00:00+08:00'
      }
    });
    expect(created.statusCode, created.body).toBe(200);
    const eventId = created.json().event.id;
    expect((await command({ action: 'prepare-meeting', eventId })).statusCode).toBe(503);
    expect((await get(`/api/v1/projects/${projectId}/sessions`)).json().sessions).toEqual([]);
    const project = (await get(`/api/v1/projects/${projectId}`)).json().project;
    const rename = await post(`/api/v1/projects/${projectId}/update`, {
      expectedRevision: project.revision,
      name: '我的日程',
      description: '',
      lifecycle: 'active'
    });
    expect(rename.statusCode, rename.body).toBe(200);
    await runtime!.close();
    runtime = undefined;
    await boot();
    expect((await command({ action: 'open-project' })).json().projectId).toBe(projectId);
    expect((await get('/api/v1/meeting-agenda')).json().events[0].id).toBe(eventId);
    expect((await get(`/api/v1/projects/${projectId}`)).json().project.name).toBe('我的日程');
    expect(launches).toEqual([]);
    const current = (await get(`/api/v1/projects/${projectId}`)).json().project;
    expect(
      (
        await post(`/api/v1/projects/${projectId}/update`, {
          expectedRevision: current.revision,
          name: current.name,
          description: '',
          lifecycle: 'archived'
        })
      ).statusCode
    ).toBe(200);
    expect((await command({ action: 'open-project' })).statusCode).toBe(409);
    expect((await command({ action: 'prepare-meeting', eventId })).statusCode).toBe(503);
    expect(launches).toHaveLength(0);
  } finally {
    await runtime?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

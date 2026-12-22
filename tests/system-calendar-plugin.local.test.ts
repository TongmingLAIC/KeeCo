import { hostPluginBinding, setHostPluginEnabled } from './helpers/host-plugin.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import type { SystemCalendarPort, SystemCalendarReply } from '@keeco/contracts';
import { startPersonalLocal } from '../apps/api/src/local-entry.js';

// Real HTTP, owner, policy and installation storage; deterministic native protocol
// exercises control boundaries, not macOS authorization or actual calendar data.
it('requires an installed OS adapter, explicit domain permission and live OS authorization', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-os-calendar-'));
  const key = randomBytes(32);
  let permission: SystemCalendarReply['permission'] = 'unavailable';
  let prompts = 0,
    reads = 0;
  let revokeDuringRead = false;
  const port: SystemCalendarPort = async (request) => {
    if (request.action === 'authorize') {
      prompts++;
      permission = 'granted';
    }
    if (request.action === 'list' && permission === 'granted')
      return {
        permission,
        calendars: [{ id: 'native-calendar', title: 'Native calendar', account: 'Local' }]
      };
    if (request.action === 'read' && permission === 'granted') {
      reads++;
      if (revokeDuringRead) permission = 'denied';
      return { permission: 'granted', events: [] };
    }
    return { permission };
  };
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await startPersonalLocal(
      configSchema.parse({
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'isolated_os_calendar'
        },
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
          close: async () => {},
          systemCalendar: port
        }
      }
    );
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_os_calendar=${boot.token}`
    };
    const get = (url: string) => host!.app.inject({ url, headers });
    const post = (url: string, payload: object) =>
      host!.app.inject({ method: 'POST', url, headers, payload });
    const install = await post('/api/v1/standard-plugins/builtins/calendar/install', {});
    expect(install.statusCode, install.body).toBe(200);
    const { id, controlVersion, observedState } = install.json();
    expect(observedState).toBe('installed_disabled');
    const base = `/api/v1/standard-plugins/installations/${id}`;
    expect(prompts).toBe(0);
    const invoke = (payload: object) =>
      post(`/api/v1/plugins/installations/${id}/system-calendar`, payload);
    const readBinding = async () =>
      (await get('/api/v1/ui-plugins'))
        .json()
        .bindings.find(
          (binding: { pluginKey: string }) => binding.pluginKey === 'keeco.system-calendar'
        );
    expect((await readBinding())?.active).not.toBe(true);
    if (process.platform !== 'darwin') {
      expect((await invoke({ action: 'authorize' })).statusCode).toBe(503);
      expect(prompts).toBe(0);
      return;
    }
    const { installationId: agendaId } = await hostPluginBinding(host, 'agenda');
    const enabled = await post(`${base}/enable`, { expectedControlVersion: controlVersion });
    expect(enabled.statusCode, enabled.body).toBe(200);
    expect(enabled.json().observedState).toBe('active');
    expect(await readBinding()).toMatchObject({
      active: true,
      version: '1.1.0',
      generation: expect.any(String)
    });
    expect((await invoke({ action: 'status' })).json()).toEqual({ permission: 'unavailable' });
    expect((await invoke({ action: 'list' })).json()).toEqual({
      error: { code: 'system_calendar_unavailable' }
    });
    expect(prompts).toBe(0);
    permission = 'not-determined';
    expect((await invoke({ action: 'status' })).json()).toEqual({ permission: 'not-determined' });
    const setPolicy = (mode: 'allow' | 'deny') =>
      setHostPluginEnabled(host!, agendaId, mode === 'allow');
    await setPolicy('deny');
    expect((await invoke({ action: 'authorize' })).statusCode).toBe(403);
    expect(prompts).toBe(0);
    await setPolicy('allow');
    expect((await invoke({ action: 'list' })).json()).toEqual({
      error: { code: 'system_calendar_not-determined' }
    });
    expect((await invoke({ action: 'authorize' })).json()).toEqual({ permission: 'granted' });
    expect(prompts).toBe(1);
    const list = await invoke({ action: 'list' });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().calendars).toHaveLength(1);
    const read = {
      action: 'read',
      calendarId: 'native-calendar',
      from: '2026-11-03T00:00:00.000Z',
      to: '2026-11-04T00:00:00.000Z'
    };
    expect((await invoke(read)).statusCode).toBe(200);
    revokeDuringRead = true;
    expect((await invoke(read)).json()).toEqual({ error: { code: 'system_calendar_denied' } });
    expect(reads).toBe(2);
    const installation = (await get(base)).json().installation;
    const disabled = await post(`${base}/disable`, {
      expectedControlVersion: installation.controlVersion
    });
    expect(disabled.statusCode, disabled.body).toBe(200);
    expect(await readBinding()).toMatchObject({ active: false, generation: null });
    expect((await invoke({ action: 'authorize' })).statusCode).toBe(503);
    expect(prompts).toBe(1);
    expect((await get(base)).json().installation.observedState).toBe('installed_disabled');
    // Native service loss does not prevent releasing an existing installation.
    permission = 'unavailable';
    const latest = (await get(base)).json().installation;
    const removed = await post(`${base}/revoke`, {
      expectedControlVersion: latest.controlVersion,
      reason: 'test cleanup'
    });
    expect(removed.statusCode, removed.body).toBe(200);
    expect((await get(base)).json().installation.observedState).toBe('tombstoned');
    expect(
      (
        await invoke({
          action: 'read',
          calendarId: 'native-calendar',
          from: read.from,
          to: read.to
        })
      ).statusCode
    ).not.toBe(200);
    expect(reads).toBe(2);
  } finally {
    try {
      await host?.app.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

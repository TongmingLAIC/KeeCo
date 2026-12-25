import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import type { SystemRecordAccess, SystemRecordsRequest } from '@keeco/contracts';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

// A real host, installation and policy. Only the desktop's answer is made up, so this does not
// establish what macOS itself grants or stores.
it('offers what the operating system keeps, and asks for access only on the person’s own request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-system-records-'));
  const key = randomBytes(32);
  let access: SystemRecordAccess = 'not-determined';
  const requests: SystemRecordsRequest[] = [];
  const host = await startPersonalLocal(
    configSchema.parse({
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_system_records'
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
        // A computer that keeps a calendar and reminders, but no contacts.
        systemRecordActions: async () => [
          'calendars.list',
          'events.list',
          'events.create',
          'reminders.create'
        ],
        systemRecords: async (request) => {
          requests.push(request);
          if (request.kind === 'run')
            return {
              status: 'written',
              record: {
                ref: 'r1',
                list: '提醒事项',
                title: '核对报告',
                notes: '',
                completed: false,
                priority: 'none',
                recurring: false
              }
            };
          if (request.kind === 'request') access = 'granted';
          return { status: 'access', access };
        }
      }
    }
  );
  try {
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const cookie = `isolated_system_records=${boot.token}`;
    const headers = { host: '127.0.0.1', origin: 'http://127.0.0.1', cookie };
    const get = (url: string) => host.app.inject({ url, headers });
    const post = (url: string, payload: object = {}, origin = headers.origin) =>
      host.app.inject({ method: 'POST', url, headers: { ...headers, origin }, payload });
    const url = '/api/v1/system-records/calendar/access';
    await expect.poll(async () => (await get(url)).statusCode, { timeout: 20_000 }).toBe(200);
    expect((await get(url)).json()).toEqual({ access: 'not-determined' });
    expect((await host.app.inject({ url, headers: { host: '127.0.0.1' } })).statusCode).toBe(401);
    expect((await post(url, {}, 'https://elsewhere.test')).statusCode).toBe(403);
    expect(requests.some(({ kind }) => kind === 'request')).toBe(false);
    expect((await post(url)).json()).toEqual({ access: 'granted' });

    const reminders = '/api/v1/system-records/reminders';
    const reminder = { title: '核对报告', dueOn: '2026-12-30' };
    expect((await post(reminders, reminder, 'https://elsewhere.test')).statusCode).toBe(403);
    expect((await post(reminders, { ...reminder, title: ' ' })).statusCode).toBe(400);
    expect(requests.some(({ kind }) => kind === 'run')).toBe(false);
    const written = await post(reminders, reminder);
    expect(written.statusCode, written.body).toBe(200);
    expect(written.json()).toMatchObject({ reminder: { title: '核对报告' } });
    expect(requests.at(-1)).toEqual({ kind: 'run', action: 'reminders.create', input: reminder });

    const offers = (await get('/api/v1/standard-plugins/packages')).json();
    const offered = (name: string) => JSON.stringify(offers).includes(`"@keeco/plugins/${name}"`);
    expect(offered('calendar')).toBe(true);
    expect(offered('desktop-contacts')).toBe(false);
    expect((await get('/api/v1/system-records/contacts/access')).statusCode).not.toBe(200);

    const installed = (await get('/api/v1/standard-plugins/installations'))
      .json()
      .find(
        (row: { revision: { packageKey: string } }) =>
          row.revision.packageKey === '@keeco/plugins/calendar'
      ).installation;
    expect(installed.observedState).toBe('active');
    const disabled = await post(`/api/v1/standard-plugins/installations/${installed.id}/disable`, {
      expectedControlVersion: installed.controlVersion
    });
    expect(disabled.statusCode, disabled.body).toBe(200);
    const count = requests.length;
    expect((await get(url)).statusCode).not.toBe(200);
    expect((await post(url)).statusCode).not.toBe(200);
    expect(requests).toHaveLength(count);
  } finally {
    await host.app.close();
    await rm(root, { recursive: true, force: true });
  }
});

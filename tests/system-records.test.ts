import { newEntityId } from '@keeco/ids';
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  SystemRecordAction,
  SystemRecordsReply,
  SystemRecordsRequest
} from '@keeco/contracts';
import { systemRecordActions } from '@keeco/contracts';
import type { KernelTool, ShippedPlugin } from '@keeco/plugin-platform/kernel';
import { release as calendar } from '@keeco/plugins/calendar';
import { release as reminders } from '@keeco/plugins/desktop-reminders';
import { SqliteDatabase } from '@keeco/storage';
import { HostKeyProvider } from '../apps/api/src/host-key-provider.js';
import { contactFile, eventFile } from '../apps/desktop/src/system-record-files.js';
import { createSystemRecords, fitPage } from '../apps/desktop/src/system-records.js';
import { openKernelHost, ownerPrincipal } from './helpers/kernel-host.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
const folder = async () => {
  const path = await mkdtemp(join(tmpdir(), 'keeco-system-records-'));
  cleanups.push(() => rm(path, { recursive: true, force: true }));
  return path;
};

const event = (index: number, notes = '') => ({
  ref: `event-${index}`,
  title: `例会 ${index}`,
  startsAt: '2026-12-25T01:00:00.000Z',
  endsAt: '2026-12-25T02:00:00.000Z',
  allDay: false,
  calendar: '工作',
  recurring: false,
  location: '',
  notes
});
const reminder = {
  ref: 'reminder-1',
  title: '交周报',
  completed: false,
  list: '工作',
  notes: '',
  priority: 'none',
  recurring: false
};
const period = { startAt: '2026-12-25T00:00:00+08:00', endAt: '2026-12-26T00:00:00+08:00' };

it('refuses offsets outside the native page range', () => {
  for (const cursor of ['-1', '1.2', '9223372036854775807']) {
    expect(systemRecordActions['contacts.list'].safeParse({ cursor }).success).toBe(false);
    expect(systemRecordActions['events.list'].safeParse({ ...period, cursor }).success).toBe(false);
  }
});

it('cuts a page to one control line and continues it by cursor', () => {
  const records = Array.from({ length: 30 }, (_, index) => event(index, '中'.repeat(1500)));
  const request = (cursor?: string): SystemRecordsRequest => ({
    kind: 'run',
    action: 'events.list',
    input: { ...period, ...(cursor ? { cursor } : {}) }
  });
  const first = fitPage(request('5'), { status: 'records', records });
  if (first.status !== 'records') throw new Error('expected a page');
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(64 * 1024);
  expect(first.records.length).toBeGreaterThan(0);
  expect(first.cursor).toBe(String(5 + first.records.length));
  const small: SystemRecordsReply = { status: 'records', records: records.slice(0, 2) };
  expect(fitPage(request(), small)).toBe(small);
});

it('writes an event and a card that other applications import', () => {
  const ics = eventFile(
    {
      title: '评审；方案,第二版',
      notes: '第一行\n第二行',
      ...period,
      allDay: true,
      alertMinutesBefore: 10
    },
    { uid: 'one', now: new Date('2026-12-24T00:00:00.000Z') }
  );
  expect(ics).toContain('DTSTART;VALUE=DATE:20261225\r\nDTEND;VALUE=DATE:20261226\r\n');
  expect(ics).toContain('SUMMARY:评审；方案\\,第二版\r\n');
  expect(ics).toContain('DESCRIPTION:第一行\\n第二行\r\n');
  expect(ics).toContain('TRIGGER:-PT10M\r\n');
  const long = eventFile({ title: '长'.repeat(80), ...period }, { uid: 'two', now: new Date(0) });
  for (const line of long.split('\r\n')) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
  expect(long.replaceAll('\r\n ', '')).toContain('长'.repeat(80));
  // A line break in a field must not add a property of its own.
  expect(contactFile({ name: '张伟\r\nTEL:1', phoneNumbers: ['10086'] })).toBe(
    'BEGIN:VCARD\r\nVERSION:3.0\r\nN:;张伟\\nTEL:1;;;\r\nFN:张伟\\nTEL:1\r\nTEL;TYPE=CELL:10086\r\nEND:VCARD\r\n'
  );
});

it.each(['win32', 'linux'])(
  'opens a filled-in event on %s and removes rejected cards',
  async (platform) => {
    const temporary = await folder();
    const opened: string[] = [];
    const records = createSystemRecords({
      platform,
      executable: join(temporary, 'absent'),
      temporary,
      open: async (path) => {
        opened.push(await readFile(path, 'utf8'));
        return path.endsWith('.vcf') ? 'no handler' : '';
      }
    });
    cleanups.push(() => records.dispose());
    expect(records.actions).toEqual(['events.open', 'contacts.open']);
    const eventUid = newEntityId();
    expect(
      await records.run({
        kind: 'run',
        action: 'events.open',
        eventUid,
        input: { title: '评审', ...period }
      })
    ).toEqual({ status: 'opened' });
    expect(opened[0]).toContain('SUMMARY:评审');
    expect(opened[0]).toContain('UID:' + eventUid + '\r\n');
    expect(
      await records.run({
        kind: 'run',
        action: 'contacts.open',
        input: { name: '联系人', phoneNumbers: ['123'] }
      })
    ).toEqual({ status: 'refused', reason: 'unavailable' });
    expect(opened[1]).toContain('FN:联系人');
    expect(await readdir(temporary)).toHaveLength(1);
    expect(await records.run({ kind: 'run', action: 'events.list', input: period })).toEqual({
      status: 'refused',
      reason: 'unavailable'
    });
    expect(await records.run({ kind: 'request', domain: 'calendar' })).toEqual({
      status: 'access',
      access: 'unavailable'
    });
    records.dispose();
    expect(await readdir(temporary)).toEqual([]);
  }
);

it.skipIf(process.platform === 'win32')(
  'runs the helper once per operation and never reports a lost write as done',
  async () => {
    const temporary = await folder();
    const executable = join(temporary, 'helper');
    // Stands in for the helper's protocol. It answers reads and dies on a write.
    await writeFile(
      executable,
      `#!${process.execPath}\nlet text = '';\nprocess.stdin.on('data', (chunk) => (text += chunk)).on('end', () => {
  const request = JSON.parse(text);
  if (request.kind !== 'run') return void process.stdout.write(JSON.stringify({ status: 'access', access: 'granted' }));
  if (request.action === 'events.list') return void process.stdout.write(JSON.stringify({ status: 'records', records: [${JSON.stringify(event(1))}] }));
  process.exit(1);
});\n`
    );
    await chmod(executable, 0o755);
    const records = createSystemRecords({
      platform: 'darwin',
      executable,
      temporary,
      open: async () => ''
    });
    cleanups.push(() => records.dispose());
    expect(records.actions).toContain('reminders.create');
    expect(records.actions).not.toContain('events.open');
    expect(await records.run({ kind: 'access', domain: 'calendar' })).toEqual({
      status: 'access',
      access: 'granted'
    });
    expect(await records.run({ kind: 'run', action: 'events.list', input: period })).toMatchObject({
      records: [{ ref: 'event-1' }]
    });
    expect(
      await records.run({
        kind: 'run',
        action: 'events.create',
        input: { title: '评审', ...period }
      })
    ).toEqual({ status: 'refused', reason: 'unverified' });
    await expect(records.run({ kind: 'run', action: 'reminders.list', input: {} })).rejects.toThrow(
      'system_records_failed'
    );
  }
);

it('reads what an older host offers as nothing and waits for a prompt on its own channel', async () => {
  const transport = { request: vi.fn(async () => ({})), close: vi.fn(async () => {}) };
  const own = {
    request: vi.fn(async (): Promise<unknown> => ({ status: 'access', access: 'granted' })),
    close: vi.fn(async () => {})
  };
  const provider = new HostKeyProvider({ transport, projectTransport: () => own });
  expect(await provider.systemRecordActions()).toEqual([]);
  transport.request.mockResolvedValue({ systemRecords: ['events.list'] });
  expect(await provider.systemRecordActions()).toEqual(['events.list']);
  const request = { kind: 'request', domain: 'calendar' } as const;
  expect(await provider.systemRecords(request)).toEqual({ status: 'access', access: 'granted' });
  expect(own.request).toHaveBeenCalledWith('system.records', { request }, 185_000);
  own.request.mockResolvedValue({ status: 'opened' });
  await expect(provider.systemRecords(request)).rejects.toThrow();
  expect(own.close).toHaveBeenCalledTimes(2);
});

const owner = { ownerId: 'owner', tenantId: 'tenant', userId: 'user' };
/** The shipped plugin in a real composition. Only the desktop's answer is made up. */
async function serve(
  shipped: ShippedPlugin,
  actions: readonly SystemRecordAction[],
  answer: (request: SystemRecordsRequest) => SystemRecordsReply | Promise<SystemRecordsReply>
) {
  const requests: SystemRecordsRequest[] = [];
  const db = await SqliteDatabase.open(join(await folder(), 'host.sqlite'));
  cleanups.push(() => db.close());
  const host = await openKernelHost(db, {
    owner,
    shipped,
    offers: ['tools', 'routes', 'systemRecords'],
    admission: { admit: async (_request, work) => work({ id: 'owner', ...owner }) }
  });
  cleanups.push(() => host.close());
  const { kernel } = host;
  kernel.systemRecords.connect({
    actions,
    run: async (request) => (requests.push(request), answer(request))
  });
  await host.composition.mount({ name: shipped.packageKey, ...shipped.module! });
  const tools = new Map<string, KernelTool>();
  kernel.tools.connect({
    registerOwnedContributions: (added) => added.forEach((tool) => tools.set(tool.id, tool)),
    principalOf: async () => ownerPrincipal(owner),
    proved: async () => ({ principal: ownerPrincipal(owner), origin: 'agent' })
  });
  const call = (id: string, input: Record<string, unknown>, signal?: AbortSignal) =>
    tools.get(id)!.run(input, { id: 'run' } as never, signal, {
      callId: 'one',
      native: { runId: 'run', callId: 'tool:one' } as never
    });
  return { kernel, requests, tools, call };
}

it('lists only the tools this computer serves', async () => {
  const mac = await serve(calendar, ['calendars.list', 'events.list', 'events.create'], () => ({
    status: 'refused',
    reason: 'unavailable'
  }));
  expect([...mac.tools.keys()]).toEqual([
    'os.calendars.list',
    'os.events.list',
    'os.events.create'
  ]);
  expect(mac.kernel.serves(calendar.packageKey)).toBe(true);
  const linux = await serve(reminders, ['events.open', 'contacts.open'], () => ({
    status: 'refused',
    reason: 'unavailable'
  }));
  expect([...linux.tools.keys()]).toEqual([]);
  expect(linux.kernel.serves(reminders.packageKey)).toBe(false);
});

it('lets the system ask for access once, on first use', async () => {
  let access: 'not-determined' | 'granted' | 'denied' = 'not-determined';
  let decision: 'granted' | 'denied' = 'granted';
  const { requests, call } = await serve(
    reminders,
    ['reminders.list', 'reminders.create'],
    (request) => {
      if (request.kind === 'request') access = decision;
      if (request.kind !== 'run') return { status: 'access', access };
      if (access !== 'granted') return { status: 'refused', reason: 'denied' };
      return request.action === 'reminders.list'
        ? { status: 'records', records: [reminder] }
        : { status: 'written', record: reminder };
    }
  );
  expect(await call('os.reminders.list', {})).toEqual({
    reminders: [{ ...reminder, dueAt: null, dueOn: null }]
  });
  const asked = () => requests.filter(({ kind }) => kind === 'request').length;
  expect(asked()).toBe(1);
  expect(await call('os.reminders.create', { title: '交周报' })).toMatchObject({
    reminder: { title: '交周报' }
  });
  expect(asked()).toBe(1);

  access = 'not-determined';
  decision = 'denied';
  await expect(call('os.reminders.list', {})).rejects.toMatchObject({
    code: 'denied',
    message: expect.stringContaining('系统设置')
  });
  expect(asked()).toBe(2);
  await expect(call('os.reminders.list', {})).rejects.toMatchObject({ code: 'denied' });
  expect(asked()).toBe(2);
});

it('does not prompt for permission if a run stops during the access check', async () => {
  const controller = new AbortController();
  const { requests, call } = await serve(reminders, ['reminders.list'], (request) => {
    if (request.kind === 'run') return { status: 'refused', reason: 'denied' };
    controller.abort();
    return { status: 'access', access: 'not-determined' };
  });
  await expect(call('os.reminders.list', {}, controller.signal)).rejects.toThrow();
  expect(requests.map(({ kind }) => kind)).toEqual(['run', 'access']);
});

it('tells a changed record and an unknown outcome apart', async () => {
  let answer: () => SystemRecordsReply = () => ({ status: 'refused', reason: 'changed' });
  const { call } = await serve(calendar, ['events.list', 'events.delete'], () => answer());
  const target = { event: { ref: 'event-1', title: '例会 1' } };
  await expect(call('os.events.delete', target)).rejects.toMatchObject({ code: 'conflict' });
  answer = () => {
    throw new Error('the channel closed');
  };
  await expect(call('os.events.delete', target)).rejects.toMatchObject({ code: 'outcome_unknown' });
  await expect(call('os.events.list', period)).rejects.toMatchObject({ code: 'unavailable' });
  answer = () => ({ status: 'written' });
  expect(await call('os.events.delete', target)).toMatchObject({ deleted: true, ref: 'event-1' });
});

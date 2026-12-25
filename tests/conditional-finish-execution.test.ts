import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { setLocalPluginAvailability } from './helpers/local-application-permissions.js';

type Call = [name: string, args: object];
type Wire = {
  messages: { role: string; content?: unknown; tool_call_id?: string }[];
  tools?: { function: { name: string; description: string; parameters: { properties: object } } }[];
};

it('ends a verified calendar or reminder change with the request that made it, and hands everything else back', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-conditional-finish-'));
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  let reply: (request: Wire, round: number) => string | Call[] = () => '好的';
  let requests: Wire[] = [];
  const wire = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!body.stream) {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '安排' }, finish_reason: 'stop' }]
        })
      );
      return;
    }
    requests.push(body);
    const answer = reply(body, requests.length);
    const calls = typeof answer === 'string' ? undefined : answer;
    const delta = calls
      ? {
          tool_calls: calls.map(([name, args], index) => ({
            index,
            id: `call-${randomBytes(6).toString('hex')}`,
            type: 'function',
            function: { name, arguments: JSON.stringify(args) }
          }))
        }
      : { content: answer };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [data, finish_reason] of [
      [delta, null],
      [{}, calls ? 'tool_calls' : 'stop']
    ])
      res.write(
        'data: ' + JSON.stringify({ choices: [{ index: 0, delta: data, finish_reason }] }) + '\n\n'
      );
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => wire.listen(0, '127.0.0.1', resolve));
  try {
    const key = randomBytes(32),
      origin = 'http://127.0.0.1';
    const day = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
    const at = (hour: number) =>
      new Date(`${day}T${String(hour).padStart(2, '0')}:00:00+08:00`).toISOString();
    const review = {
      ref: 'review',
      title: '方案评审',
      calendar: '工作',
      notes: '',
      location: '',
      allDay: false,
      recurring: false,
      startsAt: at(10),
      endsAt: at(11)
    };
    const reminder = {
      ref: 'report',
      title: '交周报',
      list: '工作',
      notes: '',
      priority: 'none',
      completed: false,
      recurring: false
    };
    host = await startPersonalLocal(
      configSchema.parse({
        personal: { dataRoot: root },
        artifacts: { directory: join(root, 'files') },
        logging: { level: 'silent' },
        identity: { mode: 'local-default', localOrigin: origin, cookieName: 'finish_test' }
      }),
      {
        admissionRuns: true,
        hostKey: {
          id: 'finish-test',
          state: async () => 'available',
          current: async () => ({ keyId: 'test', key }),
          historical: async () => null,
          close: async () => {},
          systemRecordActions: async () => [
            'events.list',
            'events.update',
            'reminders.list',
            'reminders.update'
          ],
          systemRecords: async (request) => {
            if (request.kind !== 'run') return { status: 'access', access: 'granted' };
            const { action, input } = request;
            if (action === 'events.list') return { status: 'records', records: [review] };
            if (action === 'events.update') {
              if (input['startAt'] === at(14)) return { status: 'refused', reason: 'changed' };
              review.startsAt = String(input['startAt']);
              review.endsAt = String(input['endAt']);
              return { status: 'written', record: review };
            }
            if (action === 'reminders.list') return { status: 'records', records: [reminder] };
            if (action !== 'reminders.update') throw new Error('unexpected write');
            if (input['priority']) reminder.priority = String(input['priority']);
            if (input['completed'] === true) reminder.completed = true;
            return { status: 'written', record: reminder };
          }
        }
      }
    );
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'finish-test' });
    const headers = { host: '127.0.0.1', origin, cookie: 'finish_test=' + boot.token };
    const api = async (url: string, payload?: object) => {
      const response = await host!.app.inject({
        url,
        method: payload ? 'POST' : 'GET',
        headers,
        ...(payload ? { payload } : {})
      });
      expect(response.statusCode, response.body.slice(0, 800)).toBeLessThan(300);
      return response.json();
    };
    await setLocalPluginAvailability(host, headers, boot.owner.ownerId, 'sessions', [
      'sessions.send'
    ]);
    await setLocalPluginAvailability(host, headers, boot.owner.ownerId, 'calendar', [
      'os.events.update'
    ]);
    await setLocalPluginAvailability(host, headers, boot.owner.ownerId, 'desktop-reminders', [
      'os.reminders.update'
    ]);
    const provider = await api('/api/v1/model-providers?scope=own', {
      providerKey: 'finish-test',
      name: 'finish-test',
      baseUrl: `http://127.0.0.1:${(wire.address() as { port: number }).port}/v1`,
      apiKey: 'fixture'
    });
    const model = await api('/api/v1/models?scope=own', {
      providerId: provider.data.id,
      modelId: 'finish-test',
      upstreamModelId: 'finish-test',
      name: 'finish-test',
      protocol: 'openai.chat'
    });
    await api('/api/self/v1/models/default', { defaultModelId: model.data.id });

    const db = host.runtime.context.sqliteDatabase;
    let sessionId: string | undefined;
    // A turn starts without tools, so its first request loads them and is not counted.
    const turn = async (text: string, names: string[], script: typeof reply) => {
      reply = (request, round) =>
        round === 1 ? [['tools_load', { names }]] : script(request, round - 1);
      requests = [];
      const draft = await api('/api/v1/session-drafts', {});
      const input = await api('/api/v1/session-inputs', {
        submissionToken: draft.submissionToken,
        kind: 'advance',
        ...(sessionId ? { sessionId } : {}),
        text,
        executionOptions: { approvalMode: 'full_access', taskMode: 'execute' }
      });
      const session = (sessionId = input.sessionId as string);
      await expect
        .poll(
          async () =>
            (
              await db.query(
                "SELECT status FROM agent_runs WHERE session_id=? AND status NOT IN ('succeeded','failed','canceled')",
                [session]
              )
            ).rows.length + Number(requests.length < 2),
          { timeout: 15000, interval: 40 }
        )
        .toBe(0);
      const run = (
        await db.query(
          'SELECT id,status,output,failure FROM agent_runs WHERE session_id=? ORDER BY created_at DESC LIMIT 1',
          [session]
        )
      ).rows[0]!;
      const items = JSON.stringify(
        (
          await db.query('SELECT payload FROM session_items WHERE session_id=? AND kind=?', [
            sessionId,
            'agent_message'
          ])
        ).rows
      );
      return { run, items, requests: requests.slice(1) };
    };
    const results = (request: Wire | undefined) =>
      (request?.messages ?? [])
        .filter(({ role }) => role === 'tool')
        .map(({ content }) => JSON.stringify(content));
    const finish = (summary: string, expected: object[] = []): Call => [
      'agent_finish',
      { status: 'completed', summary, ifVerified: { expect: expected } }
    ];
    const move = (hour: number): Call => [
      'os_events_update',
      { event: { ref: review.ref, title: review.title }, startAt: at(hour), endAt: at(hour + 1) }
    ];
    const calendar = ['os.events.list', 'os.events.update'];
    const later = move(11);
    const moved = await turn('方案评审推迟一小时', calendar, () => [
      later,
      finish('已把方案评审推迟一小时。', [{ field: 'event.endsAt', is: 'atMost', value: at(12) }])
    ]);
    expect(moved.requests, results(moved.requests.at(-1)).slice(-2).join()).toHaveLength(1);
    expect(moved.run).toMatchObject({ status: 'succeeded', output: '已把方案评审推迟一小时。' });
    expect(Date.parse(review.startsAt)).toBe(Date.parse(at(11)));
    const offered = moved.requests[0]!.tools!.map((tool) => tool.function);
    expect(
      offered.find(({ name }) => name === 'agent_finish')!.parameters.properties
    ).toHaveProperty('ifVerified');

    const conflicting = move(14);
    const refused = await turn('再推迟三小时', calendar, (_request, round) =>
      round === 1 ? [conflicting, finish('提前写好的答复')] : '日程已变更，没有修改。'
    );
    expect(refused.requests).toHaveLength(2);
    expect(results(refused.requests[1]).at(-1)).toContain('This finish was voided');
    expect(refused.run).toMatchObject({
      status: 'succeeded',
      output: '日程已变更，没有修改。'
    });
    expect(refused.items).not.toContain('提前写好的答复');
    expect(Date.parse(review.startsAt)).toBe(Date.parse(at(11)));

    const change = (fields: object): Call => [
      'os_reminders_update',
      { reminder: { ref: reminder.ref, title: reminder.title }, ...fields }
    ];
    const unmet = await turn('把周报的优先级调高', ['os.reminders.update'], (request, round) => {
      if (round === 1)
        return [
          change({ priority: 'high' }),
          finish('提前写好的答复', [{ field: 'reminder.completed', is: 'equal', value: true }])
        ];
      expect(results(request).at(-1)).toContain('reminder.completed is false');

      return '优先级已调高，还没有完成。';
    });
    expect(unmet.requests).toHaveLength(2);
    expect(unmet.run).toMatchObject({ output: '优先级已调高，还没有完成。' });

    const done = await turn('周报交了', ['os.reminders.update'], () => [
      change({ completed: true }),
      finish('已把交周报标为完成。')
    ]);
    expect(done.requests, results(done.requests.at(-1)).slice(-2).join()).toHaveLength(1);
    expect(done.run).toMatchObject({ status: 'succeeded', output: '已把交周报标为完成。' });
    expect(done.items).not.toContain('提前写好的答复');

    expect(reminder).toMatchObject({ priority: 'high', completed: true });
  } finally {
    await host?.close();
    await new Promise((resolve) => wire.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}, 120000);

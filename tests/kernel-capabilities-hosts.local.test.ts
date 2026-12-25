import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { openComposition } from '@keeco/plugin-platform/composition';
import { buildApp } from '../apps/api/src/app.js';
import { openWarmPersonalLocal } from './helpers/warm-personal-local.js';
import {
  noteContract,
  noteEntries,
  notePlugin,
  noteRoutes,
  saveNote
} from './fixtures/kernel-plugin.js';

type Wire = {
  messages: { role: string; content?: unknown }[];
  tools?: { function: { name: string } }[];
};

it('gives a plugin the running desktop host: its routes, tools and notifications', async () => {
  const requests: Wire[] = [];
  const model = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!body.stream) {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '笔记' }, finish_reason: 'stop' }]
        })
      );
      return;
    }
    requests.push(body);
    const call = [
      ['tools_load', { names: [saveNote] }],
      ['conformance_note_save', { text: '桌面笔记' }]
    ][requests.length - 1];
    const delta = call
      ? {
          tool_calls: [
            {
              index: 0,
              id: `call-${randomBytes(6).toString('hex')}`,
              type: 'function',
              function: { name: call[0], arguments: JSON.stringify(call[1]) }
            }
          ]
        }
      : { content: '已保存。' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [data, finish_reason] of [
      [delta, null],
      [{}, call ? 'tool_calls' : 'stop']
    ])
      res.write(
        'data: ' + JSON.stringify({ choices: [{ index: 0, delta: data, finish_reason }] }) + '\n\n'
      );
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  const warm = await openWarmPersonalLocal('default', { cookieName: 'kernel_test' });
  const { runtime, owners, app } = warm.host;
  const composition = openComposition(
    runtime.context,
    noteEntries,
    [noteContract],
    runtime.kernel.ports
  );
  try {
    await composition.mountAll([
      { name: 'conformance-note', plugin: notePlugin },
      { name: 'conformance-routes', plugin: noteRoutes }
    ]);
    const boot = await owners.bootstrap({ ip: '127.0.0.1', userAgent: 'kernel-test' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `kernel_test=${boot.token}`
    };
    const api = async (url: string, payload?: object) => {
      const response = await app.inject({
        url,
        method: payload ? 'POST' : 'GET',
        headers,
        ...(payload ? { payload } : {})
      });
      expect(response.statusCode, response.body.slice(0, 800)).toBeLessThan(300);
      return response.json();
    };
    const note = '/api/v1/conformance/notes/7';
    expect(await api(note)).toEqual({ id: '7', reader: 'local-owner' });
    const anonymous = await app.inject({ url: note, headers: { host: '127.0.0.1' } });
    expect(anonymous.statusCode).toBe(401);

    const provider = await api('/api/v1/model-providers?scope=own', {
      providerKey: 'kernel-test',
      name: 'kernel-test',
      baseUrl: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`,
      apiKey: 'fixture'
    });
    const added = await api('/api/v1/models?scope=own', {
      providerId: provider.data.id,
      modelId: 'kernel-test',
      upstreamModelId: 'kernel-test',
      name: 'kernel-test',
      protocol: 'openai.chat'
    });
    await api('/api/self/v1/models/default', { defaultModelId: added.data.id });
    const draft = await api('/api/v1/session-drafts', {});
    const { sessionId } = await api('/api/v1/session-inputs', {
      submissionToken: draft.submissionToken,
      kind: 'advance',
      text: '保存一条笔记',
      executionOptions: { approvalMode: 'full_access', taskMode: 'execute' }
    });
    const run = async () =>
      (
        await runtime.context.sqliteDatabase.query(
          'SELECT status,failure FROM agent_runs WHERE session_id=?',
          [sessionId]
        )
      ).rows[0];
    await expect
      .poll(run, { timeout: 30_000, interval: 50 })
      .toMatchObject({ status: expect.stringMatching(/succeeded|failed/u) });
    const seen = JSON.stringify(requests.at(-1)?.messages.filter(({ role }) => role === 'tool'));
    expect(await run(), seen).toMatchObject({ status: 'succeeded' });
    expect(seen).toContain('桌面笔记');
    expect(JSON.stringify(await api('/api/v1/notifications'))).toContain('已保存笔记');

    await composition.dispose();
    expect((await app.inject({ url: note, headers })).statusCode).toBe(404);
  } finally {
    await composition.dispose();
    await warm.cleanup();
    await new Promise((resolve) => model.close(resolve));
  }
}, 180_000);

it('gives a plugin the running Web host, and takes its tools and routes back when it stops', async () => {
  const { app, runtime } = await buildApp(configSchema.parse({ logging: { level: 'silent' } }));
  const composition = openComposition(
    runtime.context,
    noteEntries,
    [noteContract],
    runtime.kernel.ports
  );
  const offered = async () => ({
    tool: runtime.harness.capabilityCatalog.list().some(({ id }) => id === saveNote),
    // No one is signed in, so a served route asks for that and any other address is unknown.
    route: (await app.inject({ url: '/api/v1/conformance/notes/7' })).statusCode
  });
  try {
    const before = { tool: false, route: 404 };
    expect(await offered()).toEqual(before);
    await composition.mountAll([
      { name: 'conformance-note', plugin: notePlugin },
      { name: 'conformance-routes', plugin: noteRoutes }
    ]);
    expect(await offered()).toEqual({ tool: true, route: 401 });
    await composition.dispose();
    expect(await offered()).toEqual(before);
  } finally {
    await composition.dispose();
    await app.close();
  }
}, 60_000);

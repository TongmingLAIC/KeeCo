import { acceptancePath } from './acceptance-location.mjs';
import { dropTestSchema } from './drop-test-schema.mjs';
// Real native API/PG/WS/driver acceptance. Only model planning is deterministic.
// Dedicated TEST schema, attachment directory and cookies; no daily data writes.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { WebSocket } from 'ws';
import { newEntityId } from '@keeco/ids';
import { loadConfig, configSchema } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { buildApp } from '../../apps/api/dist/app.js';
const schema = 'native_api_' + randomBytes(6).toString('hex');
const root = mkdtempSync(resolve(tmpdir(), 'keeco-native-api-'));
const output = resolve('.local/acceptance/computer-completion');
const key = randomBytes(32).toString('hex');
const report = {
  schema: 'computer-use-api/1',
  at: new Date().toISOString(),
  checks: [],
  model: 'deterministic planning; real execution',
  cleanup: {}
};
const ensure = (condition, message) => {
  if (!condition) throw Error(message);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const content = (value) =>
  typeof value === 'string' ? value : (value ?? []).map((x) => x.text ?? '').join('\n');
let latest = [],
  requests = 0,
  app,
  pool,
  socket,
  baseUrl,
  cookie,
  resourceId;
const operations = [
  'computer.open',
  'computer.act',
  'computer.observe',
  'computer.act',
  'computer.observe',
  'computer.act',
  'computer.observe'
];
const observation = (results) =>
  [...results]
    .reverse()
    .map((r) => r.observation ?? r)
    .find((r) => Array.isArray(r.parts));
const model = createServer((req, res) => {
  void (async () => {
    ensure(req.headers.authorization === 'Bearer ' + key, 'model authorization');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    ensure(++requests <= 80, 'bounded model request budget');
    const body = JSON.parse(Buffer.concat(chunks));
    let message = { role: 'assistant', content: '桌面验收' },
      reason = 'stop';
    if (body.tools?.length) {
      const names = new Map(
        body.messages.flatMap((m) => (m.tool_calls ?? []).map((c) => [c.id, c.function.name]))
      );
      const results = body.messages
        .filter(
          (m) =>
            m.role === 'tool' && !['tools_load', 'agent_finish'].includes(names.get(m.tool_call_id))
        )
        .map((m) => JSON.parse(content(m.content)));
      latest = results;
      const operation = operations[results.length] ?? 'agent.finish';
      const name = operation.replaceAll('.', '_');
      const present = body.tools.some((t) => t.function.name === name);
      let args;
      if (!present) args = { names: [...new Set([...operations, 'agent.finish'])] };
      else if (operation === 'computer.open') args = { appRef: 'com.apple.calculator' };
      else if (operation === 'computer.observe') args = { modes: ['ax', 'image'] };
      else if (operation === 'computer.act') {
        const obs = observation(results);
        ensure(obs, 'observation missing: ' + JSON.stringify(results).slice(0, 500));
        const label = results.length === 1 ? '全部清除' : results.length === 3 ? '7' : '3';
        const target = obs.parts
          .flatMap((p) => (p.mode === 'ax' ? p.nodes : []))
          .find(
            (n) =>
              n.axRole === 'AXButton' &&
              (n.label === label ||
                (label === '全部清除' && ['清除', 'All Clear', 'AC'].includes(n.label)))
          );
        ensure(target, 'native button missing: ' + label);
        args = {
          action: {
            kind: 'activate',
            target: {
              observationId: obs.observationId,
              targetRef: target.ref,
              revision: obs.revision
            }
          }
        };
      } else args = { status: 'completed', summary: '计算器结果已回读。' };
      message = {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'native-' + requests,
            type: 'function',
            function: {
              name: present ? name : 'tools_load',
              arguments: JSON.stringify(args)
            }
          }
        ]
      };
      reason = 'tool_calls';
    }
    const usage = { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 };
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [delta, finish_reason] of [
        [message, null],
        [{}, reason]
      ])
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'native-test',
              object: 'chat.completion.chunk',
              model: 'native-fixture',
              choices: [{ index: 0, delta, finish_reason }],
              usage
            }) +
            '\n\n'
        );
      res.end('data: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'native-test',
          model: 'native-fixture',
          choices: [{ index: 0, message, finish_reason: reason }],
          usage
        })
      );
    }
  })().catch((e) => {
    console.error(e.message);
    res.writeHead(502);
    res.end(JSON.stringify({ error: { message: e.message } }));
  });
});
await new Promise((r) => model.listen(0, '127.0.0.1', r));
async function http(method, path, payload, asCookie = cookie) {
  const r = await fetch(baseUrl + path, {
    method,
    headers: {
      ...(asCookie ? { cookie: asCookie } : {}),
      ...(method === 'POST' ? { origin: baseUrl } : {}),
      ...(payload ? { 'content-type': 'application/json' } : {})
    },
    ...(payload ? { body: JSON.stringify(payload) } : {}),
    signal: AbortSignal.timeout(30000)
  });
  const text = await r.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: r.status, body, headers: r.headers };
}
const route = (suffix) => '/api/v1/interactions/' + resourceId + suffix;
const display = (obs) =>
  obs.parts.flatMap((p) =>
    p.mode === 'ax'
      ? p.nodes
          .filter((n) => n.axRole === 'AXStaticText')
          .map((n) =>
            (n.valuePreview ?? '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069,]/g, '')
          )
      : []
  );
async function check(name, fn) {
  const evidence = await fn();
  report.checks.push({ name, status: 'pass', ...evidence });
  console.log(name + ': pass');
}
try {
  const loaded = await loadConfig('.local/test-database.yaml');
  ensure(loaded.database, 'dedicated TEST database required');
  const database = { ...loaded.database, schema };
  pool = createPool(database, () => {});
  await migrate(pool, resolve('migrations'), schema);
  const cfg = configSchema.parse({
    database,
    server: { host: '127.0.0.1', port: 4338 },
    artifacts: { directory: resolve(root, 'attachments') },
    identity: { cookieName: 'keeco_' + schema },
    secrets: { masterKey: randomBytes(32).toString('base64') },
    logging: { level: 'silent' },
    computerUse: {
      driverBinary: acceptancePath('KEECO_ACCEPTANCE_CUA_BINARY'),
      driverSocket: acceptancePath('KEECO_ACCEPTANCE_CUA_SOCKET'),
      driverVersion: '0.34.1',
      driverSha256: '56bc881744bfb956d44386e6f6ccb2f6fc7f5cef47be25cc056e08265cdf4c7d',
      nodeId: newEntityId(),
      authorityDomain: 'native-api-acceptance'
    }
  });
  app = (await buildApp(cfg)).app;
  await app.listen({ host: '127.0.0.1', port: 0 });
  baseUrl = 'http://127.0.0.1:' + app.server.address().port;
  const account = await http('POST', '/api/v1/auth/register', {
    email: 'native@example.test',
    password: 'Native-test-123456',
    displayName: '桌面验收'
  });
  ensure(account.status === 201, 'register');
  cookie = account.headers
    .getSetCookie()
    .map((x) => x.split(';')[0])
    .join('; ');
  const current = await http('GET', '/api/v1/interactions/computer-use/status');
  ensure(current.status === 200 && current.body.setting, 'read computer use switch');
  const enabled = await http('POST', '/api/v1/interactions/computer-use/enabled', {
    enabled: true,
    revision: current.body.setting.revision
  });
  ensure(enabled.status === 200, 'enable computer use');
  const modelProvider = await http('POST', '/api/v1/model-providers?scope=own', {
    providerKey: 'native-test',
    name: 'native-test',
    baseUrl: 'http://127.0.0.1:' + model.address().port + '/v1',
    apiKey: key
  });
  ensure(modelProvider.status < 300, 'model provider');
  await check('API permission attribution', async () => {
    const r = await http('GET', '/api/v1/interactions/computer-use/status');
    ensure(r.status === 200 && r.body.permissionHost?.name === 'KeeComputerUse', 'permission host');
    return { host: r.body.permissionHost.name };
  });
  await check('Session → native tools → operation ledger → real Calculator 73', async () => {
    const draft = await http('POST', '/api/v1/session-drafts', {});
    const submit = await http('POST', '/api/v1/session-inputs', {
      submissionToken: draft.body.submissionToken,
      kind: 'advance',
      text: '桌面全链路验收',
      modelId: 'personal/' + modelProvider.body.data.id + '/native-fixture'
    });
    ensure(submit.status === 202, 'submit ' + JSON.stringify(submit.body));
    let run;
    for (let n = 0; n < 120; n++) {
      await sleep(500);
      run = (
        await pool.query(
          'SELECT id,status,failure FROM agent_runs WHERE session_id=$1 ORDER BY created_at DESC LIMIT 1',
          [submit.body.sessionId]
        )
      ).rows[0];
      if (run && ['succeeded', 'failed', 'canceled'].includes(run.status)) break;
    }
    ensure(run?.status === 'succeeded', 'run not succeeded: ' + JSON.stringify(run));
    resourceId = latest[0]?.resourceId;
    ensure(resourceId, 'resource missing');
    ensure(
      display(observation(latest)).includes('73'),
      'actual display did not equal 73: ' + JSON.stringify(latest).slice(-12000)
    );
    const ops = (
      await pool.query('SELECT state FROM interaction_operation_bindings WHERE resource_id=$1', [
        resourceId
      ])
    ).rows;
    ensure(
      ops.length === 3 && ops.every((o) => o.state === 'settled'),
      'three durable settled operations required'
    );
    return { runId: run.id, resourceId, operations: ops.length, display: '73' };
  });
  await check('native watch, frame bytes and human takeover', async () => {
    ensure((await http('POST', route('/takeover'), {})).status === 200, 'takeover');
    const token = (await http('POST', route('/controller-token'), {})).body.controllerToken;
    ensure(token, 'controller token');
    const obs = (await http('GET', route('/observe') + '?modes=dom')).body;
    const view = await http('POST', route('/view'), {
      clientKind: 'web',
      presentation: {
        pointer: true,
        keyboard: true,
        touch: false,
        viewport: { width: 1280, height: 800 },
        rendersImages: true
      }
    });
    ensure(
      view.status === 200 && view.body.transport === 'native-frame',
      'native transport: ' + JSON.stringify(view.body)
    );
    const messages = [];
    socket = new WebSocket(
      baseUrl.replace('http:', 'ws:') + '/api/v1/interactions/view',
      'keeco.interaction-view.v1',
      { headers: { cookie, origin: baseUrl } }
    );
    socket.on('message', (data) => {
      const message = JSON.parse(data);
      messages.push(message);
      if (message.lane === 'view')
        socket.send(
          JSON.stringify({ wireVersion: 1, lane: 'ack', resourceId, upToFrameId: message.frameId })
        );
    });
    await new Promise((r, j) => {
      socket.once('open', r);
      socket.once('error', j);
    });
    socket.send(
      JSON.stringify({ wireVersion: 1, lane: 'watch', resourceId, ticketRef: view.body.ticketRef })
    );
    for (let n = 0; n < 120 && messages.filter((m) => m.lane === 'view').length < 20; n++)
      await sleep(250);
    const frames = messages.filter((m) => m.lane === 'view');
    ensure(frames.length >= 20, 'continuous native frames missing: ' + JSON.stringify(messages));
    const frame = frames.at(-1);
    const bytes = await fetch(baseUrl + route('/frames/' + frame.dataRef), { headers: { cookie } });
    ensure(bytes.ok && bytes.headers.get('content-type').includes('image/'), 'frame bytes');
    mkdirSync(output, { recursive: true });
    writeFileSync(resolve(output, 'api-native-frame.png'), Buffer.from(await bytes.arrayBuffer()));
    const button = obs.parts
      .flatMap((p) => (p.mode === 'ax' ? p.nodes : []))
      .find((n) => n.label === '7' && n.axRole === 'AXButton');
    ensure(button, 'human target');
    const action = {
      kind: 'activate',
      target: { observationId: obs.observationId, targetRef: button.ref, revision: obs.revision }
    };
    const executed = await http('POST', route('/action'), { controllerToken: token, action });
    ensure(
      executed.body.receipt?.execution === 'completed',
      'human action: ' + JSON.stringify(executed.body)
    );
    const after = (await http('GET', route('/observe') + '?modes=dom')).body;
    ensure(display(after).includes('737'), 'human action display');
    let pointer, digit, liveFrame;
    let staleGeometryRefusals = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      const pointedResponse = await http('GET', route('/observe') + '?modes=dom,image');
      ensure(
        pointedResponse.status === 200,
        'native pointer observation: ' + JSON.stringify(pointedResponse)
      );
      const pointed = pointedResponse.body;
      digit = pointed.parts
        .flatMap((p) => (p.mode === 'ax' ? p.nodes : []))
        .find((n) => n.axRole === 'AXButton' && n.label === '3');
      ensure(digit?.box, 'pixel target geometry missing');
      // A refused action has no input effect. Refresh after a Space transition;
      // never repeat an action whose receipt reports completed/possible.
      await sleep(1200);
      liveFrame = messages.filter((m) => m.lane === 'view').at(-1);
      pointer = await http('POST', route('/action'), {
        controllerToken: token,
        action: {
          kind: 'pointer',
          target: {
            observationId: pointed.observationId,
            targetRef: pointed.targetRef,
            revision: pointed.revision
          },
          frameRef: liveFrame.frameRef,
          transformRevision: liveFrame.transform.transformRevision,
          x: digit.box.x + digit.box.width / 2,
          y: digit.box.y + digit.box.height / 2,
          action: 'click'
        }
      });
      if (pointer.body.refused?.code !== 'observation_stale') break;
      staleGeometryRefusals++;
      await sleep(1000);
    }
    ensure(
      pointer.body.receipt?.execution === 'completed',
      'human pixel action: ' + JSON.stringify(pointer.body)
    );
    let pixelAfter;
    for (let n = 0; n < 12; n++) {
      pixelAfter = (await http('GET', route('/observe') + '?modes=dom,image')).body;
      if (display(pixelAfter).includes('7373')) break;
      await sleep(250);
    }
    report.pixelProbe = {
      staleGeometryRefusals,
      digit: digit.box,
      frame: liveFrame.transform,
      display: display(pixelAfter),
      receipt: pointer.body.receipt
    };
    ensure(
      display(pixelAfter).includes('7373'),
      'pixel click display: ' + JSON.stringify(report.pixelProbe)
    );
    ensure(
      (await http('POST', route('/stop'), { reason: 'acceptance-finished' })).status === 200,
      'stop'
    );
    const stale = await http('POST', route('/action'), { controllerToken: token, action });
    ensure(stale.body.refused || stale.status >= 400, 'stale controller accepted');
    const revoked = await http('GET', route('/frames/' + frame.dataRef));
    ensure(revoked.status >= 400, 'closed frame remains readable');
    return {
      frames: frames.length,
      humanDisplay: '7373',
      pixelClick: true,
      staleControllerRefused: true,
      closedFrameRefused: true
    };
  });
} catch (e) {
  report.error = String(e.stack ?? e);
  process.exitCode = 1;
  console.error(e.message);
} finally {
  socket?.terminate();
  if (resourceId && app)
    try {
      await http('POST', route('/stop'), { reason: 'acceptance-finished' });
    } catch {
      /* intentionally empty: no-op catch/reset */
    }
  await app?.close();
  await model.closeAllConnections();
  await new Promise((r) => model.close(r));
  if (pool) {
    await dropTestSchema(pool, schema);
    report.cleanup.schemaDropped = true;
    await pool.end();
  }
  rmSync(root, { recursive: true, force: true });
  report.cleanup.directoryRemoved = true;
  mkdirSync(output, { recursive: true });
  writeFileSync(
    resolve(output, 'computer-use-api-manifest.json'),
    JSON.stringify(report, null, 2) + '\n'
  );
}

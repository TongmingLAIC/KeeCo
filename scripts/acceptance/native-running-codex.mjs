// Real Codex server, isolated home/socket and loopback model. Never touches user sessions or credentials.
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { readCodexRunning } = await pluginTool('agents.running');
const binary =
  process.env.CODEX_OBSERVER_TEST_BINARY ??
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const root = await mkdtemp(join(tmpdir(), 'keeco-native-codex-'));
const home = join(root, 'codex');
await mkdir(home);
const socketPath = join(root, 'control.sock');
let child;
let client;
let release;
let passed = false;
const responders = new Set();
const model = createServer((request, response) => {
  if (!request.url?.endsWith('/responses')) {
    response.writeHead(404).end();
    return;
  }
  request.resume();
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.write(
    'data: ' +
      JSON.stringify({
        type: 'response.created',
        response: { id: 'isolated-model-response', status: 'in_progress' }
      }) +
      '\n\n'
  );
  responders.add(response);
  response.once('close', () => responders.delete(response));
  release = () => {
    response.end(
      'data: ' +
        JSON.stringify({
          type: 'response.completed',
          response: {
            id: 'isolated-model-response',
            status: 'completed',
            output: [],
            usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 }
          }
        }) +
        '\n\n'
    );
  };
});
let logs = '';
const wait = async (predicate) => {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(100);
  }
  throw new Error('isolated observation timed out');
};
try {
  await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve));
  await writeFile(
    join(home, 'config.toml'),
    `model="observer-test"\nmodel_provider="observer_test"\n[model_providers.observer_test]\nname="Isolated observation test"\nbase_url="http://127.0.0.1:${model.address().port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\n`
  );
  child = spawn(binary, ['app-server', '--listen', `unix://${socketPath}`], {
    cwd: root,
    env: { HOME: root, CODEX_HOME: home, PATH: process.env.PATH },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  child.stderr.on('data', (chunk) => {
    logs = (logs + chunk.toString()).slice(-4000);
  });
  await wait(() =>
    stat(socketPath).then(
      () => true,
      () => false
    )
  );
  client = new WebSocket(`ws+unix://${socketPath}:/`);
  await new Promise((resolve, reject) => {
    client.once('open', resolve);
    client.once('error', reject);
  });
  let sequence = 0;
  const pending = new Map();
  client.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    const job = pending.get(msg.id);
    if (job) {
      pending.delete(msg.id);
      if (msg.error) job.reject(new Error(JSON.stringify(msg.error)));
      else job.resolve(msg.result);
    }
  });
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      client.send(JSON.stringify({ id, method, params }));
    });
  await rpc('initialize', { clientInfo: { name: 'keeco_isolated_test', version: '1.0.0' } });
  client.send(JSON.stringify({ method: 'initialized' }));
  const { thread } = await rpc('thread/start', {
    cwd: root,
    ephemeral: true,
    approvalPolicy: 'never',
    sandbox: 'read-only'
  });
  await rpc('turn/start', {
    threadId: thread.id,
    input: [{ type: 'text', text: 'Return the loopback fixture.' }]
  });
  const read = () => readCodexRunning(socketPath, AbortSignal.timeout(5000));
  await wait(async () => (await read()).some((row) => row.externalRef === thread.id));
  await wait(() => !!release);
  release();
  await wait(async () => (await read()).length === 0);
  passed = true;
} catch (error) {
  console.error(error, logs);
  process.exitCode = 1;
} finally {
  client?.terminate();
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await Promise.race([new Promise((resolve) => child.once('exit', resolve)), delay(3000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  for (const response of responders) response.destroy();
  model.closeAllConnections();
  await new Promise((resolve) => model.close(resolve));
  await rm(root, { recursive: true, force: true });
}

if (passed)
  console.log(
    JSON.stringify({
      passed: true,
      cleaned: true,
      realCodex: true,
      activeToIdle: true,
      isolated: true
    })
  );

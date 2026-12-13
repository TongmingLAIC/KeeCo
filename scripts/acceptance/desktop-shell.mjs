#!/usr/bin/env node
// Packaged macOS app: shell.run through the bundled Node, backend, SQLite and sandbox.
// The model is a protocol fixture; it only scripts the calls under test.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron } from 'playwright';
import { desktopOwner } from './desktop-owner.mjs';

const app = process.argv[2];
assert.ok(app && process.platform === 'darwin', 'Usage (macOS): desktop-shell.mjs <KeeCo.app>');
const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-desktop-shell-')));
const data = join(root, 'data');
const granted = join(root, 'granted');
await mkdir(granted);
await writeFile(join(granted, 'in.txt'), 'shared');

const script = [
  'git --version >/dev/null',
  "python3 -c \"import os; os.posix_spawn('/usr/bin/true', ['true'], os.environ)\"",
  `node -e "require('child_process').execSync('true')"`,
  `cp "${granted}/in.txt" "${granted}/out.txt"`,
  'printf kept > note.txt',
  '(curl -sS --max-time 2 https://example.com >/dev/null 2>&1 && echo online || echo offline)'
].join(' && ');
const calls = [
  { name: 'tools_load', arguments: JSON.stringify({ names: ['shell.run'] }) },
  { name: 'shell_run', arguments: JSON.stringify({ script, waitMs: 10_000 }) }
];
let step = 0;
let receipt;
const model = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  if (!body.stream) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '命令' }, finish_reason: 'stop' }]
      })
    );
    return;
  }
  if (step === calls.length) {
    const text = String(body.messages.filter((m) => m.role === 'tool').at(-1)?.content ?? '');
    receipt = JSON.parse(text.slice(0, text.lastIndexOf('}') + 1));
  }
  const call = calls[step++];
  const delta = call
    ? {
        role: 'assistant',
        tool_calls: [{ index: 0, id: 'call-' + step, type: 'function', function: call }]
      }
    : { role: 'assistant', content: '已完成。' };
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const choice of [
    { index: 0, delta, finish_reason: null },
    { index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }
  ])
    response.write(`data: ${JSON.stringify({ choices: [choice] })}\n\n`);
  response.end('data: [DONE]\n\n');
});

let desktop;
try {
  await new Promise((done) => model.listen(0, '127.0.0.1', done));
  desktop = await _electron.launch({
    executablePath: join(resolve(app), 'Contents/MacOS/KeeCo'),
    args: [
      '--data-root',
      data,
      '--user-data-dir=' + join(root, 'profile'),
      '--acceptance',
      '--no-tray'
    ],
    timeout: 60_000
  });
  await desktop.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, granted);
  const page = await desktop.firstWindow({ timeout: 90_000 });
  await page.waitForURL((url) => url.protocol === 'http:', { timeout: 120_000 });
  const origin = new URL(page.url()).origin;
  const cookie =
    'keeco_desktop_acceptance_' + createHash('sha256').update(data).digest('hex').slice(0, 16);
  await desktopOwner(page, origin, cookie);
  const api = async (method, path, payload) => {
    const response = await page.context().request.fetch(origin + path, {
      method,
      headers: { origin },
      ...(payload ? { data: payload } : {})
    });
    assert.ok(response.ok(), `${method} ${path}: ${response.status()} ${await response.text()}`);
    return response.json();
  };
  const port = model.address().port;
  const provider = await api('POST', '/api/v1/model-providers?scope=own', {
    providerKey: 'fixture',
    name: 'Shell fixture',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'fixture-only'
  });
  const created = await api('POST', '/api/v1/models?scope=own', {
    providerId: provider.data.id,
    modelId: 'fixture',
    name: 'Shell fixture',
    upstreamModelId: 'fixture',
    protocol: 'openai.chat'
  });
  await api('POST', '/api/self/v1/models/default', { defaultModelId: created.data.id });
  const { sessionId } = await api('POST', '/api/v1/sessions', {
    commandKey: 'desktop-shell',
    title: 'Desktop shell'
  });
  const { selection } = await api('POST', '/api/v1/session-folders/choose', {});
  await api('POST', `/api/v1/sessions/${sessionId}/granted-folders`, {
    selectionToken: selection.token,
    access: 'write'
  });
  const draft = await api('POST', '/api/v1/session-drafts', { sessionId });
  await api('POST', '/api/v1/session-inputs', {
    sessionId,
    submissionToken: draft.submissionToken,
    kind: 'advance',
    text: '运行验收命令。',
    executionOptions: { taskMode: 'execute' }
  });
  const deadline = Date.now() + 120_000;
  for (;;) {
    assert.ok(Date.now() < deadline, `Run stalled at step ${step}`);
    const { session } = await api('GET', `/api/v1/sessions/${sessionId}`);
    const runId = session.mainRunId;
    if (runId) {
      const { approvals } = await api('GET', `/api/v1/runs/${runId}/approvals`);
      for (const item of approvals.filter((a) => a.status === 'pending' && a.actionable)) {
        assert.equal(item.capabilityId, 'shell.run');
        await api('POST', `/api/v1/genui/runs/${runId}/permissions/${item.callId}`, {
          requestDigest: item.requestDigest,
          decision: 'approved'
        });
      }
      const { run } = await api('GET', `/api/v1/runs/${runId}`).catch(() => ({}));
      if (run && ['succeeded', 'failed', 'canceled'].includes(run.status)) {
        assert.equal(run.status, 'succeeded');
        break;
      }
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  assert.equal(receipt?.status, 'completed', JSON.stringify(receipt));
  assert.equal(receipt.stdout.text, 'offline\n');
  assert.equal(receipt.scope.kind, 'session-workspace');
  assert.equal(await readFile(join(granted, 'out.txt'), 'utf8'), 'shared');
  assert.equal(
    await readFile(join(data, 'session-workspaces', receipt.scope.id, 'note.txt'), 'utf8'),
    'kept'
  );
  console.log(
    'Packaged shell: toolchains, posix_spawn, granted folder, workspace, offline: passed.'
  );
} finally {
  await desktop?.close();
  model.closeAllConnections();
  await new Promise((done) => model.close(done));
  await rm(root, { recursive: true, force: true });
  const tag = createHash('sha256').update(data).digest('hex').slice(0, 16);
  spawnSync('security', ['delete-generic-password', '-s', `KeeCo Acceptance ${tag} Safe Storage`]);
}

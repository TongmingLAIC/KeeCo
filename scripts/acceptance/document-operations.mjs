// Isolated production-image verification. No production config or model credentials.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { buildApp } from '../../apps/api/dist/app.js';
const receiptRelease = (manifest) =>
  `keeco-${createHash('sha256')
    .update(JSON.stringify(manifest.sourceFiles ?? []))
    .digest('hex')
    .slice(0, 12)}`;

const loaded = await loadConfig('.local/test-database.yaml');
assert.match(
  new URL(loaded.database.connectionString).pathname,
  /\/keeco_document_test_[a-z0-9_]+$/
);
const schema = `document_acceptance_${randomBytes(8).toString('hex')}`;
const directory = mkdtempSync(resolve(tmpdir(), 'keeco-document-acceptance-'));
const database = { ...loaded.database, schema, maxConnections: 8 };
const pool = createPool(database, () => {});
const key = randomBytes(32).toString('hex');
const report = {
  passed: false,
  schema,
  release: receiptRelease(JSON.parse(readFileSync('release-manifest.json'))),
  checks: [],
  modelRequests: [],
  requests: 0
};
let app,
  cookie,
  origin,
  sessionId,
  current,
  modelFailure,
  stage = 0,
  scenario = '';
let firstProposal;
const officePath = '/api/self/v1/plugins/deployment%3Akeeco.office.office/tools/';
async function request(method, url, payload, expected = 200, extra = {}) {
  const response = await fetch(origin + url, {
    method,
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...extra },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    signal: AbortSignal.timeout(30_000)
  });
  const text = await response.text();
  assert.equal(response.status, expected, `${url}: ${text.slice(0, 1500)}`);
  return text ? JSON.parse(text) : null;
}
async function office(operation, args, expected = 200) {
  return request('POST', officePath + operation, { input: args }, expected, {
    'idempotency-key': randomBytes(16).toString('hex')
  });
}
async function calls() {
  return (
    await pool.query(
      `SELECT c.input,c.status,c.result,c.error FROM agent_calls c JOIN agent_runs r ON r.id=c.run_id WHERE r.session_id=$1 AND c.capability_id='session.office' ORDER BY c.created_at`,
      [sessionId]
    )
  ).rows;
}
function ref(doc) {
  return {
    selection: {
      documentId: doc.documentId,
      version: doc.version,
      digest: doc.digest,
      format: 'docx',
      name: '隔离文档.docx',
      label: '整份文档'
    },
    annotations: []
  };
}
function edit(text) {
  return [{ type: 'setTextBody', blockId: 'p2', text }];
}
const provider = createServer((req, res) => {
  void (async () => {
    assert.equal(req.headers.authorization, `Bearer ${key}`);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    assert.ok(++report.requests <= 40, 'Model protocol request budget');
    const tools = body.tools?.map((t) => t.function) ?? [];
    const officeTool = tools.find((t) => ['session.office', 'session_office'].includes(t.name));
    const finish = tools.find((t) => ['agent.finish', 'agent_finish'].includes(t.name));
    report.modelRequests.push({ scenario, stage, office: !!officeTool, finish: !!finish });
    let message = { role: 'assistant', content: '隔离文档验证完成。' };
    if (officeTool) {
      let operation, args;
      const n = stage++;
      if (scenario === 'create') {
        if (n === 0) {
          operation = 'create';
          args = {
            format: 'docx',
            title: '中文与多字节字符验证',
            plan: {
              kind: 'docx',
              title: '中文与多字节字符验证',
              blocks: [
                { type: 'paragraph', style: 'Title', text: '中文与多字节字符验证' },
                { type: 'paragraph', text: '这是一段完整的中文正文，包含 é 与 😀。'.repeat(12) }
              ]
            }
          };
        } else if (n === 1) {
          current = (await calls()).at(-1).result;
          operation = 'transact';
          args = {
            documentId: current.documentId,
            baseVersion: current.version,
            baseDigest: current.digest,
            commands: edit('调整后的中文标题，保留完整正文。')
          };
        }
      } else if (scenario === 'review') {
        if (n === 0) {
          operation = 'inspect';
          args = { documentId: current.documentId };
        }
        if (n === 1) {
          operation = 'propose';
          args = { commands: edit('缺少标识') };
        }
        if (n === 2) {
          operation = 'propose';
          args = {
            documentId: current.documentId,
            commands: Array.from({ length: 111 }, () => edit('超限')[0])
          };
        }
        if (n === 3) {
          operation = 'propose';
          args = {
            documentId: current.documentId,
            baseVersion: current.version,
            baseDigest: current.digest,
            commands: edit('人工审阅后的中文标题')
          };
        }
        if (n === 4) {
          firstProposal = (await calls()).at(-1).result;
          assert.equal(firstProposal.status, 'pending');
          const before = await office('inspect', { documentId: current.documentId });
          assert.equal(before.version, current.version);
          current = await office('confirm', {
            documentId: current.documentId,
            proposalId: firstProposal.proposalId,
            proposalDigest: firstProposal.proposalDigest
          });
          operation = 'inspect';
          args = { documentId: current.documentId };
        }
        if (n === 5) {
          operation = 'propose';
          args = {
            documentId: current.documentId,
            baseVersion: current.version,
            baseDigest: current.digest,
            commands: edit('旧授权不能继续修改')
          };
        }
      } else if (scenario === 'renew') {
        if (n === 0) {
          operation = 'inspect';
          args = { documentId: current.documentId };
        }
        if (n === 1) {
          operation = 'propose';
          args = {
            documentId: current.documentId,
            baseVersion: current.version,
            baseDigest: current.digest,
            commands: edit('重新选择后继续完成的中文标题')
          };
        }
      }
      if (operation || finish)
        message = {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: `call_${report.requests}`,
              type: 'function',
              function: {
                name: operation ? officeTool.name : finish.name,
                arguments: JSON.stringify(
                  operation
                    ? { operation, arguments: args }
                    : { status: 'completed', summary: '隔离文档验证完成。' }
                )
              }
            }
          ]
        };
    }
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = {
        ...message,
        ...(message.tool_calls
          ? { tool_calls: message.tool_calls.map((t, index) => ({ index, ...t })) }
          : {})
      };
      res.write(
        `data: ${JSON.stringify({ id: 'isolated-response', choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
      );
      res.end(
        `data: ${JSON.stringify({ id: 'isolated-response', choices: [{ index: 0, delta: {}, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage })}\n\ndata: [DONE]\n\n`
      );
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'isolated-response',
          choices: [
            { index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }
          ],
          usage
        })
      );
    }
  })().catch((error) => {
    modelFailure = error;
    res.writeHead(500);
    res.end('Isolated verifier failed');
  });
});
try {
  await migrate(pool, resolve('migrations'), schema);
  await new Promise((done) => provider.listen(0, '127.0.0.1', done));
  ({ app } = await buildApp(
    configSchema.parse({
      database,
      artifacts: { directory },
      identity: { cookieName: `keeco_${schema}` },
      secrets: { masterKey: randomBytes(32).toString('base64') },
      logging: { level: 'silent' }
    })
  ));
  origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const registration = await fetch(origin + '/api/v1/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'document-acceptance@example.test',
      password: randomBytes(24).toString('base64url')
    })
  });
  assert.equal(registration.status, 201, await registration.text());
  cookie = registration.headers.get('set-cookie').split(';')[0];
  assert.ok(cookie.startsWith(`keeco_${schema}=`));
  const connection = (
    await request(
      'POST',
      '/api/v1/model-providers?scope=own',
      {
        providerKey: 'document-verifier',
        name: '隔离文档协议验证',
        baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
        apiKey: key
      },
      201
    )
  ).data;
  await request(
    'POST',
    '/api/v1/models?scope=own',
    {
      providerId: connection.id,
      modelId: 'document-verifier',
      upstreamModelId: 'fixture',
      name: { zh: '隔离文档协议验证' },
      protocol: 'openai.chat'
    },
    201
  );
  await request('POST', '/api/v1/models/preference/update', {
    modelScope: 'personal',
    defaultModelId: 'document-verifier'
  });
  async function run(name, selected) {
    scenario = name;
    stage = 0;
    const payload = {
      kind: 'advance',
      text: '执行文档操作隔离验证。',
      ...(selected ? { documentReferences: [ref(selected)] } : {})
    };
    payload.submissionToken = (
      await request('POST', '/api/v1/session-drafts', {}, 201)
    ).submissionToken;
    if (sessionId) payload.sessionId = sessionId;
    const accepted = await request('POST', '/api/v1/session-inputs', payload, 202);
    sessionId = accepted.sessionId;
    const deadline = Date.now() + 90_000;
    for (;;) {
      if (modelFailure) throw modelFailure;
      const pending = (
        await pool.query(
          `SELECT c.id,c.run_id,c.capability_id,c.input,c.approval FROM agent_calls c
         JOIN agent_runs r ON r.id=c.run_id WHERE r.session_id=$1 AND c.approval->>'status'='pending'`,
          [sessionId]
        )
      ).rows;
      for (const call of pending) {
        // Exercise normal human approval for these exact synthetic tool calls.
        assert.equal(call.capability_id, 'session.office');
        assert.equal(call.input.operation, 'propose');
        assert.ok(['review', 'renew'].includes(scenario));
        assert.deepEqual(
          call.input.arguments,
          call.input.arguments.documentId
            ? {
                documentId: current.documentId,
                baseVersion: current.version,
                baseDigest: current.digest,
                commands: edit(
                  scenario === 'renew' ? '重新选择后继续完成的中文标题' : '旧授权不能继续修改'
                )
              }
            : { commands: edit('缺少标识') }
        );
        await request('POST', `/api/v1/runs/${call.run_id}/approvals/${call.id}`, {
          requestDigest: call.approval.requestDigest,
          decision: 'approved'
        });
      }
      const result = (
        await pool.query(
          `SELECT r.status,r.failure FROM agent_runs r JOIN session_inputs i ON i.claim->>'claimedByRun'=r.id WHERE i.id=$1`,
          [accepted.inputId]
        )
      ).rows[0];
      if (result && ['succeeded', 'failed', 'canceled'].includes(result.status)) {
        assert.equal(result.status, 'succeeded', JSON.stringify(result));
        break;
      }
      assert.ok(Date.now() < deadline, `Scenario ${name} timed out`);
      await new Promise((done) => setTimeout(done, 100));
    }
  }
  await run('create');
  let history = await calls();
  assert.equal(history.length, 2);
  assert.ok(history.every((c) => c.status === 'succeeded'));
  current = history.at(-1).result;
  assert.equal(current.version, 2);
  report.checks.push(
    'actual HTTP login, model protocol, session dispatch, Chinese DOCX create and update'
  );
  await run('review', current);
  history = (await calls()).slice(2);
  assert.equal(history.length, 6);
  assert.deepEqual(
    history.map((c) => c.error?.code ?? c.status),
    [
      'succeeded',
      'invalid_request',
      'invalid_request',
      'succeeded',
      'review_scope_denied',
      'review_scope_denied'
    ]
  );
  assert.match(history[1].error.message, /documentId/);
  assert.match(history[2].error.message, /1–100/);
  assert.match(history[4].error.message, /Stop retrying/);
  assert.match(history[5].error.message, /Stop retrying/);
  assert.equal(current.version, 3);
  report.checks.push(
    'missing ID and 111-command guidance; pending proposal does not write; human confirmation; stale read and write refused'
  );
  await run('renew', current);
  const renewed = (await calls()).slice(8);
  assert.equal(renewed.length, 2);
  assert.ok(renewed.every((c) => c.status === 'succeeded'));
  current = await office('confirm', {
    documentId: current.documentId,
    proposalId: renewed[1].result.proposalId,
    proposalDigest: renewed[1].result.proposalDigest
  });
  assert.equal(current.version, 4);
  const inspected = await office('inspect', { documentId: current.documentId });
  assert.equal(inspected.version, 4);
  assert.ok(inspected.result.blocks.some((b) => b.text === '重新选择后继续完成的中文标题'));
  assert.ok(inspected.result.blocks.some((b) => b.text?.includes('这是一段完整的中文正文')));
  const noId = await office('transact', { commands: edit('缺少标识') }, 400);
  assert.equal(noId.code, 'invalid_request');
  report.checks.push(
    'new human selection restores editing; final revision/body verified through HTTP; missing-ID HTTP response is 400'
  );
  report.passed = true;
} catch (error) {
  report.error = error.stack;
  process.exitCode = 1;
} finally {
  await app?.close();
  await new Promise((done) => provider.close(done));
  await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  report.schemaRemoved = !(
    await pool.query('SELECT 1 FROM pg_namespace WHERE nspname=$1', [schema])
  ).rowCount;
  await pool.end();
  rmSync(directory, { recursive: true, force: true });
  report.attachmentsRemoved = true;
  writeFileSync(
    process.env.DOCUMENT_REPORT ?? '.local/document-operations-acceptance.json',
    JSON.stringify(report, null, 2),
    { mode: 0o600 }
  );
  console.log(JSON.stringify(report));
}

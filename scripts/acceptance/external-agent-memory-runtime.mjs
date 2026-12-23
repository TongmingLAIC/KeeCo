// Installed binaries + real MCP; deterministic loopback model and memory port.
// The separate external-agent-memory acceptance verifies the real owner/approvals/UI.
import { acceptancePath } from './acceptance-location.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SqliteDatabase } from '@keeco/storage/local';
import { newEntityId } from '@keeco/ids';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { CodexConnection, ClaudeConnection, openExternalAgentStore } =
  await pluginTool('agents.desktop');
const root = await mkdtemp(join(tmpdir(), 'keeco-memory-runtime-'));
const evidence = resolve('.local/external-agent-memory-acceptance');
await mkdir(evidence, { recursive: true });
const report = {
  installedRuntimes: true,
  simulatedModel: true,
  simulatedMemoryPort: true,
  checks: [],
  passed: false,
  cleaned: false
};
const db = await SqliteDatabase.open(join(root, 'calls.sqlite'));
const store = await openExternalAgentStore(db);
let current = { text: '隔离运行时记忆', revision: 1 },
  provider,
  phase = 0;
const observed = [];
const model = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    if (req.url?.includes('count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":100}');
      return;
    }
    if (!req.url?.includes('/messages') && !req.url?.endsWith('/responses')) {
      res.writeHead(404).end();
      return;
    }
    const tools = body.tools ?? [];
    const all = tools.flatMap((t) =>
      t.type === 'namespace' ? (t.tools ?? []).map((x) => ({ ...x, namespace: t.name })) : [t]
    );
    const names = all.map((t) => ({ name: t.name, type: t.type, namespace: t.namespace }));
    observed.push({ provider, phase, names });
    const operation = phase === 0 ? 'read_memory' : phase === 1 ? 'write_memory' : null;
    const tool = operation ? all.find((t) => t.name?.endsWith(operation)) : null;
    assert(!operation || tool, `tool missing: ${operation}: ${JSON.stringify(names)}`);
    const input =
      phase === 0
        ? { scope: 'personal' }
        : {
            scope: 'personal',
            text: current.text + `\n${provider} 已协作`,
            expectedRevision: current.revision,
            requestKey: 'runtime-write'
          };
    const step = ++phase;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, data) =>
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    if (provider === 'claude-code') {
      const block = operation
        ? { type: 'tool_use', id: `isolated_tool_${step}`, name: tool.name, input: {} }
        : { type: 'text', text: '' };
      event('message_start', {
        message: {
          id: `msg_${step}`,
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 100, output_tokens: 0 }
        }
      });
      event('content_block_start', { index: 0, content_block: block });
      event('content_block_delta', {
        index: 0,
        delta: operation
          ? { type: 'input_json_delta', partial_json: JSON.stringify(input) }
          : { type: 'text_delta', text: '运行时记忆读写完成。' }
      });
      event('content_block_stop', { index: 0 });
      event('message_delta', {
        delta: { stop_reason: operation ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: 30 }
      });
      event('message_stop', {});
    } else {
      const item = operation
        ? {
            id: `fc_${step}`,
            type: 'function_call',
            call_id: `call_${step}`,
            name: tool.name,
            ...(tool.namespace ? { namespace: tool.namespace } : {}),
            arguments: JSON.stringify(input),
            status: 'completed'
          }
        : {
            id: `msg_${step}`,
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: '运行时记忆读写完成。', annotations: [] }]
          };
      const response = {
        id: `resp_${step}`,
        object: 'response',
        model: body.model,
        status: 'completed',
        output: [item],
        usage: { input_tokens: 100, output_tokens: 30, total_tokens: 130 }
      };
      event('response.created', { response: { ...response, status: 'in_progress', output: [] } });
      event('response.output_item.added', {
        output_index: 0,
        item: { ...item, status: 'in_progress' }
      });
      event('response.output_item.done', { output_index: 0, item });
      event('response.completed', { response });
    }
    res.end();
  } catch (error) {
    report.modelError = String(error);
    res.writeHead(500).end();
  }
});
await new Promise((done) => model.listen(0, '127.0.0.1', done));
let connection;
try {
  for (provider of ['codex', 'claude-code']) {
    phase = 0;
    let reads = 0,
      writes = 0;
    const config = {
      executable:
        provider === 'codex'
          ? '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
          : acceptancePath('KEECO_ACCEPTANCE_CLAUDE_BINARY'),
      home: join(root, provider + '-home'),
      workspaceRoot: join(root, provider + '-work'),
      writable: false,
      timeoutMs: 60000,
      model: provider === 'codex' ? 'gpt-5.4' : 'claude-sonnet-4-6',
      apiCredentials: {
        apiKey: 'isolated-nonsecret-wire-fixture',
        baseUrl: `http://127.0.0.1:${model.address().port}/v1`
      }
    };
    connection =
      provider === 'codex'
        ? new CodexConnection(config, store)
        : new ClaudeConnection(config, store);
    const result = await connection.run({
      accountId: newEntityId(),
      sessionId: newEntityId(),
      runId: newEntityId(),
      callId: 'memory-runtime',
      prompt: 'Read personal memory, then append the requested agreement using memory tools.',
      authorize: async () => {},
      signal: AbortSignal.timeout(70000),
      memory: () => ({
        read: async () => {
          reads++;
          return { ...current, scope: 'personal', trust: 'reference' };
        },
        write: async (input) => {
          assert.equal(input.expectedRevision, current.revision);
          current = { text: input.text, revision: current.revision + 1 };
          writes++;
          return { saved: true, revision: current.revision };
        }
      })
    });
    assert.equal(result.state, 'completed');
    assert.equal(reads, 1);
    assert.equal(writes, 1);
    report.checks.push(`${provider}: real-binary-mcp-read-write`);
    await connection.close();
    connection = undefined;
  }
  report.passed = true;
} catch (error) {
  report.failure = String(error);
  process.exitCode = 1;
} finally {
  report.observed = observed;
  await connection?.close();
  model.closeAllConnections();
  await new Promise((done) => model.close(done));
  await db.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  report.cleaned = true;
  await writeFile(join(evidence, 'runtime-report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, observed: undefined, protocol: undefined }, null, 2));
}

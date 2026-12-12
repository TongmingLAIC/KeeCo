import { expectedToolApprovals } from '../fixtures/expected-tool-approvals.js';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { expect } from 'vitest';
import type { PersonalLocalRuntime } from '../../apps/api/src/local-entry.js';
import { applicationPolicyCapability } from '@keeco/execution-plane';
import { localAdmissionRunPort } from './local-stores.js';

let fixtureSequence = 0;

export { nativeToolResultJson as withoutToolReceipt } from '../../scripts/acceptance/native-tool-result.mjs';

export function parseNativePeerToolJson(message: { content: string; tool_call_id: string }) {
  const receipt = 'Receipt callId: ' + JSON.stringify(message.tool_call_id);
  const content = message.content.endsWith(receipt)
    ? message.content.slice(0, -receipt.length)
    : message.content;
  return JSON.parse(content);
}

/** Isolated model fixture; the original native Run discovers and invokes the real plugin. */
export async function invokeNativePeerTool(
  host: {
    runtime: PersonalLocalRuntime;
    headers: Record<string, string>;
    projectId?: string;
    sessionId?: string;
    approvalMode?: import('@keeco/contracts').ToolApprovalMode;
    plugins?: import('@keeco/contracts').SessionPluginSelection[];
    installationId?: string;
  },
  tool: string,
  input: object,
  observed?: (runId: string, sessionId: string) => void,
  finalText = '操作完成',
  attachmentVersionIds: readonly string[] = []
): Promise<unknown> {
  let step = 0;
  let result: unknown;
  let lastTool = '';
  let finished = false;
  const names = tool === 'device.sync.import' ? [tool, 'device.sync.pull'] : [tool];
  let failure: unknown;
  let toolFailure: Error | undefined;
  const approvals = expectedToolApprovals(names);
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (!body.stream) {
        response.end(
          JSON.stringify({
            choices: [
              { message: { role: 'assistant', content: '隔离验收' }, finish_reason: 'stop' }
            ]
          })
        );
        return;
      }
      let name = step === 0 ? 'tools.load' : step === 1 ? tool : '';
      let args: object = step === 0 ? { names } : input;
      if (step >= 2) {
        const last = body.messages.filter((m: { role: string }) => m.role === 'tool').at(-1);
        expect(last).toBeDefined();
        if (
          lastTool === tool &&
          tool === 'device.sync.import' &&
          String(last.content).includes('peer_sync_content_conflict')
        ) {
          name = 'device.sync.pull';
          const scope = input as { pairingId: string; grantId: string };
          args = { pairingId: scope.pairingId, grantId: scope.grantId };
        } else {
          try {
            result = parseNativePeerToolJson(last);
          } catch {
            // Complete the model turn before reporting a tool refusal to the caller.
            toolFailure = new Error(lastTool + ': ' + String(last.content));
          }
          if (toolFailure) finished = true;
          else if (
            lastTool === 'device.sync.pull' ||
            (tool === 'session.continue.remote' &&
              (result as { state?: string })?.state === 'stopping')
          )
            name = tool;
          else finished = true;
        }
      }
      expect(step).toBeLessThan(9);
      lastTool = name;
      step++;
      const delta = name
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: `isolated-peer-${step}`,
                type: 'function',
                function: { name: name.replaceAll('.', '_'), arguments: JSON.stringify(args) }
              }
            ]
          }
        : { role: 'assistant', content: toolFailure ? '操作未完成' : finalText };
      if (name)
        approvals.observe({ name: name.replaceAll('.', '_'), arguments: JSON.stringify(args) });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
      );
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: name ? 'tool_calls' : 'stop' }] })}\n\n`
      );
      response.end('data: [DONE]\n\n');
    } catch (error) {
      failure ??= error;
      response.writeHead(500);
      response.end('isolated model fixture failed');
    }
  });
  const call = async (
    method: 'GET' | 'POST',
    url: string,
    payload?: object,
    status: number | readonly number[] = 200
  ) => {
    const response = await host.runtime.app.inject({
      method,
      url,
      headers: host.headers,
      ...(payload ? { payload } : {})
    });
    expect(typeof status === 'number' ? [status] : status, response.body).toContain(
      response.statusCode
    );
    return response.json();
  };
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const fixtureKey = 'isolated-' + tool.replaceAll('.', '-') + '-' + ++fixtureSequence;
    const provider = await call(
      'POST',
      '/api/v1/model-providers?scope=own',
      {
        providerKey: fixtureKey,
        name: 'Isolated peer tool',
        baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
        apiKey: 'isolated-fixture'
      },
      201
    );
    const model = await call(
      'POST',
      '/api/v1/models?scope=own',
      {
        providerId: provider.data.id,
        modelId: fixtureKey,
        name: 'Isolated peer tool',
        upstreamModelId: 'fixture',
        protocol: 'openai.chat'
      },
      201
    );
    await call('POST', '/api/self/v1/models/default', { defaultModelId: model.data.id });
    const capabilities = (await call('GET', '/api/v1/account/permission-activity')).capabilities;
    if (host.installationId)
      capabilities.push(
        ...(await call('GET', `/api/v1/plugins/installations/${host.installationId}/permissions`))
          .capabilities
      );
    for (const id of ['tools.load', ...names]) {
      const listed = (key: string) => capabilities.find((c: { id: string }) => c.id === key);
      const capability =
        listed(id) ?? (host.installationId && listed(applicationPolicyCapability(id)));
      expect(capability?.registered, id).toBe(true);
    }
    const draft = await call('POST', '/api/v1/session-drafts', {}, 201);
    const accepted = await call(
      'POST',
      '/api/v1/session-inputs',
      {
        submissionToken: draft.submissionToken,
        ...(host.sessionId
          ? { sessionId: host.sessionId }
          : host.projectId
            ? { projectId: host.projectId }
            : {}),
        ...(host.plugins ? { plugins: host.plugins } : {}),
        kind: 'advance',
        text: '执行已授权的设备操作',
        attachmentVersionIds: [...attachmentVersionIds],
        executionOptions: { taskMode: 'execute', approvalMode: host.approvalMode }
      },
      [200, 202]
    );
    expect(accepted).toMatchObject({ status: 'accepted', inputId: expect.any(String) });
    const owner = await host.runtime.owners.current();
    if (!owner) throw new Error('Native fixture requires a local owner');
    const db = host.runtime.runtime.context.sqliteDatabase;
    const admission = localAdmissionRunPort(db);
    let status: string | undefined;
    let runId: string | undefined;
    const deadline = Date.now() + 45000;
    do {
      if (failure) throw failure;
      const run = await admission.inputRun(owner.tenantId, accepted.sessionId, accepted.inputId);
      if (!run) {
        await delay(200);
        continue;
      }
      const activeId = run.runId;
      runId = activeId;
      observed?.(activeId, accepted.sessionId);
      status = run.status;
      if (status === 'succeeded') break;
      await approvals.answer(async (method, url, payload) => {
        if (method !== 'POST') return call(method, url, payload);
        const callId = url.slice(url.lastIndexOf('/') + 1);
        const pending = await db.query(
          "SELECT tool_name,reason,arguments_digest FROM agent_run_tool_approvals WHERE run_id=? AND call_id=? AND status='pending'",
          [activeId, callId]
        );
        expect(pending.rows).toHaveLength(1);
        expect(names).toContain(pending.rows[0]!.tool_name);
        expect(pending.rows[0]!.reason).toBe('operation-confirmation');
        expect(payload).toMatchObject({
          requestDigest: pending.rows[0]!.arguments_digest,
          decision: 'approved'
        });
        expect(
          (
            await db.query(
              'SELECT call_id FROM agent_call_correlations WHERE run_id=? AND call_id=?',
              [activeId, 'tool:' + callId]
            )
          ).rows
        ).toHaveLength(0);
        return call(method, url, payload);
      }, activeId);
      await delay(200);
    } while (Date.now() < deadline);
    if (status !== 'succeeded') {
      const current = runId ? await host.runtime.runs!.store.getRun(runId) : null;
      const inputState = await db.query(
        'SELECT status,blocked_reason FROM session_inputs WHERE id=?',
        [accepted.inputId]
      );
      const calls = await db.query(
        'SELECT call_id,provider_or_tool,receipt_recorded_at FROM agent_call_correlations WHERE run_id=?',
        [runId ?? null]
      );
      const approvals = await db.query(
        'SELECT call_id,tool_name,reason,status,arguments_digest FROM agent_run_tool_approvals WHERE run_id=?',
        [runId ?? null]
      );
      console.error(
        'Native fixture unresolved Run',
        JSON.stringify({
          tool,
          step,
          lastTool,
          finished,
          inputId: accepted.inputId,
          input: inputState.rows[0],
          runId,
          status: current?.status,
          failure: current?.failure,
          barrier: current?.barrier,
          calls: calls.rows,
          approvals: approvals.rows
        })
      );
    }
    expect(status).toBe('succeeded');
    if (failure) throw failure;
    if (toolFailure) throw toolFailure;
    expect(finished).toBe(true);
    return result;
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
}

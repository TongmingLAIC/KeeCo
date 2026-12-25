import { expectedToolApprovals } from './fixtures/expected-tool-approvals.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { callableTools } from '../scripts/acceptance/native-tool-result.mjs';
import { createServer } from 'node:http';
import { SqlDelegationOutboxStore, delegationOrderDigest } from '@keeco/session';
import { PeerTrustError } from '@keeco/identity';
import { zipFromParts } from '@keeco/office-kernel';
import { newEntityId } from '@keeco/ids';
import { sqliteEngine } from '@keeco/storage';
import { configSchema } from '@keeco/config';
import type { PeerConnectionsStatus, PeerGrantView } from '@keeco/contracts';
import { startPersonalLocal, type PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { parseNativePeerToolJson } from './helpers/native-peer-tool.js';
import type { PeerFiles } from '../packages/plugins/src/modules/project-files/peer-files.js';

let root: string, a: Host, b: Host, pairingId: string, grant: PeerGrantView;
type Host = Awaited<ReturnType<typeof host>>;
const all: { close(): Promise<void> }[] = [];
async function host(label: string) {
  const directory = join(root, label);
  await mkdir(join(directory, 'project', 'shared'), { recursive: true });
  const key = randomBytes(32);
  let runtime: PersonalLocalRuntime;
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_peer_tasks_' + label
    },
    personal: { dataRoot: join(directory, 'data') },
    artifacts: { directory: join(directory, 'attachments') },
    logging: { level: 'silent' }
  });
  const options = {
    admissionRuns: true,
    hostKey: {
      id: label,
      state: async () => 'available' as const,
      current: async () => ({ keyId: label, key }),
      historical: async () => null,
      close: async () => {},
      chooseProjectDirectory: async () => join(directory, 'project')
    },
    peerNetwork: {
      addresses: () => [
        {
          interfaceName: 'isolated-loopback',
          address: '127.0.0.1',
          family: 'IPv4' as const,
          cidr: '127.0.0.1/8',
          internal: false,
          discoveryAvailable: true
        }
      ]
    },
    peerAdvertisement: { start: async () => ({ close: async () => {} }) }
  };
  runtime = await startPersonalLocal(config, options);
  const boot = await runtime.owners.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'isolated-peer-tasks'
  });
  const token = boot.token,
    accountId = boot.owner.ownerId;
  const headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: `isolated_peer_tasks_${label}=${token}`
  };
  const post = (url: string, payload: object = {}) =>
    runtime.app.inject({ method: 'POST', url, payload, headers });
  const command = async <T>(action: string, payload: object = {}): Promise<T> => {
    const r = await post('/api/v1/connectors/devices/lan/' + action, payload);
    expect(r.statusCode, r.body).toBe(200);
    return r.json();
  };
  await command('configure', {
    label,
    interfaceName: 'isolated-loopback',
    address: '127.0.0.1',
    port: 0,
    enabled: true
  });
  const chosen = await post('/api/v1/projects/local-folder/choose');
  expect(chosen.statusCode, chosen.body).toBe(200);
  const created = await post('/api/v1/projects/local-folder/create', {
    name: label,
    selectionToken: chosen.json().selection.token,
    commandKey: 'project'
  });
  expect(created.statusCode, created.body).toBe(200);
  const h = {
    directory,
    accountId,
    headers,
    token,
    projectId: created.json().project.id as string,
    command,
    post,
    get runtime() {
      return runtime;
    },
    get service() {
      return runtime.runtime.context.peerConnections.service;
    },
    status: () => command<PeerConnectionsStatus>('status'),
    async restart() {
      await runtime.close();
      runtime = await startPersonalLocal(config, options);
    },
    async close() {
      await runtime.close();
    }
  };
  all.push(h);
  return h;
}

afterAll(async () => {
  for (const item of all.reverse()) await item.close();
  if (root) await rm(root, { recursive: true, force: true });
});

it('delegates tools and fixed materials through native plugins with remote approval and resumable event cursors', async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-peer-tasks-'));
  a = await host('initiator');
  b = await host('executor');
  expect(a.accountId).not.toBe(b.accountId);
  const invite = await b.command<{ code: string }>('invite');
  ({ pairingId } = await a.command<{ pairingId: string }>('join', { code: invite.code }));
  await b.command('decide', { pairingId, approve: true });
  await a.command('sync', { pairingId });
  const pair = await a.service.trust.owned(a.token, pairingId);
  const raw = (path: string, request: object, token?: string, grantId = grant?.id) =>
    a.service.call(pair, '/v1/tasks/' + path, { pairingId, grantId, request }, token);
  // Pairing itself never grants execution, even with valid pinned certificates.
  await expect(
    a.service.call(pair, '/v1/credentials', { version: 1, pairingId, grantId: newEntityId() })
  ).rejects.toThrow('peer_grant_unavailable');
  grant = await b.command<PeerGrantView>('grant', {
    pairingId,
    resourceId: pair.peerDeviceId,
    action: 'task.execute',
    execution: {
      maxCalls: 6,
      runDeadlineMs: 60000,
      budgetCents: 1000,
      capabilities: ['tools.load', 'agent.plan'],
      respond: true,
      approvalMode: 'always_ask'
    },
    purpose: 'isolated native delegation',
    ttlSeconds: 3600
  });
  const credential = (await a.service.call(pair, '/v1/credentials', {
    version: 1,
    pairingId,
    grantId: grant.id
  })) as { token: string };
  const token = credential.token;
  const materialGrant = await a.command<PeerGrantView>('grant', {
    pairingId,
    resourceId: pair.localDeviceId,
    action: 'project.files.read',
    scope: { projectId: a.projectId, pathPrefix: 'shared' },
    purpose: 'delegation fixed materials',
    ttlSeconds: 3600
  });
  const encode = (value: string) => new TextEncoder().encode(value);
  await writeFile(
    join(a.directory, 'project', 'shared', 'task.docx'),
    zipFromParts({
      'padding.bin': randomBytes(350000),
      '[Content_Types].xml': encode(
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
      ),
      'word/document.xml': encode(
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>authorized-p3-material</w:t></w:r></w:p></w:body></w:document>'
      )
    })
  );
  const fileOwner = a.runtime.runtime.context.peerFiles.service as PeerFiles;
  const prepare = fileOwner.prepareDelegation.bind(fileOwner);
  const remoteFiles = fileOwner.remote.bind(fileOwner);
  let sourceOffline = false;
  let dependencyObserved = false;
  let firstChunkReads = 0;
  fileOwner.remote = async (...args) => {
    if (args[2] === '/v1/files/chunk') {
      const index = (args[3] as { index: number }).index;
      if (index === 0) firstChunkReads++;
      if (sourceOffline && index === 1)
        throw new PeerTrustError('isolated_material_unavailable', 503);
    }
    return remoteFiles(...args);
  };
  fileOwner.prepareDelegation = async (...args) => {
    const result = await prepare(...args);
    sourceOffline = true;
    // The fixed source snapshot survives a dependency outage and source mutation.
    await writeFile(join(a.directory, 'project', 'shared', 'task.docx'), 'changed after snapshot');
    return result;
  };
  let cursor = 0;
  let approval: { callId: string; requestDigest: string } | undefined;
  const responded = new Set<string>();
  let decisionSent = false;
  let badDecisionSent = false;
  let phase = 'discovery';
  let taskCalls = 0,
    sourceCalls = 0,
    targetScope = '',
    delegationId = '',
    lastResult: unknown;
  let failure: unknown;
  const sourceApprovals = expectedToolApprovals(['session.delegation.respond']);
  const humanApproved = new Set<string>();

  const source = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (!body.stream) {
        res.end(
          JSON.stringify({
            choices: [
              { message: { role: 'assistant', content: '委托验收' }, finish_reason: 'stop' }
            ]
          })
        );
        return;
      }
      const last = body.messages.filter((m: { role: string }) => m.role === 'tool').at(-1);
      let result;
      try {
        result = last ? parseNativePeerToolJson(last) : null;
      } catch {
        throw new Error(
          JSON.stringify({ sourceCalls, lastTool: last, error: 'tool_result_not_json' })
        );
      }
      let name = '',
        args: object = {};
      if (sourceCalls === 0) {
        name = 'tools.load';
        args = {
          names: [
            'session.targets',
            'session.delegate',
            'session.delegations',
            'session.delegation.cancel',
            'session.delegation.events',
            'session.delegation.respond'
          ]
        };
      } else if (sourceCalls === 1) name = 'session.targets';
      else if (sourceCalls === 2) {
        targetScope = result.targets[0].target;
        expect(targetScope).toBe(`device:${pair.peerDeviceId}:${grant.id}`);
        name = 'session.delegate';
        args = {
          target: targetScope,
          task: 'Return the delegated context value',
          context: { value: 'pinned-context-42' },
          materials: [{ grantId: materialGrant.id, path: 'shared/task.docx' }]
        };
      } else if (sourceCalls === 3) {
        expect(result.delegationId, JSON.stringify(result)).toBeTruthy();
        delegationId = result.delegationId;
        phase = 'events';
        name = 'session.delegation.events';
        args = { delegationId, after: cursor };
      } else if (phase === 'respond') {
        if (result.result.outcome === 'refused') {
          expect(result.result.reason).toBe('digest-mismatch');
          name = 'session.delegation.respond';
          args = { delegationId, ...approval, decision: 'approved' };
        } else {
          expect(['decided', 'duplicate']).toContain(result.result.outcome);
          responded.add(approval!.callId);
          decisionSent = true;
          phase = 'events';
          name = 'session.delegation.events';
          args = { delegationId, after: cursor };
        }
      } else if (phase === 'events') {
        expect(sourceCalls, JSON.stringify(result)).toBeLessThan(30);
        expect(result.result.snapshotRequired).toBe(false);
        if (sourceOffline && result.result.waiting === 'received') {
          expect(result.result.waitingReason).toBe('materials');
          expect(taskCalls).toBe(0);
          dependencyObserved = true;
          const chunks = await b.runtime.runtime.context.sqliteDatabase.query(
            'SELECT position FROM material_transfer_chunks'
          );
          expect(chunks.rows).toHaveLength(1);
          expect(Number(chunks.rows[0]!.position)).toBe(0);
          await b.restart();
          sourceOffline = false;
        }
        expect(result.result.cursor).toBeGreaterThanOrEqual(cursor);
        cursor = result.result.cursor;
        const pending = result.result.approvals?.find(
          (item: { callId: string }) => !responded.has(item.callId)
        );
        if (pending) {
          expect(typeof pending.expiresAt).toBe('string');
          expect(Date.parse(pending.expiresAt)).toBeGreaterThan(Date.now());
          expect(Date.parse(pending.expiresAt)).toBeLessThanOrEqual(Date.now() + 60000);
          approval = { callId: pending.callId, requestDigest: pending.requestDigest };
          expect(['tools.load', 'agent.plan']).toContain(pending.toolName);
          phase = 'respond';
          name = 'session.delegation.respond';
          args = {
            delegationId,
            ...approval,
            ...(!badDecisionSent ? { requestDigest: '0'.repeat(64) } : {}),
            decision: 'approved'
          };
          badDecisionSent = true;
        } else if (result.result.receipt?.state === 'completed') {
          phase = 'result';
          name = 'session.delegations';
        } else {
          name = 'session.delegation.events';
          args = { delegationId, after: cursor };
        }
      } else {
        const row = result.delegations?.find((d: { id: string }) => d.id === delegationId);
        if (row?.state === 'settled') {
          lastResult = row.result;
          expect(JSON.stringify(lastResult)).toContain('authorized-p3-material');
        } else {
          expect(sourceCalls, JSON.stringify(result)).toBeLessThan(35);
          name = 'session.delegations';
        }
      }
      sourceCalls++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = name
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: `task-call-${sourceCalls}`,
                type: 'function',
                function: { name: name.replaceAll('.', '_'), arguments: JSON.stringify(args) }
              }
            ]
          }
        : { role: 'assistant', content: '委托结果已核验' };
      if (name)
        sourceApprovals.observe({
          name: name.replaceAll('.', '_'),
          arguments: JSON.stringify(args)
        });
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
      );
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: name ? 'tool_calls' : 'stop' }] })}\n\n`
      );
      res.end('data: [DONE]\n\n');
    } catch (error) {
      failure ??= error;
      if (!res.headersSent) res.writeHead(500);
      res.end('fixture failed');
    }
  });
  const target = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      expect(JSON.stringify(body.messages)).toContain('authorized-p3-material');
      taskCalls++;
      const expiryCase = JSON.stringify(body.messages).includes('isolated-expiry-case');
      const toolStep = expiryCase ? 1 : taskCalls;
      const names = callableTools(body).map((t: { function: { name: string } }) => t.function.name);
      expect(names.slice().sort()).toEqual(['agent_plan', 'tools_call', 'tools_load']);
      if (taskCalls === 2) expect(names).toContain('agent_plan');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta =
        toolStep <= 2
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: `p3-tool-${taskCalls}`,
                  type: 'function',
                  function: {
                    name: toolStep === 1 ? 'tools_load' : 'agent_plan',
                    arguments: JSON.stringify(
                      toolStep === 1
                        ? { names: ['agent.plan'] }
                        : { steps: [{ text: '核对授权材料', status: 'completed' }] }
                    )
                  }
                }
              ]
            }
          : { role: 'assistant', content: 'authorized-p3-material' };
      if (taskCalls === 3) {
        const last = body.messages.filter((m: { role: string }) => m.role === 'tool').at(-1);
        expect(last?.content).toContain('completed');
      }
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
      );
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: toolStep <= 2 ? 'tool_calls' : 'stop' }] })}\n\n`
      );
      res.end('data: [DONE]\n\n');
    } catch (error) {
      failure ??= error;
      if (!res.headersSent) res.writeHead(500);
      res.end('fixture failed');
    }
  });
  const call = async (
    h: Host,
    method: 'GET' | 'POST',
    url: string,
    payload?: object,
    status = 200
  ) => {
    const r = await h.runtime.app.inject({
      method,
      url,
      headers: h.headers,
      ...(payload ? { payload } : {})
    });
    expect(r.statusCode, r.body).toBe(status);
    return r.json();
  };
  try {
    for (const [h, server] of [
      [a, source],
      [b, target]
    ] as const) {
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      const provider = await call(
        h,
        'POST',
        '/api/v1/model-providers?scope=own',
        {
          providerKey: 'fixture',
          name: 'Task fixture',
          baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
          apiKey: 'isolated-fixture'
        },
        201
      );
      const model = await call(
        h,
        'POST',
        '/api/v1/models?scope=own',
        {
          providerId: provider.data.id,
          modelId: 'fixture',
          name: 'Task fixture',
          upstreamModelId: 'fixture',
          protocol: 'openai.chat'
        },
        201
      );
      await call(h, 'POST', '/api/self/v1/models/default', { defaultModelId: model.data.id });
    }
    const caps = (await call(a, 'GET', '/api/v1/account/permission-activity')).capabilities;
    const allowed = caps.filter((c: { id: string }) =>
      [
        'tools.load',
        'agent.plan',
        'session.targets',
        'session.delegate',
        'session.delegations',
        'session.delegation.cancel',
        'session.delegation.events',
        'session.delegation.respond'
      ].includes(c.id)
    );
    expect(allowed).toHaveLength(8);
    for (const capability of allowed) expect(capability.registered, capability.id).toBe(true);
    const targetCaps = (await call(b, 'GET', '/api/v1/account/permission-activity')).capabilities;
    const enabledTargetCaps = targetCaps.filter((c: { id: string }) =>
      ['tools.load', 'agent.plan'].includes(c.id)
    );
    expect(enabledTargetCaps).toHaveLength(2);
    for (const capability of enabledTargetCaps)
      expect(capability.registered, capability.id).toBe(true);
    const draft = await call(a, 'POST', '/api/v1/session-drafts', {}, 201);
    const accepted = await call(
      a,
      'POST',
      '/api/v1/session-inputs',
      {
        submissionToken: draft.submissionToken,
        projectId: a.projectId,
        kind: 'advance',
        text: '委托已授权设备处理上下文并取回结果',
        executionOptions: { taskMode: 'execute' }
      },
      202
    );
    await expect
      .poll(
        async () => {
          if (failure) return true;
          const view = await call(a, 'GET', '/api/v1/sessions/' + accepted.sessionId);
          const sourceRunId = view.session.mainRunId;
          // Observe the exact pending item answered by the human HTTP call, not an earlier polling snapshot.
          await sourceApprovals.answer(async (method, url, payload) => {
            if (method !== 'POST') return call(a, method, url, payload);
            const callId = url.slice(url.lastIndexOf('/') + 1);
            const pending = await a.runtime.runtime.context.sqliteDatabase.query(
              "SELECT call_id,tool_name,reason,arguments_digest FROM agent_run_tool_approvals WHERE run_id=? AND call_id=? AND status='pending'",
              [sourceRunId, callId]
            );
            expect(pending.rows).toHaveLength(1);
            const item = pending.rows[0]!;
            expect(item.tool_name).toBe('session.delegation.respond');
            expect(item.reason).toBe('operation-confirmation');
            expect(payload).toMatchObject({
              requestDigest: item.arguments_digest,
              decision: 'approved'
            });
            expect(taskCalls).toBeLessThan(3);
            const dispatch = await a.runtime.runtime.context.sqliteDatabase.query(
              'SELECT call_id FROM agent_call_correlations WHERE run_id=? AND call_id=?',
              [sourceRunId, 'tool:' + callId]
            );
            expect(dispatch.rows).toHaveLength(0);
            const response = await call(a, method, url, payload);
            const decided = await a.runtime.runtime.context.sqliteDatabase.query(
              'SELECT status,arguments_digest,decided_by FROM agent_run_tool_approvals WHERE run_id=? AND call_id=?',
              [sourceRunId, callId]
            );
            expect(decided.rows[0]).toMatchObject({
              status: 'approved',
              arguments_digest: item.arguments_digest
            });
            expect(decided.rows[0]?.decided_by).toBeTruthy();
            humanApproved.add(callId);
            return response;
          }, sourceRunId);
          const run = await a.runtime.runs!.store.getRun(sourceRunId);
          return run?.status === 'succeeded' || run?.status === 'failed';
        },
        { timeout: 45000 }
      )
      .toBe(true)
      .catch(async (cause) => {
        const facts = async (host: Host) => ({
          runs: (
            await host.runtime.runtime.context.sqliteDatabase.query(
              "SELECT id,status,failure,json_extract(input,'$.tools') AS input_tools,json_extract(binding,'$.bindingId') AS binding_id,(SELECT json_group_array(json_extract(value,'$.capability')) FROM json_each(agent_runs.binding,'$.tools')) AS bound_tools FROM agent_runs"
            )
          ).rows,
          approvals: (
            await host.runtime.runtime.context.sqliteDatabase.query(
              'SELECT run_id,call_id,tool_name,status,reason,requested_at,expires_at,decided_at,decided_by FROM agent_run_tool_approvals'
            )
          ).rows,
          calls: (
            await host.runtime.runtime.context.sqliteDatabase.query(
              'SELECT run_id,call_id,kind,provider_or_tool,dispatch_state FROM agent_call_correlations'
            )
          ).rows,
          inbox: (
            await host.runtime.runtime.context.sqliteDatabase.query(
              'SELECT order_key,state,reject_reason,run_id FROM delegation_inbox_orders'
            )
          ).rows
        });
        throw new Error(
          JSON.stringify({
            cause: String(cause),
            sourceCalls,
            taskCalls,
            phase,
            source: await facts(a),
            target: await facts(b)
          })
        );
      });
    if (failure) throw failure;
    const view = await call(a, 'GET', '/api/v1/sessions/' + accepted.sessionId);
    const submittedRun = await a.runtime.runs!.store.getRun(view.session.mainRunId);
    expect(
      submittedRun?.status,
      JSON.stringify({
        failure: submittedRun?.failure,
        context: submittedRun?.input.sessionContext
      })
    ).toBe('succeeded');
    expect(lastResult).toBeDefined();
    expect(taskCalls).toBe(3);
    const initiator = (await a.runtime.delegationInitiator!())!;
    const orders = await new SqlDelegationOutboxStore(
      sqliteEngine(a.runtime.runtime.context.sqliteDatabase)
    ).listBySession(initiator.tenantId, accepted.sessionId);
    expect(orders).toHaveLength(1);
    const order = orders[0]!;
    const sourceOrder = {
      protocolVersion: 1,
      identity: {
        orderKey: order.orderKey,
        initiatorScope: order.initiatorScope,
        initiatorSeq: order.initiatorSeq,
        orderDigest: order.orderDigest
      },
      payload: order.payload
    };
    const receipt = (await raw('submit', sourceOrder, token)) as {
      receipt: { runId: string; state: string };
    };
    expect(receipt.receipt.state).toBe('completed');
    const run = await b.runtime.runs!.store.getRun(receipt.receipt.runId);
    expect(run?.tenantId).not.toBe(initiator.tenantId);
    expect(run?.input.principal?.subject.kind).toBe('user');
    expect(run?.input.tools).toEqual(['tools.load', 'agent.plan']);
    // Durable replay after both hosts restart returns the same run and result.
    await a.restart();
    await b.restart();
    expect(await raw('submit', sourceOrder, token)).toMatchObject({ receipt: { runId: run!.id } });
    expect(await raw('result', { protocolVersion: 1, orderKey: order.orderKey }, token)).toEqual({
      status: 'loaded',
      value: 'authorized-p3-material'
    });
    expect(taskCalls).toBe(3);
    expect(
      await raw(
        'respond',
        { protocolVersion: 1, orderKey: order.orderKey, ...approval, decision: 'approved' },
        token
      )
    ).toMatchObject({ outcome: 'duplicate' });
    const invalidMaterials = { ...order.payload, materialsDigest: 'changed' };
    await expect(
      raw(
        'submit',
        {
          ...sourceOrder,
          payload: invalidMaterials,
          identity: {
            ...sourceOrder.identity,
            orderKey: 'delegation:' + newEntityId(),
            orderDigest: delegationOrderDigest(invalidMaterials)
          }
        },
        token
      )
    ).rejects.toThrow('peer_task_materials_digest_mismatch');
    const wider = {
      ...order.payload,
      authorityCeiling: {
        ...(order.payload.authorityCeiling as object),
        capabilities: ['project.files.write']
      }
    };
    await expect(
      raw(
        'submit',
        {
          ...sourceOrder,
          payload: wider,
          identity: {
            ...sourceOrder.identity,
            orderKey: 'delegation:' + newEntityId(),
            orderDigest: delegationOrderDigest(wider)
          }
        },
        token
      )
    ).rejects.toThrow('peer_task_capability_denied');
    const onward = await b.command<PeerGrantView>('grant', {
      pairingId,
      resourceId: pair.peerDeviceId,
      action: 'task.execute',
      execution: {
        maxCalls: 6,
        runDeadlineMs: 60000,
        budgetCents: 1000,
        capabilities: ['session.delegate']
      },
      purpose: 'isolated onward-delegation denial',
      ttlSeconds: 3600
    });
    const onwardCredential = (await a.service.call(pair, '/v1/credentials', {
      version: 1,
      pairingId,
      grantId: onward.id
    })) as { token: string };
    const onwardPayload = {
      ...order.payload,
      authorityCeiling: {
        ...(order.payload.authorityCeiling as object),
        capabilities: ['session.delegate']
      }
    };
    await expect(
      raw(
        'submit',
        {
          ...sourceOrder,
          payload: onwardPayload,
          identity: {
            ...sourceOrder.identity,
            orderKey: 'delegation:' + newEntityId(),
            orderDigest: delegationOrderDigest(onwardPayload)
          }
        },
        onwardCredential.token,
        onward.id
      )
    ).rejects.toThrow('peer_task_capability_denied');
    expect(dependencyObserved).toBe(true);
    expect(firstChunkReads).toBe(1);
    expect(decisionSent).toBe(true);
    expect(responded.size).toBe(2);
    expect(humanApproved.size).toBe(3);
    expect(badDecisionSent).toBe(true);
    const eventPage = (await raw(
      'events',
      { protocolVersion: 1, orderKey: order.orderKey, after: cursor, limit: 20, waitMs: 0 },
      token
    )) as { cursor: number; snapshotRequired: boolean };
    expect(eventPage.cursor).toBeGreaterThanOrEqual(cursor);
    expect(eventPage.snapshotRequired).toBe(false);
    expect(
      await raw(
        'events',
        { protocolVersion: 1, orderKey: order.orderKey, after: 999999, limit: 20, waitMs: 0 },
        token
      )
    ).toMatchObject({ snapshotRequired: true });
    const targetRun = await b.runtime.runs!.store.getRun(run!.id);
    expect(targetRun?.input.tools).toEqual(['tools.load', 'agent.plan']);
    expect(targetRun?.binding?.tools.map((tool) => tool.capability)).toEqual([
      'tools.load',
      'agent.plan'
    ]);
    expect(targetRun?.input.prompt).toContain('authorized-p3-material');
    const events = await b.runtime.runs!.store.listEvents(run!.id, 0, 100);
    expect(events.events.length).toBeGreaterThan(0);
    expect(order.payload.materials).toBeInstanceOf(Array);
    const expiryGrant = await b.command<PeerGrantView>('grant', {
      pairingId,
      resourceId: pair.peerDeviceId,
      action: 'task.execute',
      execution: {
        maxCalls: 6,
        runDeadlineMs: 10000,
        budgetCents: 1000,
        capabilities: ['tools.load', 'agent.plan'],
        respond: true,
        approvalMode: 'always_ask'
      },
      purpose: 'isolated approval deadline',
      ttlSeconds: 3600
    });
    const expiryCredential = (await a.service.call(pair, '/v1/credentials', {
      version: 1,
      pairingId,
      grantId: expiryGrant.id
    })) as { token: string };
    const expiryRaw = (path: string, body: object) =>
      raw(path, body, expiryCredential.token, expiryGrant.id);
    const expiryOrderKey = 'delegation:' + newEntityId();
    const expiryDeadline = Date.now() + 5000;
    const expiryPayload = {
      ...order.payload,
      taskPrompt: 'authorized-p3-material isolated-expiry-case',
      materials: null,
      materialsDigest: null,
      context: null,
      authorityCeiling: {
        capabilities: ['tools.load', 'agent.plan'],
        budget: { maxCalls: 6, runDeadlineMs: 5000, maxAttemptsPerCall: 1 }
      },
      delegationRef: newEntityId(),
      hardDeadline: expiryDeadline
    };
    const expiryReceipt = (await expiryRaw('submit', {
      protocolVersion: 1,
      identity: {
        orderKey: expiryOrderKey,
        initiatorScope: order.initiatorScope,
        initiatorSeq: order.initiatorSeq + 1,
        orderDigest: delegationOrderDigest(expiryPayload)
      },
      payload: expiryPayload
    })) as { receipt: { runId: string } };
    let expiring: { callId: string; requestDigest: string; expiresAt: string } | undefined;
    await expect
      .poll(
        async () => {
          const page = (await expiryRaw('events', {
            protocolVersion: 1,
            orderKey: expiryOrderKey,
            after: 0,
            limit: 20,
            waitMs: 0
          })) as { approvals: { callId: string; requestDigest: string; expiresAt: string }[] };
          expiring = page.approvals[0];
          return Boolean(expiring);
        },
        { timeout: 4000, interval: 100 }
      )
      .toBe(true);
    expect(Date.parse(expiring!.expiresAt)).toBe(expiryDeadline);
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, expiryDeadline - Date.now() + 50))
    );
    await expect(
      expiryRaw('respond', {
        protocolVersion: 1,
        orderKey: expiryOrderKey,
        callId: expiring!.callId,
        requestDigest: expiring!.requestDigest,
        decision: 'approved'
      })
    ).rejects.toThrow('peer_task_authority_revoked');
    expect(
      await expiryRaw('events', {
        protocolVersion: 1,
        orderKey: expiryOrderKey,
        after: 0,
        limit: 20,
        waitMs: 0
      })
    ).toMatchObject({ approvals: [] });
    await expect
      .poll(async () => (await b.runtime.runs!.store.getRun(expiryReceipt.receipt.runId))?.status, {
        timeout: 5000
      })
      .toBe('canceled');
    expect(taskCalls).toBe(4);
    await b.command('revoke-grant', { pairingId, grantId: grant.id });
    await expect(
      raw(
        'events',
        { protocolVersion: 1, orderKey: order.orderKey, after: cursor, limit: 20, waitMs: 0 },
        token
      )
    ).rejects.toThrow('peer_resource_denied');
    await expect(
      raw(
        'respond',
        { protocolVersion: 1, orderKey: order.orderKey, ...approval, decision: 'approved' },
        token
      )
    ).rejects.toThrow('peer_resource_denied');
    expect((await a.post('/api/v1/connectors/devices/lan/task-submit')).statusCode).toBe(404);
  } finally {
    await Promise.all(
      [source, target].map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          })
      )
    );
  }
}, 90000);

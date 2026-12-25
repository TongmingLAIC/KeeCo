import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { callableTools } from '../scripts/acceptance/native-tool-result.mjs';
import { createServer, type ServerResponse } from 'node:http';
import {
  SqlDelegationOutboxStore,
  delegationOrderDigest,
  openSqliteHandoffStore,
  AuthorityHandoffCoordinator,
  buildManifest
} from '@keeco/session';
import { newEntityId } from '@keeco/ids';
import { sqliteEngine } from '@keeco/storage';
import { configSchema } from '@keeco/config';
import type { PeerConnectionsStatus, PeerGrantView } from '@keeco/contracts';
import { startPersonalLocal, type PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { parseNativePeerToolJson } from './helpers/native-peer-tool.js';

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

// Two complete hosts and five restarts exercise durable delegation recovery.
it('delegates through native session tools, independent accounts, pinned TLS and original inbox/outbox/run ledgers', async () => {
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
    execution: { maxCalls: 4, runDeadlineMs: 60000, budgetCents: 1000 },
    purpose: 'isolated native delegation',
    ttlSeconds: 3600
  });
  await expect(a.command('resource-grants', { pairingId })).resolves.toMatchObject({
    grants: [{ id: grant.id, pairingId, action: 'task.execute', execution: grant.execution }]
  });
  const credential = (await a.service.call(pair, '/v1/credentials', {
    version: 1,
    pairingId,
    grantId: grant.id
  })) as { token: string };
  const token = credential.token;
  let taskCalls = 0,
    sourceCalls = 0,
    targetScope = '',
    delegationId = '',
    lastResult: unknown;
  let failure: unknown;
  let holdTarget = false;
  let heldResponse: ServerResponse | undefined;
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
            'session.delegation.cancel'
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
          context: { value: 'pinned-context-42' }
        };
      } else if (sourceCalls === 3) {
        expect(result.delegationId, JSON.stringify(result)).toBeTruthy();
        delegationId = result.delegationId;
        expect(delegationId).toMatch(
          /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/
        );
        name = 'session.delegations';
      } else {
        expect(sourceCalls, JSON.stringify(result)).toBeLessThan(18);
        const row = result.delegations?.find((d: { id: string }) => d.id === delegationId);
        if (row?.state === 'settled') {
          lastResult = row.result;
          expect(JSON.stringify(lastResult)).toContain('pinned-context-42');
        } else {
          expect(row?.state, JSON.stringify(result)).not.toBe('failed');
          await new Promise((resolve) => setTimeout(resolve, 800));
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
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
      );
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: name ? 'tool_calls' : 'stop' }] })}\n\n`
      );
      res.end('data: [DONE]\n\n');
    } catch (error) {
      failure ??= error;
      res.writeHead(500);
      res.end('fixture failed');
    }
  });
  const target = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      expect(JSON.stringify(body.messages)).toContain('pinned-context-42');
      const sealed = (
        await b.runtime.runtime.context.sqliteDatabase.query(
          "SELECT id,status,json_extract(input,'$.tools') AS input_tools,json_extract(binding,'$.bindingId') AS binding_id,(SELECT json_group_array(json_extract(value,'$.capability')) FROM json_each(agent_runs.binding,'$.tools')) AS bound_tools FROM agent_runs"
        )
      ).rows;
      expect(
        body.tools ?? [],
        JSON.stringify({
          sealed,
          visible: callableTools(body).map(
            (tool: { function: { name: string } }) => tool.function.name
          )
        })
      ).toHaveLength(0);
      taskCalls++;
      if (holdTarget) {
        heldResponse = res;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': held isolated task\n\n');
        return;
      }
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'pinned-context-42' }, finish_reason: null }] })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`
        );
        res.end('data: [DONE]\n\n');
      } else
        res.end(
          JSON.stringify({
            choices: [
              {
                message: { role: 'assistant', content: 'pinned-context-42' },
                finish_reason: 'stop'
              }
            ]
          })
        );
    } catch (error) {
      failure ??= error;
      res.writeHead(500);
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
        'session.targets',
        'session.delegate',
        'session.delegations',
        'session.delegation.cancel'
      ].includes(c.id)
    );
    expect(allowed).toHaveLength(5);
    for (const capability of allowed) expect(capability.registered, capability.id).toBe(true);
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
          const run = await a.runtime.runs!.store.getRun(view.session.mainRunId);
          return run?.status === 'succeeded' || run?.status === 'failed';
        },
        { timeout: 45000 }
      )
      .toBe(true);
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
    expect(taskCalls).toBe(1);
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
    expect(run?.input.tools).toEqual([]);
    expect(run?.binding?.tools).toEqual([]);
    // Durable replay after both hosts restart returns the same run and result.
    await a.restart();
    await b.restart();
    expect(await raw('submit', sourceOrder, token)).toMatchObject({ receipt: { runId: run!.id } });
    expect(await raw('result', { protocolVersion: 1, orderKey: order.orderKey }, token)).toEqual({
      status: 'loaded',
      value: 'pinned-context-42'
    });
    expect(taskCalls).toBe(1);
    const changed = { ...sourceOrder, payload: { ...order.payload, taskPrompt: 'different' } };
    await expect(raw('submit', changed, token)).rejects.toThrow('peer_task_digest_mismatch');
    changed.identity = { ...changed.identity, orderDigest: delegationOrderDigest(changed.payload) };
    await expect(raw('submit', changed, token)).rejects.toThrow('peer_task_order_conflict');
    const cancelKey = 'delegation:' + newEntityId();
    expect(await raw('cancel', { protocolVersion: 1, orderKey: cancelKey }, token)).toMatchObject({
      outcome: 'cancel_pending'
    });
    await b.restart();
    const canceled = {
      ...sourceOrder,
      identity: {
        ...sourceOrder.identity,
        orderKey: cancelKey,
        initiatorSeq: order.initiatorSeq + 1
      }
    };
    expect(await raw('submit', canceled, token)).toMatchObject({
      receipt: { state: 'cancel_barred', runId: null }
    });
    expect(taskCalls).toBe(1);
    const materials = {
      ...order.payload,
      materials: { attachmentId: newEntityId() },
      materialsDigest: 'unverified'
    };
    await expect(
      raw(
        'submit',
        {
          ...sourceOrder,
          payload: materials,
          identity: {
            ...sourceOrder.identity,
            orderKey: 'delegation:' + newEntityId(),
            orderDigest: delegationOrderDigest(materials)
          }
        },
        token
      )
    ).rejects.toThrow('peer_request_invalid');
    await b.command('revoke-grant', { pairingId, grantId: grant.id });
    await expect(
      raw('result', { protocolVersion: 1, orderKey: order.orderKey }, token)
    ).rejects.toThrow('peer_resource_denied');
    expect((await a.post('/api/v1/connectors/devices/lan/task-submit')).statusCode).toBe(404);
    grant = await b.command<PeerGrantView>('grant', {
      pairingId,
      resourceId: pair.peerDeviceId,
      action: 'task.execute',
      execution: { maxCalls: 2, runDeadlineMs: 60000, budgetCents: 100 },
      purpose: 'isolated revoke during execution',
      ttlSeconds: 3600
    });
    const fresh = (await a.service.call(pair, '/v1/credentials', {
      version: 1,
      pairingId,
      grantId: grant.id
    })) as { token: string };
    holdTarget = true;
    const pendingPayload = { ...order.payload, hardDeadline: Date.now() + 30000 };
    const running = (await raw(
      'submit',
      {
        protocolVersion: 1,
        identity: {
          ...sourceOrder.identity,
          orderKey: 'delegation:' + newEntityId(),
          initiatorSeq: order.initiatorSeq + 10,
          orderDigest: delegationOrderDigest(pendingPayload)
        },
        payload: pendingPayload
      },
      fresh.token
    )) as { receipt: { runId: string } };
    await expect.poll(() => Boolean(heldResponse), { timeout: 10000 }).toBe(true);
    await b.command('revoke-grant', { pairingId, grantId: grant.id });
    await expect
      .poll(async () => (await b.runtime.runs!.store.getRun(running.receipt.runId))?.status, {
        timeout: 10000
      })
      .toBe('canceled');
    expect((await b.runtime.runs!.store.getRun(running.receipt.runId))?.budget.maxCalls).toBe(2);
    expect(taskCalls).toBe(2);
    grant = await b.command<PeerGrantView>('grant', {
      pairingId,
      resourceId: pair.peerDeviceId,
      action: 'task.execute',
      execution: { maxCalls: 2, runDeadlineMs: 60000, budgetCents: 100 },
      purpose: 'isolated source offline',
      ttlSeconds: 3600
    });
    const offlineCredential = (await a.service.call(pair, '/v1/credentials', {
      version: 1,
      pairingId,
      grantId: grant.id
    })) as { token: string };
    heldResponse?.destroy();
    heldResponse = undefined;
    const offlinePayload = { ...order.payload, hardDeadline: Date.now() + 30000 };
    const offlineKey = 'delegation:' + newEntityId();
    const offline = (await raw(
      'submit',
      {
        protocolVersion: 1,
        identity: {
          ...sourceOrder.identity,
          orderKey: offlineKey,
          initiatorSeq: order.initiatorSeq + 20,
          orderDigest: delegationOrderDigest(offlinePayload)
        },
        payload: offlinePayload
      },
      offlineCredential.token
    )) as { receipt: { runId: string } };
    await expect.poll(() => Boolean(heldResponse), { timeout: 10000 }).toBe(true);
    await a.close();
    heldResponse!.write(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'pinned-context-42' }, finish_reason: null }] })}\n\n`
    );
    heldResponse!.write(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`
    );
    heldResponse!.end('data: [DONE]\n\n');
    await expect
      .poll(async () => (await b.runtime.runs!.store.getRun(offline.receipt.runId))?.status, {
        timeout: 10000
      })
      .toBe('succeeded');
    await a.restart();
    expect(
      await raw('result', { protocolVersion: 1, orderKey: offlineKey }, offlineCredential.token)
    ).toEqual({ status: 'loaded', value: 'pinned-context-42' });
    expect(taskCalls).toBe(3);
    const sealedRun = await b.runtime.runs!.store.getRun(offline.receipt.runId);
    const handoffs = await openSqliteHandoffStore(b.runtime.runtime.context.sqliteDatabase);
    const coordinator = new AuthorityHandoffCoordinator(handoffs);
    const transferId = newEntityId();
    await coordinator.request({
      transferId,
      tenantId: sealedRun!.tenantId,
      resourceKind: 'session',
      resourceId: order.payload.sessionRef,
      source: { nodeId: pair.peerDeviceId, epoch: 0 },
      target: { nodeId: pair.localDeviceId, epoch: 0 }
    });
    await coordinator.validate(transferId);
    await coordinator.freeze(transferId);
    await coordinator.snapshotReady(transferId, {
      finalCursor: null,
      finalRevision: 1,
      manifest: buildManifest({ governance: { policyRevision: 1, source: 'isolated-owner' } })
    });
    await coordinator.prepare(transferId);
    await coordinator.seal(transferId);
    const sealedPayload = { ...order.payload, hardDeadline: Date.now() + 30000 };
    const sealedOrder = {
      protocolVersion: 1,
      identity: {
        ...sourceOrder.identity,
        orderKey: 'delegation:' + newEntityId(),
        initiatorSeq: order.initiatorSeq + 30,
        orderDigest: delegationOrderDigest(sealedPayload)
      },
      payload: sealedPayload
    };
    expect(await raw('submit', sealedOrder, offlineCredential.token)).toMatchObject({
      kind: 'rejected',
      receipt: { state: 'rejected', runId: null }
    });
    await b.restart();
    expect(await raw('submit', sealedOrder, offlineCredential.token)).toMatchObject({
      receipt: { state: 'rejected', runId: null }
    });
    expect(taskCalls).toBe(3);
  } finally {
    heldResponse?.destroy();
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
}, 240_000);

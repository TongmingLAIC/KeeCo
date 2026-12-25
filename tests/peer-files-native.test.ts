import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { callableTools } from '../scripts/acceptance/native-tool-result.mjs';
import { createServer } from 'node:http';
import { zipFromParts } from '@keeco/office-kernel';
import { newEntityId } from '@keeco/ids';
import { configSchema } from '@keeco/config';
import type { PeerConnectionsStatus, PeerGrantView } from '@keeco/contracts';
import { startPersonalLocal, type PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { setLocalPluginAvailability } from './helpers/local-application-permissions.js';
import { expectedToolApprovals } from './fixtures/expected-tool-approvals.js';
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
      cookieName: 'isolated_peer_files_' + label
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
    userAgent: 'isolated-peer-files'
  });
  const token = boot.token,
    accountId = boot.owner.ownerId;
  const headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: `isolated_peer_files_${label}=${token}`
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

it('discovers, authorizes and consumes peer materials through real native runs; resumes in the original session without a manual transfer route', async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-peer-native-'));
  a = await host('source');
  b = await host('receiver');
  const invite = await a.command<{ code: string }>('invite');
  const joined = await b.command<{ pairingId: string }>('join', { code: invite.code });
  pairingId = joined.pairingId;
  await a.command('decide', { pairingId, approve: true });
  await b.command('sync', { pairingId });
  grant = await a.command<PeerGrantView>('grant', {
    pairingId,
    resourceId: (await a.status()).device!.deviceId,
    action: 'project.files.read',
    scope: { projectId: a.projectId, pathPrefix: 'shared' },
    purpose: 'native materials',
    ttlSeconds: 3600
  });
  const encode = (value: string) => new TextEncoder().encode(value);
  await writeFile(
    join(a.directory, 'project', 'shared', 'hello.docx'),
    zipFromParts({
      '[Content_Types].xml': encode(
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
      ),
      'word/document.xml': encode(
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>authorized native material</w:t></w:r></w:p></w:body></w:document>'
      )
    })
  );
  const bytes = Buffer.alloc(1048576, 97);
  await writeFile(join(a.directory, 'project', 'shared', 'resume.txt'), bytes);
  const ids = [
    'device.files.devices',
    'device.files.grants',
    'device.files.list',
    'device.material.receive',
    'device.material.status',
    'device.material.resume',
    'device.material.abort'
  ];
  type Result = {
    items: unknown[];
    entries: { name: string }[];
    id: string;
    state: string;
    receivedBytes: number;
    artifactId: string | null;
    material: { attachmentId: string; contentDigest: string };
    text?: string;
  };
  type Step = (
    result: Result,
    names: string[]
  ) =>
    | { name: string; arguments: string }
    | void
    | Promise<{ name: string; arguments: string } | void>;
  const approvals = expectedToolApprovals(['device.material.receive', 'device.material.resume']);
  const invoke = (name: string, input: object) => ({
    name: name.replaceAll('.', '_'),
    arguments: JSON.stringify(input)
  });
  let steps: Step[] = [],
    index = 0,
    failure: unknown;
  const wire = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              { message: { role: 'assistant', content: '材料核验' }, finish_reason: 'stop' }
            ]
          })
        );
        return;
      }
      const names = callableTools(body).map((t: { function: { name: string } }) => t.function.name);
      const last = body.messages.filter((m: { role: string }) => m.role === 'tool').at(-1);
      let result = {} as Result;
      if (last) {
        try {
          result = parseNativePeerToolJson(last);
        } catch {
          result = { text: last.content } as Result;
        }
      }
      expect(index).toBeLessThan(steps.length);
      const call = await steps[index++]!(result, names);
      approvals.observe(call || undefined);
      if (call) expect(names).toContain(call.name);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = call
        ? {
            role: 'assistant',
            tool_calls: [{ index: 0, id: `peer-call-${index}`, type: 'function', function: call }]
          }
        : { role: 'assistant', content: '材料核验完成' };
      for (const choice of [
        { index: 0, delta, finish_reason: null },
        { index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }
      ])
        res.write(`data: ${JSON.stringify({ choices: [choice] })}\n\n`);
      res.end('data: [DONE]\n\n');
    } catch (error) {
      failure ??= error;
      res.writeHead(500);
      res.end('fixture failed');
    }
  });
  const call = async (method: 'GET' | 'POST', url: string, payload?: object, status = 200) => {
    const r = await b.runtime.app.inject({
      method,
      url,
      headers: b.headers,
      ...(payload ? { payload } : {})
    });
    expect(r.statusCode, r.body).toBe(status);
    return r.json();
  };
  const runFlow = async (flow: Step[], mode = 'execute', sessionId?: string) => {
    steps = flow;
    index = 0;
    approvals.reset();
    failure = undefined;
    const draft = await call('POST', '/api/v1/session-drafts', {}, 201);
    const accepted = await call(
      'POST',
      '/api/v1/session-inputs',
      {
        submissionToken: draft.submissionToken,
        ...(sessionId ? { sessionId } : { projectId: b.projectId }),
        kind: 'advance',
        text: '按已有授权获取任务需要的设备材料',
        executionOptions: { taskMode: mode }
      },
      202
    );
    let runId = '';
    await expect
      .poll(
        async () => {
          if (failure) throw failure;
          const session = await call('GET', `/api/v1/sessions/${accepted.sessionId}`);
          runId = session.session.mainRunId;
          await approvals.answer(call, runId);
          return (await b.runtime.runs!.store.getRun(runId))?.status;
        },
        { timeout: 45000 }
      )
      .toBe('succeeded')
      .catch(async (error: unknown) => {
        const approvals = await call('GET', `/api/v1/runs/${runId}/approvals`);
        const calls = await b.runtime.runs!.store.listCalls(runId);
        throw new Error(
          `peer fixture did not settle: ${JSON.stringify({
            index,
            expectedSteps: flow.length,
            approvals: approvals.approvals.map(
              (item: { capabilityId: string; status: string; actionable: boolean }) => ({
                capability: item.capabilityId,
                status: item.status,
                actionable: item.actionable
              })
            ),
            calls: calls.map((item) => ({
              kind: item.kind,
              capability: item.capabilityId,
              status: item.status
            }))
          })}`,
          { cause: error }
        );
      });
    expect(index).toBe(flow.length);
    return { sessionId: accepted.sessionId as string, runId };
  };
  try {
    await new Promise<void>((done) => wire.listen(0, '127.0.0.1', done));
    const provider = await call(
      'POST',
      '/api/v1/model-providers?scope=own',
      {
        providerKey: 'fixture',
        name: 'Native material fixture',
        baseUrl: `http://127.0.0.1:${(wire.address() as { port: number }).port}/v1`,
        apiKey: 'fixture-only'
      },
      201
    );
    const model = await call(
      'POST',
      '/api/v1/models?scope=own',
      {
        providerId: provider.data.id,
        modelId: 'fixture',
        name: 'Native material fixture',
        upstreamModelId: 'fixture',
        protocol: 'openai.chat'
      },
      201
    );
    await call('POST', '/api/self/v1/models/default', { defaultModelId: model.data.id });
    await setLocalPluginAvailability(b.runtime, b.headers, b.accountId, 'files', ['files.read']);
    await setLocalPluginAvailability(b.runtime, b.headers, b.accountId, 'documents', [
      'documents.read'
    ]);
    const capabilities = (await call('GET', '/api/v1/account/permission-activity')).capabilities;
    const grantIds = ['tools.load', ...ids];
    const grants = capabilities.filter((c: { id: string }) => grantIds.includes(c.id));
    expect(grants).toHaveLength(grantIds.length);
    await runFlow(
      [
        () => invoke('tools.load', { names: ['device.material.receive'] }),
        (result, names) => {
          expect(names).not.toContain('device_material_receive');
          expect(JSON.stringify(result)).toContain('Only tools currently available');
        }
      ],
      'ask'
    );
    let material: Result['material'];
    const completed = await runFlow([
      () => invoke('tools.load', { names: [...ids, 'session.attachment.read'] }),
      () => invoke('device.files.devices', {}),
      (result) => {
        expect(result.items).toContainEqual(expect.objectContaining({ pairingId }));
        return invoke('device.files.grants', { pairingId });
      },
      (result) => {
        expect(result.items).toContainEqual(
          expect.objectContaining({
            id: grant.id,
            scope: { projectId: a.projectId, pathPrefix: 'shared' }
          })
        );
        return invoke('device.files.list', { pairingId, grantId: grant.id, prefix: 'shared' });
      },
      (result) => {
        expect(result.entries.map((e) => e.name)).toContain('hello.docx');
        return invoke('device.material.receive', {
          pairingId,
          grantId: grant.id,
          path: 'shared/hello.docx'
        });
      },
      (result) => {
        expect(result.state, JSON.stringify(result)).toBe('committed');
        material = result.material;
        return invoke('session.attachment.read', {
          attachmentId: material!.attachmentId,
          digest: material!.contentDigest,
          mode: 'structure'
        });
      },
      (result) => {
        expect(JSON.stringify(result)).toContain('authorized native material');
      }
    ]);
    const receiveTool = b.runtime.runtime.context.peerFiles.tools.find(
      (t) => t.id === 'device.material.receive'
    )!;
    expect(
      receiveTool.schema.safeParse({
        pairingId,
        grantId: grant.id,
        path: 'shared/hello.docx',
        requestKey: 'model-invented'
      }).success
    ).toBe(false);
    const completedRun = (await b.runtime.runs!.store.getRun(completed.runId))!;
    await expect(
      receiveTool.run(
        { pairingId, grantId: grant.id, path: 'shared/hello.docx' },
        completedRun,
        new AbortController().signal,
        { callId: newEntityId() }
      )
    ).rejects.toThrow('peer_execution_authority_invalid');
    const originalCall = b.service.call.bind(b.service);
    const settings = (await a.status()).settings!;
    let requested = 0;
    b.service.call = async (...args: Parameters<typeof originalCall>) => {
      if (args[1] === '/v1/files/chunk' && ++requested === 4)
        await a.command('configure', { ...settings, label: 'source', enabled: false });
      return originalCall(...args);
    };
    let transferId = '';
    const interrupted = await runFlow([
      () => invoke('tools.load', { names: ids }),
      () =>
        invoke('device.material.receive', {
          pairingId,
          grantId: grant.id,
          path: 'shared/resume.txt'
        }),
      (result) => {
        expect(result.state, JSON.stringify(result)).toBe('paused');
        expect(result.receivedBytes).toBe(3 * 262144);
        expect(result.artifactId).toBeNull();
        transferId = result.id;
      }
    ]);
    await b.restart();
    await a.restart();
    await a.command('configure', { ...settings, label: 'source', enabled: true });
    // A new native run in the same session resumes only the missing block.
    const resumed: number[] = [];
    const afterRestart = b.service.call.bind(b.service);
    b.service.call = async (...args: Parameters<typeof afterRestart>) => {
      if (args[1] === '/v1/files/chunk') resumed.push((args[2] as { index: number }).index);
      return afterRestart(...args);
    };
    await runFlow([
      () => invoke('tools.load', { names: ids }),
      () => invoke('device.material.status', {}),
      (result) => {
        expect(result.items).toHaveLength(0);
        return invoke('device.material.resume', { transferId });
      },
      (result) => {
        expect(JSON.stringify(result)).toContain('peer_resource_denied');
      }
    ]);
    await runFlow(
      [
        () => invoke('tools.load', { names: ids }),
        () => invoke('device.material.status', {}),
        (result) => {
          expect(result.items).toContainEqual(
            expect.objectContaining({ id: transferId, state: 'paused' })
          );
          return invoke('device.material.resume', { transferId });
        },
        async (result) => {
          expect(result.state, JSON.stringify(result)).toBe('committed');
          expect(result.id).toBe(transferId);
          const r = await b.runtime.app.inject({
            url: `/api/v1/artifacts/${result.artifactId}/content`,
            headers: b.headers
          });
          expect(r.statusCode).toBe(404);
          expect(result.material).toMatchObject({
            attachmentId: result.artifactId,
            contentDigest: 'sha256:' + createHash('sha256').update(bytes).digest('hex')
          });
        }
      ],
      'execute',
      interrupted.sessionId
    );
    expect(resumed).toEqual([3]);
    expect(a.accountId).not.toBe(b.accountId);
  } finally {
    wire.closeAllConnections();
    await new Promise<void>((resolve) => wire.close(() => resolve()));
  }
}, 180000);

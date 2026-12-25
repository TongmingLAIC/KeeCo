import {
  approveLocalToolCall,
  setLocalPluginAvailability
} from './helpers/local-application-permissions.js';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { callableToolNames, callableTools } from '../scripts/acceptance/native-tool-result.mjs';
import { strFromU8, unzipSync } from 'fflate';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { SqliteDocumentStore, createDocumentContentStore } from '@keeco/document';
import { resolvePersonalDataRoot } from '@keeco/storage';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { createSessionToolApprovalPolicy } from '@keeco/execution-plane';
import { withoutToolReceipt } from './helpers/native-peer-tool.js';
import { sqliteEngine } from '@keeco/storage/driver';

type Version = { documentId: string; version: number; digest: string };
function versionOf(value: unknown): Version | undefined {
  if (typeof value === 'string') {
    try {
      return versionOf(JSON.parse(withoutToolReceipt(value)));
    } catch {
      return;
    }
  }
  if (!value || typeof value !== 'object') return;
  const row = value as Record<string, unknown>;
  if (
    typeof row.documentId === 'string' &&
    typeof row.version === 'number' &&
    typeof row.digest === 'string'
  )
    return row as Version;
  for (const child of Object.values(row)) {
    const found = versionOf(child);
    if (found) return found;
  }
}
function titleBlock(value: unknown): string | undefined {
  if (typeof value === 'string') {
    try {
      return titleBlock(JSON.parse(withoutToolReceipt(value)));
    } catch {
      return;
    }
  }
  if (!value || typeof value !== 'object') return;
  const row = value as Record<string, unknown>;
  if (row.text === '周末阅读计划' && typeof row.blockId === 'string') return row.blockId;
  return Object.values(row).map(titleBlock).find(Boolean);
}
it.each(['text', 'docx'] as const)(
  'creates, edits and downloads %s through a standalone SQLite Session',
  exerciseOfficeSession,
  180_000
);

async function exerciseOfficeSession(format: 'text' | 'docx') {
  const docx = format === 'docx';
  const text = docx ? '周日下午，整理 3 条读书笔记。' : 'SQLite Office durable content.';
  const finalVersion = docx ? 3 : 2;
  const title = docx ? 'OfficeUse 写入演示.docx' : 'Isolated Office.txt';
  const contents = (bytes: Uint8Array) =>
    docx ? strFromU8(unzipSync(bytes)['word/document.xml']!) : Buffer.from(bytes).toString();
  const root = await mkdtemp(join(tmpdir(), 'keeco-local-office-harness-'));
  // The host keeps document revisions under its data layout, not beside the database.
  const hostDocuments = (database: ConstructorParameters<typeof SqliteDocumentStore>[0]) =>
    new SqliteDocumentStore(
      database,
      createDocumentContentStore({
        directory: resolvePersonalDataRoot(root).documentVersionsRoot,
        s3: null
      })
    );
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  const requests: {
    messages?: { role: string; content?: unknown }[];
    tools?: { function: { name: string } }[];
  }[] = [];
  let completeOnly = false;
  const wire = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    if (!body.stream) {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '隔离文档' }, finish_reason: 'stop' }]
        })
      );
      return;
    }
    const review = (body.messages ?? []).some(
      (message: { role: string; content: unknown }) =>
        message.role === 'system' &&
        JSON.stringify(message.content).includes('Judge this exact proposed tool invocation')
    );
    const schemas = callableTools(body);
    const office = schemas.find(
      (t: { function: { name: string } }) => t.function.name === 'office_use'
    );
    if (office) {
      expect(office.function.description).toContain('text for plain text (.txt)');
      expect(office.function.parameters).toHaveProperty(
        'properties.arguments.properties.format.enum',
        expect.arrayContaining(['text'])
      );
    }
    const discovery = schemas.find(
      (t: { function: { name: string } }) => t.function.name === 'tools_load'
    );
    const saved = (body.messages ?? [])
      .filter((m: { role: string }) => m.role === 'tool')
      .map((m: { content: unknown }) => versionOf(m.content))
      .filter(Boolean)
      .at(-1) as Version | undefined;
    let fn: { name: string; arguments: string } | null = null;
    if (!review && !completeOnly && !office && discovery)
      fn = {
        name: discovery.function.name,
        arguments: JSON.stringify({ names: ['office.use'] })
      };
    else if (!review && !completeOnly && office && (!saved || saved.version < finalVersion))
      fn = {
        name: office.function.name,
        arguments: JSON.stringify(
          saved
            ? {
                operation: 'transact',
                arguments: {
                  documentId: saved.documentId,
                  baseVersion: saved.version,
                  baseDigest: saved.digest,
                  commands: docx
                    ? saved.version === 1
                      ? [{ type: 'insertParagraph', text }]
                      : [
                          {
                            type: 'setRunStyle',
                            blockId: titleBlock(body.messages),
                            bold: true,
                            textColor: '#0000FF'
                          }
                        ]
                    : [
                        {
                          type: 'patchSourceRange',
                          startCharacter: 0,
                          endCharacter: 1,
                          expectedText: '\n',
                          replacement: text + '\n'
                        }
                      ]
                }
              }
            : {
                operation: 'create',
                arguments: {
                  title,
                  format,
                  ...(docx
                    ? {
                        plan: {
                          kind: 'docx',
                          title: '周末阅读计划',
                          blocks: [
                            { type: 'paragraph', text: '周末阅读计划', style: 'Title' },
                            { type: 'paragraph', text: '周六上午，阅读 30 分钟。' }
                          ]
                        }
                      }
                    : {})
                }
              }
        )
      };
    if (
      !review &&
      !completeOnly &&
      office &&
      docx &&
      saved?.version === 2 &&
      !titleBlock(body.messages)
    )
      fn = {
        name: office.function.name,
        arguments: JSON.stringify({
          operation: 'inspect',
          arguments: { documentId: saved.documentId }
        })
      };
    if (requests.length > 16) {
      res.writeHead(400);
      res.end('fixture tool sequence did not settle');
      return;
    }
    const delta = fn
      ? {
          tool_calls: [
            {
              index: 0,
              id: `office-${requests.length}-${office ? 'execute' : 'discover'}`,
              type: 'function',
              function: fn
            }
          ]
        }
      : {
          content: review
            ? JSON.stringify({ choice: 'allow', reason: 'Write the requested paragraph.' })
            : '文档已完成'
        };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: fn ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } })}\n\ndata: [DONE]\n\n`
    );
  });
  await new Promise<void>((done) => wire.listen(0, '127.0.0.1', done));
  const config = configSchema.parse({
    personal: {
      dataRoot: root,
      externalAgents: {
        codex: null,
        claudeCode: null,
        opencode: null,
        zcode: null,
        workbuddy: null
      }
    },
    artifacts: { directory: join(root, 'attachments') },
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_office_harness'
    },
    logging: { level: 'silent' }
  });
  const key = randomBytes(32);
  const options = {
    admissionRuns: true,
    hostKey: {
      id: 'isolated',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  try {
    host = await startPersonalLocal(config, options);
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `${config.identity.cookieName}=${boot.token}`
    };
    const call = async (method: 'GET' | 'POST', url: string, payload?: object, status = 200) => {
      const r = await host!.app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
      expect(r.statusCode, r.body).toBe(status);
      return r.json();
    };
    await setLocalPluginAvailability(host, headers, boot.owner.ownerId, 'sessions', [
      'sessions.create',
      'sessions.send',
      'sessions.read'
    ]);
    const me = await call('GET', '/api/v1/me');
    const provider = await call(
      'POST',
      '/api/v1/model-providers?scope=own',
      {
        providerKey: 'office',
        name: 'Office fixture',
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
        name: 'Fixture',
        upstreamModelId: 'fixture',
        protocol: 'openai.chat'
      },
      201
    );
    await call('POST', '/api/self/v1/models/default', { defaultModelId: model.data.id });
    await setLocalPluginAvailability(host, headers, boot.owner.ownerId, 'documents', [
      'documents.create',
      'documents.edit',
      'documents.read',
      'documents.export'
    ]);
    await setLocalPluginAvailability(host, headers, boot.owner.ownerId, 'files', ['files.read']);
    const draft = await call('POST', '/api/v1/session-drafts', {}, 201);
    const turn = await call(
      'POST',
      '/api/v1/session-inputs',
      {
        submissionToken: draft.submissionToken,
        kind: 'advance',
        text: `Create a new ${format} document containing "${text}" in this conversation.`,
        ...(docx ? { executionOptions: { approvalMode: 'on_risk' } } : {})
      },
      202
    );
    let run: Awaited<ReturnType<NonNullable<typeof host.runs>['store']['getRun']>> = null;
    const completionDeadline = Date.now() + 90_000;
    while (Date.now() < completionDeadline) {
      const row = (
        await host.runtime.context.sqliteDatabase.query(
          'SELECT id FROM agent_runs WHERE session_id=? LIMIT 1',
          [turn.sessionId]
        )
      ).rows[0];
      run = row ? await host.runs!.store.getRun(String(row.id)) : null;
      if (run?.status === 'running' && !docx)
        await approveLocalToolCall(host, headers, run.id, 'office.use');
      if (run && ['succeeded', 'failed', 'canceled'].includes(run.status)) break;
      await new Promise((done) => setTimeout(done, 30));
    }
    expect(
      run?.status,
      JSON.stringify({
        failure: run?.failure,
        requests: requests.length,
        last: requests.slice(-2).map((request) => ({
          tools: callableToolNames(request),
          results: request.messages?.filter((message) => message.role === 'tool').slice(-3)
        }))
      }).slice(0, 12000)
    ).toBe('succeeded');
    const calls = (
      await host.runtime.context.sqliteDatabase.query(
        "SELECT intent,receipt FROM agent_call_correlations WHERE run_id=? AND kind='tool'",
        [run!.id]
      )
    ).rows;
    const receipts = calls.map((row) => JSON.parse(String(row.receipt)));
    const version = receipts.map(versionOf).filter(Boolean).at(-1)!;
    expect(version?.version, JSON.stringify(calls).slice(0, 12000)).toBe(finalVersion);
    expect(calls.filter((row) => JSON.stringify(row.intent).includes('transact'))).toHaveLength(
      docx ? 2 : 1
    );
    const documents = hostDocuments(host.runtime.context.sqliteDatabase);
    const latest = await documents.readDocument(
      { tenantId: me.scope.tenantId, userId: me.scope.userId },
      version.documentId,
      finalVersion
    );
    expect(latest.format).toBe(format);
    expect(contents(latest.content)).toContain(text);
    if (docx) {
      expect(run!.input.approvalMode).toBe('on_risk');
      const approvals = (
        await host.runtime.context.sqliteDatabase.query(
          'SELECT arguments_json, status, decided_by FROM agent_run_tool_approvals WHERE run_id=?',
          [run!.id]
        )
      ).rows;
      expect(approvals).toEqual([]);
      expect(
        requests.filter((request) =>
          JSON.stringify(request.messages?.[0]).includes(
            'Judge this exact proposed tool invocation'
          )
        )
      ).toEqual([]);
      expect(contents(latest.content)).toContain('周末阅读计划');
      expect(contents(latest.content)).toContain('周六上午，阅读 30 分钟。');
      expect(contents(latest.content)).toContain('0000FF');
      expect(contents(latest.content)).toMatch(/<w:b(?:\s|\/|>)/);
    }
    const policy = createSessionToolApprovalPolicy({
      runs: host.runs!.store,
      engine: sqliteEngine(host.runtime.context.sqliteDatabase)
    });
    const waiver = {
      runId: run!.id,
      tenantId: me.scope.tenantId,
      mode: 'on_demand' as const,
      capabilityId: 'office.use',
      arguments: {
        operation: 'transact',
        arguments: {
          documentId: version.documentId,
          baseVersion: finalVersion,
          baseDigest: version.digest
        }
      }
    };
    // Creating a document earlier in the run is not an explicit selection for this edit.
    expect(await policy.waiver(waiver)).toBeNull();
    expect(await policy.waiver({ ...waiver, tenantId: newEntityId() })).toBeNull();
    expect(
      await policy.waiver({
        ...waiver,
        arguments: {
          operation: 'transact',
          arguments: { documentId: newEntityId(), baseVersion: 1, baseDigest: version.digest }
        }
      })
    ).toBeNull();
    completeOnly = true;
    const resourceId = `document:${version.documentId}`;
    await call(
      'POST',
      `/api/v1/sessions/${turn.sessionId}/resource-links`,
      {
        relation: 'working_set',
        resourceId,
        versionRef: `v${finalVersion}`,
        sourceRef: `run:${run!.id}`,
        audience: 'members'
      },
      201
    );
    const manifest = (
      await call(
        'POST',
        `/api/v1/sessions/${turn.sessionId}/delivery-manifests`,
        {
          items: [
            {
              resourceId,
              versionRef: `v${finalVersion}`,
              digest: `sha256:${version.digest.replace(/^sha256:/, '')}`
            }
          ],
          targets: [{ targetId: 'download', kind: 'export', destination: 'download' }]
        },
        201
      )
    ).manifest;
    await call(
      'POST',
      `/api/v1/delivery-manifests/${manifest.manifestId}/execution`,
      { targetId: 'download' },
      409
    );
    await call('POST', `/api/v1/delivery-manifests/${manifest.manifestId}/approval`, {});
    const delivered = (
      await call('POST', `/api/v1/delivery-manifests/${manifest.manifestId}/execution`, {
        targetId: 'download'
      })
    ).manifest;
    expect(delivered.status).toBe('completed');
    expect(delivered.receipts).toHaveLength(1);
    const exportedId = delivered.receipts[0].externalKey;
    const exported = await host.app.inject({
      url: `/api/v1/agent-attachments/download?attachmentId=${exportedId}`,
      headers
    });
    expect(exported.statusCode, exported.body).toBe(200);
    expect(exported.headers['content-type']).toBe('application/x-keeco-export');
    expect(exported.rawPayload.subarray(-latest.content.byteLength)).toEqual(
      Buffer.from(latest.content)
    );
    const documentDownload = await host.app.inject({
      url: `/api/v1/delivery-manifests/${manifest.manifestId}/content?resourceId=${encodeURIComponent(resourceId)}`,
      headers
    });
    expect(documentDownload.statusCode, documentDownload.body.slice(0, 500)).toBe(200);
    expect(contents(documentDownload.rawPayload)).toContain(text);
    const repeated = (
      await call('POST', `/api/v1/delivery-manifests/${manifest.manifestId}/execution`, {
        targetId: 'download'
      })
    ).manifest;
    expect(repeated.receipts).toEqual(delivered.receipts);
    const referenceDraft = await call('POST', '/api/v1/session-drafts', {}, 201);
    await call(
      'POST',
      '/api/v1/session-inputs',
      {
        submissionToken: referenceDraft.submissionToken,
        sessionId: turn.sessionId,
        kind: 'advance',
        text: 'Continue using the pinned document revision.',
        resourceReferences: [{ resourceId, versionRef: `v${finalVersion}` }]
      },
      202
    );
    let referenceRun: Awaited<ReturnType<NonNullable<typeof host.runs>['store']['getRun']>> = null;
    const referenceDeadline = Date.now() + 30_000;
    while (Date.now() < referenceDeadline) {
      const row = (
        await host.runtime.context.sqliteDatabase.query(
          'SELECT id FROM agent_runs WHERE session_id=? ORDER BY created_at DESC LIMIT 1',
          [turn.sessionId]
        )
      ).rows[0];
      referenceRun = row ? await host.runs!.store.getRun(String(row.id)) : null;
      if (
        referenceRun &&
        referenceRun.id !== run!.id &&
        ['succeeded', 'failed', 'canceled'].includes(referenceRun.status)
      )
        break;
      await new Promise((done) => setTimeout(done, 30));
    }
    expect(referenceRun?.status, JSON.stringify(referenceRun?.failure)).toBe('succeeded');
    expect(referenceRun?.id).not.toBe(run!.id);
    expect(JSON.stringify(referenceRun?.input)).toContain(resourceId);
    expect(callableToolNames(requests.at(-1)!)).toEqual(
      expect.arrayContaining(['session_resource_read', 'office_inspect', 'office_transact'])
    );
    await host.close();
    host = await startPersonalLocal(config, options);
    const reopened = hostDocuments(host.runtime.context.sqliteDatabase);
    expect(
      contents(
        (
          await reopened.readDocument(
            { tenantId: me.scope.tenantId, userId: me.scope.userId },
            version.documentId,
            finalVersion
          )
        ).content
      )
    ).toContain(text);
    expect(JSON.stringify(await call('GET', `/api/v1/sessions/${turn.sessionId}/items`))).toContain(
      version.documentId
    );
  } finally {
    await host?.close();
    await new Promise<void>((done) => wire.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
}

import { packetizeDeviceModelConversation } from '@keeco/contracts';
// Explicitly invoked acceptance transport. Daily identity storage is read-only;
// the existing host and enterprise remain the credential and model authorities.
import { createHash, timingSafeEqual, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { resolvePersonalDataRoot } from '@keeco/storage/dataroot';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import type { ModelStreamDelta } from '@keeco/agent-runtime';
import { MODEL_EXECUTION_TIMEOUT_MS } from '@keeco/agent-protocol';
import { codingStreamRelay } from './connected-coding-stream.js';
import { connectedCodingContent } from './connected-coding-content.js';
import { connectedCredentialDiagnostics } from './connected-credential-diagnostics.js';
import { verifyConnectionInstance } from '@keeco/execution-plane/portable';
import { dialSpeechRelay } from '../../apps/api/src/speech-relay-client.js';
import { guardSpeechStream } from '../../apps/api/src/speech-models.js';
import type { AsrStreamClient } from '@keeco/asr';
import { SecretsAccess } from '@keeco/secrets';
import {
  openSqliteAccountConnections,
  openSqliteDeviceTrustStore,
  type SqliteOwnerDatabase
} from '@keeco/identity';
import { desktopLayout } from '../../apps/desktop/src/config-bootstrap.js';
import {
  HostKeyProvider,
  SocketHostControlTransport
} from '../../apps/api/src/host-key-provider.js';
import { SecretsAccessOutboundSealer } from '../../apps/api/src/outbound-enrollment.js';
import {
  DEVICE_MODEL_STREAM_TYPE,
  readDeviceModelResponse
} from '../../apps/api/src/device-model-stream.js';

const resourceSchema = z.object({
  id: z.string(),
  name: z.string(),
  modelId: z.string(),
  preferred: z.boolean().optional(),
  source: z.object({ id: z.string(), name: z.string(), kind: z.string() }),
  contextLength: z.number().nonnegative().nullable().optional(),
  maxOutputTokens: z.number().positive().nullable().optional(),
  inferenceBudgetProtocol: z.string().optional(),
  reasoningReplayProtocol: z.string().optional(),
  outputContinuationProtocol: z.string().optional()
});
const catalogSchema = z.object({
  accountId: z.string(),
  models: z.array(resourceSchema),
  speechModels: z.array(resourceSchema).default([])
});
const responseSchema = z.object({
  receipts: z.array(z.object({ requestId: z.string() })).optional(),
  response: z.object({
    content: z.string().nullable(),
    reasoning: z.string().optional(),
    termination: z.literal('max-tokens').optional(),
    toolCalls: z.array(z.object({ id: z.string(), name: z.string(), arguments: z.string() })),
    usage: z
      .object({ promptTokens: z.number(), completionTokens: z.number(), totalTokens: z.number() })
      .optional()
  })
});
const wireSchema = z.object({
  stream: z.boolean().optional(),
  response_format: z.object({ type: z.literal('json_object') }).optional(),
  max_tokens: z.number().int().positive().optional(),
  messages: z.array(
    z.object({
      role: z.enum(['system', 'developer', 'user', 'assistant', 'tool']),
      content: connectedCodingContent,
      reasoning_content: z.string().optional(),
      tool_call_id: z.string().optional(),
      name: z.string().optional(),
      tool_calls: z
        .array(
          z.object({
            id: z.string(),
            function: z.object({ name: z.string(), arguments: z.string() })
          })
        )
        .optional()
    })
  ),
  tools: z
    .array(
      z.object({
        function: z.object({
          name: z.string(),
          description: z.string().optional(),
          parameters: z.record(z.string(), z.unknown()).optional()
        })
      })
    )
    .optional()
});

// Safe diagnostics for isolated runs: sizes/timings and tool identifiers, never request bodies,
// credentials, source code or generated reasoning.
export interface CodingModelCall {
  tools: boolean;
  status: string;
  tokens: number | null;
  elapsedMs?: number;
  inputBytes?: number;
  messageContentBytes?: number;
  messageShapes?: {
    role: string;
    contentCharacters: number;
    reasoningCharacters: number;
    toolCalls: number;
    maxArgumentCharacters: number;
  }[];
  messageReasoningBytes?: number;
  replayedReasoningBytes?: number;
  toolSchemaBytes?: number;
  offeredTools?: string[];
  firstDeltaMs?: number;
  lastDeltaMs?: number;
  firstToolDeltaMs?: number;
  streamedTextCharacters?: number;
  streamedReasoningCharacters?: number;
  streamedArgumentCharacters?: number;
  promptTokens?: number;
  completionTokens?: number;
  returnedTools?: string[];
  termination?: 'max-tokens';
  billingReceipts?: number;
  maxDurationMs?: number;
  credentialFailure?: { phase: string; code: string };
}

class ConnectedModelHttpError extends Error {
  constructor(readonly status: number) {
    super(`connected_model_http_${status}`);
  }
}

export async function openConnectedCodingModel(
  dataRoot: string,
  modelId?: string,
  options: {
    maxOutputTokens?: number;
    /** Explicit private read-only vault channel for long isolated acceptance runs. */
    controlRoot?: string;
    /** Capacity benchmarks need known limits. Ordinary conversation checks may
     * use the configured provider without inventing missing catalog metadata. */
    requireContextLength?: boolean;
    requireOutputContinuation?: boolean;
    /** Explicit acceptance fault injection; never supplies synthetic model output. */
    refuseRequest?: (hasTools: boolean) => Promise<boolean>;
  } = {}
) {
  const outputLimit = options.maxOutputTokens ?? 4096;
  if (!Number.isSafeInteger(outputLimit) || outputLimit < 1 || outputLimit > 8192)
    throw new Error('acceptance_output_limit_invalid');
  const db = new DatabaseSync(resolvePersonalDataRoot(dataRoot).databaseFile, {
    readOnly: true,
    timeout: 5000
  });
  const layout = desktopLayout(options.controlRoot ?? dataRoot, process.platform, tmpdir());
  const transport = new SocketHostControlTransport({
    socketPath: layout.socketPath,
    handshakePath: layout.noncePath
  });
  // Even a missing key cannot trigger HostKeyProvider's normal create-on-first-use.
  const hostKey = new HostKeyProvider({
    transport: {
      request: async (op, body, timeout) => {
        if (!['vault.status', 'vault.list', 'vault.get'].includes(op))
          throw new Error('acceptance_host_write_forbidden');
        for (let attempt = 0; ; attempt++) {
          try {
            return await transport.request(
              op,
              op === 'vault.get' ? { ...body, createIfMissing: false } : body,
              timeout
            );
          } catch (error) {
            // A desktop restart can briefly rotate its local handshake. These
            // are read-only vault operations; authorization refusals are final.
            if (
              attempt >= 4 ||
              !(error instanceof Error) ||
              !/^(host_control_handshake_unavailable|ENOENT|ECONNREFUSED)$/.test(
                String((error as Error & { code?: unknown }).code ?? error.message)
              )
            )
              throw error;
            await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
          }
        }
      },
      close: () => transport.close()
    }
  });
  const database: SqliteOwnerDatabase = {
    path: resolvePersonalDataRoot(dataRoot).databaseFile,
    async query(sql, params = []) {
      // Credential revalidation uses a SELECT with a CTE. SQLite's readOnly handle
      // remains the enforcement boundary even if a WITH statement attempts a write.
      if (!/^\s*(?:SELECT|WITH)\b/i.test(sql)) throw new Error('acceptance_daily_write_forbidden');
      const rows = db
        .prepare(sql)
        .all(...params)
        .map((row) =>
          Object.fromEntries(
            Object.entries(row).map(([key, value]) => {
              if (typeof value === 'bigint')
                throw new Error('acceptance_unsupported_sqlite_integer');
              return [key, value];
            })
          )
        ) as Awaited<ReturnType<SqliteOwnerDatabase['query']>>['rows'];
      return { rows, changes: 0 };
    },
    async transaction() {
      throw new Error('acceptance_daily_write_forbidden');
    },
    async transact() {
      throw new Error('acceptance_daily_write_forbidden');
    },
    async coordinate(_key, work) {
      return work();
    },
    async migrate(domain, version, statements) {
      const row = db
        .prepare('SELECT version FROM keeco_schema_versions WHERE domain=?')
        .get(domain);
      const history = db
        .prepare('SELECT checksum FROM keeco_domain_migrations WHERE domain=? AND version=?')
        .get(domain, version);
      if (
        row?.version !== version ||
        history?.checksum !== createHash('sha256').update(JSON.stringify(statements)).digest('hex')
      )
        throw new Error(
          `acceptance_identity_schema_mismatch:${domain}:stored=${String(row?.version)}:required=${version}:checksum=${history?.checksum === createHash('sha256').update(JSON.stringify(statements)).digest('hex') ? 'matches' : 'differs'}`
        );
    }
  };
  const diagnostics = connectedCredentialDiagnostics(
    new SecretsAccessOutboundSealer(new SecretsAccess(hostKey))
  );
  try {
    const credentials = await openSqliteDeviceTrustStore(database, {
      outboundSealer: diagnostics.sealer
    });
    // Read-only compatibility for an installation whose recoverable owner migration
    // has not yet moved its connection rows. No account or owner is created here.
    const ownerColumn = db
      .prepare(
        "SELECT name FROM pragma_table_info('identity_account_connections') WHERE name='owner_id'"
      )
      .get();
    const connectionStore = ownerColumn ? openSqliteAccountConnections(database) : null;
    const ownerQuery = ownerColumn
      ? "SELECT DISTINCT owner_id AS reader_key FROM identity_account_connections WHERE state='connected'"
      : "SELECT DISTINCT c.local_account_id AS reader_key FROM identity_account_connections c JOIN identity_local_defaults d ON d.account_id=c.local_account_id JOIN identity_accounts a ON a.id=d.account_id AND a.status='active' WHERE c.state='connected'";
    const owners = db.prepare(ownerQuery).all();
    if (owners.length === 0) throw new Error('acceptance_connected_account_missing');
    if (owners.length !== 1) throw new Error('acceptance_connected_account_ambiguous');
    const links = {
      async list(readerKey: string) {
        if (connectionStore)
          return (await connectionStore.list(readerKey)).map((link) => ({ ...link, readerKey }));
        // Current connection state is read on every model request and stream check.
        return db
          .prepare(
            "SELECT c.* FROM identity_account_connections c JOIN identity_local_defaults d ON d.account_id=c.local_account_id JOIN identity_accounts a ON a.id=d.account_id AND a.status='active' WHERE c.local_account_id=?"
          )
          .all(readerKey)
          .map((row) => ({
            id: String(row.id),
            readerKey,
            accountId: String(row.remote_account_id),
            deviceId: row.device_id === null ? null : String(row.device_id),
            baseUrl: String(row.base_url),
            targetScope: String(row.target_scope),
            state: String(row.state),
            ...(typeof row.instance_id === 'string' ? { instanceId: row.instance_id } : {})
          }));
      }
    };
    const connections = (await links.list(String(owners[0]!.reader_key))).filter(
      (link) => link.state === 'connected'
    );
    const candidates = [];
    const speech = new Map<
      string,
      { model: z.infer<typeof resourceSchema>; open: () => Promise<AsrStreamClient> }
    >();
    const speechStreams = new Set<AsrStreamClient>();
    const speechChecks: Array<{ phase: string; code: string; at: string }> = [];
    for (const connection of connections) {
      if (!connection.deviceId) continue;
      const read = async (
        action: 'catalog' | 'conversation',
        body: unknown,
        signal?: AbortSignal,
        onDelta?: (delta: ModelStreamDelta) => void
      ) => {
        const current = (await links.list(connection.readerKey)).find(
          (link) =>
            link.id === connection.id &&
            link.deviceId === connection.deviceId &&
            link.state === 'connected'
        );
        if (!current) throw new Error('device_access_revoked');
        const credential = await credentials.outboundCredentialOf(current.targetScope);
        if (
          credential?.kind !== 'ok' ||
          new URL(credential.baseUrl).href !== new URL(current.baseUrl).href
        )
          throw new Error('device_access_revoked');
        const url = new URL(`${current.baseUrl}/api/v1/device-resources/${action}`);
        if (url.protocol !== 'https:' || url.username || url.password)
          throw new Error('acceptance_https_required');
        const active = AbortSignal.any([
          // Use the formal model-call ceiling. The caller's task budget and
          // native adapter idle timeout can end the request sooner.
          AbortSignal.timeout(action === 'catalog' ? 15000 : MODEL_EXECUTION_TIMEOUT_MS),
          ...(signal ? [signal] : [])
        ]);
        const response = await fetch(url, {
          method: 'POST',
          redirect: 'error',
          signal: active,
          headers: {
            'content-type': 'application/json',
            accept: DEVICE_MODEL_STREAM_TYPE,
            authorization: `Bearer ${credential.deviceKey}`
          },
          body: JSON.stringify(
            action === 'conversation' ? packetizeDeviceModelConversation(body) : body
          )
        });
        if (!response.ok && ![502, 504].includes(response.status))
          throw new ConnectedModelHttpError(response.status);
        return readDeviceModelResponse(response, {
          signal: active,
          onProgress: () => {},
          ...(onDelta ? { onDelta } : {}),
          assertCurrent: async () => {
            if (
              !(await links.list(current.readerKey)).some(
                (link) =>
                  link.id === current.id &&
                  link.deviceId === current.deviceId &&
                  link.state === 'connected'
              )
            )
              throw new Error('device_access_revoked');
          }
        });
      };
      const catalog = catalogSchema.parse(await read('catalog', {}));
      if (catalog.accountId !== connection.accountId)
        throw new Error('acceptance_connected_account_mismatch');
      for (const model of catalog.speechModels) {
        const identifier = [connection.id, connection.deviceId, model.source.id, model.id]
          .map(encodeURIComponent)
          .join('/');
        const currentSpeech = async () => {
          let phase = 'connection';
          try {
            const current = (await links.list(connection.readerKey)).find(
              (link) =>
                link.id === connection.id &&
                link.deviceId === connection.deviceId &&
                link.state === 'connected'
            );
            if (!current) throw new Error('device_access_revoked');
            phase = 'instance';
            await verifyConnectionInstance(current, fetch);
            phase = 'host-vault';
            const credential = await credentials.outboundCredentialOf(current.targetScope);
            if (
              credential?.kind !== 'ok' ||
              new URL(credential.baseUrl).href !== new URL(current.baseUrl).href
            )
              throw new Error('device_access_revoked');
            return { current, credential };
          } catch (error) {
            const value = error as { code?: unknown; message?: unknown };
            const code =
              typeof value.code === 'string' && /^[A-Za-z_]+$/.test(value.code)
                ? value.code
                : typeof value.message === 'string' && /^[A-Za-z_]+$/.test(value.message)
                  ? value.message
                  : 'speech_authority_check_failed';
            if (speechChecks.length < 30)
              speechChecks.push({ phase, code, at: new Date().toISOString() });
            throw error;
          }
        };
        speech.set(identifier, {
          model,
          async open() {
            const stream = await guardSpeechStream(
              async () => {
                const { current, credential } = await currentSpeech();
                const url = new URL(`${current.baseUrl}/api/v1/device-resources/speech`);
                if (url.protocol !== 'https:' || url.username || url.password)
                  throw new Error('acceptance_https_required');
                url.protocol = 'wss:';
                url.searchParams.set('modelId', model.id);
                url.searchParams.set('tenantId', model.source.id);
                return dialSpeechRelay(url, credential.deviceKey);
              },
              async () => {
                await currentSpeech();
              }
            );
            speechStreams.add(stream);
            return stream;
          }
        });
      }
      for (const model of catalog.models.filter((model) => model.source.kind === 'organization'))
        candidates.push({ model, read });
    }
    const selected = modelId
      ? candidates.find((item) => item.model.id === modelId || item.model.modelId === modelId)
      : (candidates.find((item) => item.model.preferred) ??
        (candidates.length === 1 ? candidates[0] : undefined));
    if (!selected)
      throw new Error(
        'acceptance_model_selection_required:' +
          candidates.map((item) => `${item.model.modelId} (${item.model.name})`).join(', ')
      );
    if (options.requireContextLength !== false && !selected.model.contextLength)
      throw new Error('acceptance_model_context_unknown');
    if (
      options.requireOutputContinuation &&
      selected.model.outputContinuationProtocol !== 'durable-output-v1'
    )
      throw new Error('acceptance_peer_output_continuation_unsupported');
    const controller = new AbortController();
    const key = randomBytes(32).toString('hex');
    const calls: CodingModelCall[] = [];
    const pending = new Set<Promise<void>>();
    const server = createServer((req, res) => {
      const work = (async () => {
        const supplied = Buffer.from(req.headers.authorization ?? '');
        const expected = Buffer.from(`Bearer ${key}`);
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
          res.writeHead(401).end();
          return;
        }
        // Discovery exposes the real authorized resource selected from the host's
        // catalog. It does not manufacture a model or an inference response.
        if (req.method === 'GET' && req.url === '/v1/models') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              data: [
                {
                  id: selected.model.modelId,
                  context_length: selected.model.contextLength,
                  max_output_tokens: selected.model.maxOutputTokens
                }
              ]
            })
          );
          return;
        }
        if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
          res.writeHead(404).end();
          return;
        }
        const started = performance.now();
        const record: CodingModelCall = {
          tools: false,
          status: 'pending',
          tokens: null,
          maxDurationMs: MODEL_EXECUTION_TIMEOUT_MS
        };
        calls.push(record);
        const disconnected = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) disconnected.abort();
        });
        try {
          let size = 0;
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 1_048_576) throw new Error('acceptance_model_request_too_large');
            chunks.push(Buffer.from(chunk));
          }
          const body = wireSchema.parse(JSON.parse(Buffer.concat(chunks).toString()));
          record.inputBytes = size;
          record.tools = !!body.tools?.length;
          if (await options.refuseRequest?.(record.tools)) {
            record.status = 'injected_http_refusal';
            res
              .writeHead(502, { 'content-type': 'application/json' })
              .end(JSON.stringify({ error: { code: 'acceptance_injected_http_refusal' } }));
            return;
          }
          record.messageContentBytes = body.messages.reduce(
            (sum, message) => sum + Buffer.byteLength(message.content ?? ''),
            0
          );
          record.messageShapes = body.messages.map((message) => ({
            role: message.role,
            contentCharacters: (message.content ?? '').length,
            reasoningCharacters: (message.reasoning_content ?? '').length,
            toolCalls: message.tool_calls?.length ?? 0,
            maxArgumentCharacters: Math.max(
              0,
              ...(message.tool_calls ?? []).map((call) => call.function.arguments.length)
            )
          }));
          record.messageReasoningBytes = body.messages.reduce(
            (sum, message) => sum + Buffer.byteLength(message.reasoning_content ?? ''),
            0
          );
          record.replayedReasoningBytes =
            selected.model.reasoningReplayProtocol === 'assistant-reasoning-v1'
              ? body.messages.reduce(
                  (sum, message) =>
                    sum +
                    (message.role === 'assistant'
                      ? Buffer.byteLength(message.reasoning_content ?? '')
                      : 0),
                  0
                )
              : 0;
          record.toolSchemaBytes = Buffer.byteLength(JSON.stringify(body.tools ?? []));
          record.offeredTools = body.tools?.map((tool) => tool.function.name) ?? [];
          const signal = AbortSignal.any([controller.signal, disconnected.signal]);
          const relay = body.stream
            ? codingStreamRelay((chunk) => {
                signal.throwIfAborted();
                if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream' });
                res.write(chunk);
              })
            : undefined;
          const envelope = responseSchema.parse(
            await selected.read(
              'conversation',
              {
                tenantId: selected.model.source.id,
                resourceId: selected.model.id,
                ...(selected.model.outputContinuationProtocol === 'durable-output-v1'
                  ? { outputContinuationProtocol: 'durable-output-v1' }
                  : {}),
                instructions: body.messages
                  .filter((message) => ['system', 'developer'].includes(message.role))
                  .map((message) => message.content ?? ''),
                transcript: body.messages
                  .filter((message) => !['system', 'developer'].includes(message.role))
                  .map((message) => ({
                    role: message.role,
                    content: message.content ?? '',
                    ...(message.role === 'assistant' &&
                    message.reasoning_content !== undefined &&
                    selected.model.reasoningReplayProtocol === 'assistant-reasoning-v1'
                      ? { reasoning: message.reasoning_content }
                      : {}),
                    ...(message.tool_call_id ? { toolCallId: message.tool_call_id } : {}),
                    ...(message.name ? { toolName: message.name } : {}),
                    ...(message.tool_calls
                      ? {
                          toolCalls: message.tool_calls.map((call) => ({
                            id: call.id,
                            name: call.function.name,
                            arguments: call.function.arguments
                          }))
                        }
                      : {})
                  })),
                tools: (body.tools ?? []).map((tool) => ({
                  id: tool.function.name,
                  ...(tool.function.description ? { description: tool.function.description } : {}),
                  ...(tool.function.parameters ? { inputSchema: tool.function.parameters } : {})
                })),
                ...(body.response_format ? { responseFormat: 'json_object' } : {}),
                ...(selected.model.inferenceBudgetProtocol === 'single-inference-v1' &&
                selected.model.contextLength
                  ? {
                      inferenceBudget: {
                        protocol: 'single-inference-v1',
                        inputAccounting: 'capacity-reservation',
                        maxInputTokens: selected.model.contextLength,
                        maxOutputTokens: Math.min(body.max_tokens ?? outputLimit, outputLimit)
                      }
                    }
                  : {})
              },
              signal,
              (delta) => {
                const elapsed = Math.round(performance.now() - started);
                if (delta.text || delta.reasoning || delta.toolCall) {
                  record.firstDeltaMs ??= elapsed;
                  record.lastDeltaMs = elapsed;
                }
                if (delta.toolCall) record.firstToolDeltaMs ??= elapsed;
                record.streamedTextCharacters =
                  (record.streamedTextCharacters ?? 0) + (delta.text?.length ?? 0);
                record.streamedReasoningCharacters =
                  (record.streamedReasoningCharacters ?? 0) + (delta.reasoning?.length ?? 0);
                record.streamedArgumentCharacters =
                  (record.streamedArgumentCharacters ?? 0) +
                  (delta.toolCall?.arguments?.length ?? 0);
                relay?.delta(delta);
              }
            )
          );
          const result = envelope.response;
          if (envelope.receipts) record.billingReceipts = envelope.receipts.length;
          const message = {
            role: 'assistant',
            content: result.content,
            ...(result.reasoning !== undefined ? { reasoning_content: result.reasoning } : {}),
            ...(result.toolCalls.length
              ? {
                  tool_calls: result.toolCalls.map((call, index) => ({
                    index,
                    id: call.id,
                    type: 'function',
                    function: { name: call.name, arguments: call.arguments }
                  }))
                }
              : {})
          };
          const usage = result.usage
            ? {
                prompt_tokens: result.usage.promptTokens,
                completion_tokens: result.usage.completionTokens,
                total_tokens: result.usage.totalTokens
              }
            : undefined;
          record.status = 'succeeded';
          if (result.termination) record.termination = result.termination;
          record.tokens = result.usage?.totalTokens ?? null;
          if (result.usage) {
            record.promptTokens = result.usage.promptTokens;
            record.completionTokens = result.usage.completionTokens;
          }
          record.returnedTools = result.toolCalls.map((tool) =>
            /^[a-zA-Z0-9_.:-]{1,150}$/.test(tool.name) ? tool.name : 'unrecognized-tool-name'
          );
          const finish_reason =
            result.termination === 'max-tokens'
              ? 'length'
              : result.toolCalls.length
                ? 'tool_calls'
                : 'stop';
          if (body.stream) {
            relay!.finish(result, usage);
            res.end();
          } else {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ choices: [{ message, finish_reason }], usage }));
          }
        } catch (error) {
          // Do not emit arbitrary upstream messages, request payloads or credentials.
          const credentialFailure = diagnostics.explain(error);
          // The diagnostics owner only returns a NEW object for a classified
          // credential failure, carrying its fixed phase and allowlisted code.
          if (credentialFailure !== error && credentialFailure instanceof Error) {
            const facts = credentialFailure as Error & { phase: string; secretsCode: string };
            record.credentialFailure = { phase: facts.phase, code: facts.secretsCode };
          }
          const code = controller.signal.aborted
            ? 'acceptance_stopped'
            : disconnected.signal.aborted
              ? 'acceptance_client_disconnected'
              : error instanceof Error && error.name === 'TimeoutError'
                ? 'acceptance_transport_timeout'
                : error instanceof z.ZodError
                  ? 'acceptance_model_schema_' +
                    error.issues.map((issue) => issue.path.join('_')).join('_')
                  : error instanceof Error && /^[a-z_]+(?:_\d{3})?$/.test(error.message)
                    ? error.message
                    : 'acceptance_model_request_failed';
          record.status = code;
          if (!res.destroyed) {
            if (res.headersSent) res.destroy();
            else {
              res.writeHead(
                error instanceof ConnectedModelHttpError
                  ? error.status
                  : code === 'provider_authentication_failed'
                    ? 401
                    : code === 'provider_permission_denied'
                      ? 403
                      : 502,
                { 'content-type': 'application/json' }
              );
              res.end(JSON.stringify({ error: { code, message: code } }));
            }
          }
        } finally {
          record.elapsedMs = Math.round(performance.now() - started);
        }
      })();
      pending.add(work);
      void work.finally(() => pending.delete(work));
    });
    await new Promise<void>((done, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', done);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('acceptance_relay_unavailable');
    return {
      model: selected.model,
      speechModels: [...speech.entries()].map(([id, value]) => ({ ...value.model, id })),
      speechChecks,
      async openSpeech(id: string) {
        const selectedSpeech = speech.get(id);
        if (!selectedSpeech) throw new Error('acceptance_speech_selection_required');
        return selectedSpeech.open();
      },
      calls,
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: key,
      async close() {
        controller.abort();
        server.closeAllConnections();
        await new Promise<void>((done) => server.close(() => done()));
        await Promise.allSettled(pending);
        await Promise.allSettled([...speechStreams].map((stream) => stream.close()));
        await hostKey.close();
        db.close();
      }
    };
  } catch (error) {
    await hostKey.close();
    db.close();
    throw diagnostics.explain(error);
  }
}

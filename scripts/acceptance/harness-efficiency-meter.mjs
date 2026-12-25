// The model gateway has already assembled and authorized the wire request.
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { isProviderHttpError, isTransientProviderRefusal } from '@keeco/model-adapters';
import { iterateSse } from '@keeco/model-adapters/providers/sse';
import { monitorWallTime } from '@keeco/monitor';
import { usageFromWire, inputOf } from './harness-efficiency-usage.mjs';
export { summarizeMeasurements } from '@keeco/monitor';

const sum = (values) =>
  values.every(Number.isSafeInteger) ? values.reduce((a, b) => a + b, 0) : null;
export function summarizeInference(calls) {
  const runs = new Map();
  let newSchemaBytes = 0;
  let toolTableChanges = 0;
  for (const call of calls) {
    const main =
      call.purpose != null
        ? call.purpose === 'model'
        : call.schemas?.some((tool) => ['tools.load', 'tools_load'].includes(tool.name));
    if (!main || !call.schemas) continue;
    const previous = runs.get(call.runId);
    const seen = previous?.seen ?? new Set();
    const table = JSON.stringify(call.schemas);
    if (previous && previous.table !== table) toolTableChanges++;
    for (const tool of call.schemas) {
      if (previous && !seen.has(tool.name)) newSchemaBytes += tool.bytes;
      seen.add(tool.name);
    }
    runs.set(call.runId, { table, seen });
  }
  const usage = calls.map((call) => call.usage);
  const inputTokens = usage.length ? sum(usage.map(inputOf)) : null;
  const cacheReadTokens = usage.length
    ? sum(usage.map((row) => row?.cacheRead ?? row?.cached))
    : null;
  const timed = calls.filter((call) => call.startedAt != null && call.endedAt != null);
  return {
    modelCalls: calls.length,
    usageReports: usage.filter(
      (row) =>
        Number.isSafeInteger(row?.total) ||
        (Number.isSafeInteger(inputOf(row)) && Number.isSafeInteger(row?.output))
    ).length,
    inputTokens,
    outputTokens: usage.length ? sum(usage.map((row) => row?.output)) : null,
    cacheReadTokens,
    uncachedInputTokens:
      cacheReadTokens != null && inputTokens != null ? inputTokens - cacheReadTokens : null,
    toolTableChanges,
    newSchemaBytes,
    schemaBytesSent: sum(calls.map((call) => call.schemaBytes)),
    modelElapsedMs: sum(calls.map((call) => call.elapsedMs)),
    modelWallMs: timed.length === calls.length ? monitorWallTime(timed) : null,
    firstRequest: calls[0]?.anatomy ?? null
  };
}

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));

// Only the wire proves that the model received a preview. Keep its digest in memory
// until successful ledger pages can be matched to the same Run and original call.
export function budgetedReadbacks(version) {
  if (version !== 1) return;
  const previews = new Map();
  const key = (runId, callId) => JSON.stringify([runId, callId]);
  function preview(runId, id, content) {
    const text = Array.isArray(content) && content.length === 1 ? content[0]?.text : content;
    if (!runId || !id || typeof text !== 'string' || !text.startsWith('{"historicalEvidence":'))
      return false;
    const callId = 'tool:' + id;
    const ref = key(runId, callId);
    if (!previews.has(ref)) {
      previews.set(ref, null);
      try {
        const view = JSON.parse(text)?.historicalEvidence;
        const read = view?.read;
        if (
          view?.version === 'tool-result-preview-v1' &&
          read?.tool === 'agent.result' &&
          read.callId === callId &&
          read.part === 'result'
        )
          previews.set(ref, { digest: read.expectedDigest, length: view.totalCharacters });
      } catch {
        // A non-JSON tool response is not a budget preview.
      }
    }
    return !!previews.get(ref);
  }
  function sample(calls) {
    const sources = new Map();
    for (const call of calls) {
      if (call.purpose !== 'model') continue;
      for (const message of call.toolMessages ?? []) {
        if (!message.budgeted) continue;
        const ref = key(call.runId, 'tool:' + message.callId);
        if (!sources.has(ref) && previews.get(ref))
          sources.set(ref, { ...previews.get(ref), pages: [] });
      }
    }
    function record(runId, callId, name, operation, receipt) {
      if (receipt?.outcome !== 'succeeded' || receipt.result?.isError) return;
      const value = receipt.result?.value;
      if (name !== 'agent.result') {
        const source = sources.get(key(runId, callId));
        if (!source) return;
        const text = JSON.stringify(value ?? {});
        if (
          text.length === source.length &&
          source.digest === 'sha256:' + createHash('sha256').update(text).digest('hex')
        ) {
          source.tool = name;
          source.operation =
            typeof operation === 'string' && /^[a-z][a-z0-9._-]{0,127}$/i.test(operation)
              ? operation
              : null;
        }
        return;
      }
      if (value?.part !== 'result' || typeof value.content !== 'string') return;
      const source = sources.get(key(value.historical ? value.sourceRunId : runId, value.callId));
      if (!source || value.contentDigest !== source.digest) return;
      const start = value.offset;
      const end = start + value.content.length;
      const selected = ['fieldPath', 'startLine', 'endLine'].some((field) => field in value);
      if (
        !Number.isSafeInteger(start) ||
        start < 0 ||
        !value.content.length ||
        !Number.isSafeInteger(value.totalCharacters) ||
        end > value.totalCharacters ||
        value.nextOffset !== (end < value.totalCharacters ? end : null) ||
        (!selected && value.totalCharacters !== source.length)
      )
        return;
      source.pages.push({ tool: value.tool, start, end, selected });
    }
    function summarize() {
      const rows = [...sources.values()]
        .filter((source) => source.tool)
        .map((source) => {
          const pages = source.pages.filter((page) => page.tool === source.tool);
          let through = 0;
          for (const page of pages.sort((a, b) => a.start - b.start)) {
            if (!page.selected && page.start <= through) through = Math.max(through, page.end);
          }
          return {
            tool: source.tool,
            operation: source.operation,
            pages: pages.length,
            full: through === source.length
          };
        });
      const counts = (group) => {
        const full = group.filter((row) => row.full).length;
        return {
          budgeted: group.length,
          pages: group.reduce((total, row) => total + row.pages, 0),
          partial: group.filter((row) => row.pages && !row.full).length,
          full,
          fullRate: group.length ? full / group.length : null
        };
      };
      const groups = Map.groupBy(rows, (row) => key(row.tool, row.operation));
      return {
        ...counts(rows),
        byOperation: [...groups.values()].map((group) => ({
          tool: group[0].tool,
          operation: group[0].operation,
          ...counts(group)
        }))
      };
    }
    return { record, summarize };
  }
  return { preview, sample };
}

function compareView(previous, current) {
  if (!previous) return { kind: 'first', reason: null, index: null };
  const changes = [];
  for (const section of ['route', 'tools', 'system', 'messages']) {
    const before = previous[section];
    const after = current[section];
    const index = before.findIndex((hash, i) => hash !== after[i]);
    if (index !== -1 || (section !== 'messages' && before.length !== after.length))
      changes.push({ reason: section, index: index === -1 ? before.length : index });
  }
  const [first, ...additional] = changes;
  return first
    ? { kind: 'rewritten', ...first, ...(additional.length ? { additional } : {}) }
    : { kind: 'continued', reason: null, index: null };
}

function observeView(record, body, protocol, requestBytes, readbacks) {
  const system = [];
  const positions = [];
  const messages = [];
  for (const [index, item] of (body.messages ?? []).entries()) {
    if (item.role === 'system' || item.role === 'developer') {
      system.push(item);
      positions.push(index);
    } else messages.push(item);
  }
  const tools = body.tools ?? [];
  const effort = body.output_config?.effort ?? body.reasoning_effort;
  if (['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort))
    record.reasoningEffort = effort;
  record.schemaBytes = bytes(tools);
  record.anatomy = {
    requestBytes,
    systemBytes: bytes(body.system ?? system),
    schemaBytes: record.schemaBytes,
    messagesBytes: bytes(messages),
    systemDigest: digest(body.system ?? system)
  };
  record.schemas = tools.map((tool) => ({
    name: tool.name ?? tool.function?.name,
    bytes: bytes(tool),
    digest: digest(tool)
  }));
  const toolMessage = (callId, content, characters) => ({
    callId,
    characters,
    ...(readbacks?.preview(record.runId, callId, content) ? { budgeted: true } : {})
  });
  record.toolMessages = messages.flatMap((m) => {
    if (protocol === 'anthropic.messages')
      return Array.isArray(m.content)
        ? m.content
            .filter((b) => b.type === 'tool_result')
            .map((b) =>
              toolMessage(b.tool_use_id, b.content, JSON.stringify(b.content ?? '').length)
            )
        : [];
    return m.role === 'tool'
      ? [
          toolMessage(
            m.tool_call_id,
            m.content,
            typeof m.content === 'string'
              ? m.content.length
              : JSON.stringify(m.content ?? []).length
          )
        ]
      : [];
  });
  if (!record.runId || record.purpose !== 'model') return;
  return {
    route: [digest([protocol, body.model, record.routeId])],
    tools: record.schemas.map((tool) => tool.digest),
    system:
      body.system == null
        ? system.map((item, i) => digest([positions[i], item]))
        : [record.anatomy.systemDigest],
    messages: messages.map(digest)
  };
}

function observeReply(record, protocol) {
  let usage;
  return (text) => {
    if (protocol === 'openai.chat' && text === '[DONE]') return true;
    let item;
    try {
      item = JSON.parse(text);
    } catch {
      return;
    }
    if (!item || typeof item !== 'object') return;
    for (const choice of Array.isArray(item.choices) ? item.choices : []) {
      const message = choice?.delta ?? choice?.message;
      if (typeof message?.reasoning_content === 'string')
        record.reasoningCharacters += message.reasoning_content.length;
      if (typeof message?.content === 'string') record.answerCharacters += message.content.length;
    }
    for (const part of Array.isArray(item.content) ? item.content : [item.delta]) {
      if (typeof part?.text === 'string') record.answerCharacters += part.text.length;
      if (typeof part?.thinking === 'string') record.reasoningCharacters += part.thinking.length;
    }
    if (record.answerCharacters && record.firstTextMs == null) {
      record.firstTextAt = performance.now();
      record.firstTextMs = Math.round(record.firstTextAt - record.startedAt);
    }
    const delta = item.message?.usage ?? item.usage;
    if (delta && typeof delta === 'object') {
      usage = { ...usage, ...delta };
      // Anthropic message_start input figures can be revised by message_delta.
      if (item.type !== 'message_start') record.usage = usageFromWire(usage, protocol);
    }
    return protocol === 'anthropic.messages' && item.type === 'message_stop';
  };
}

export async function observeLocalInference(upstream, options = {}) {
  const key = randomBytes(32).toString('hex');
  const calls = [];
  const refusals = [];
  const views = new Map();
  const server = createServer(async (req, res) => {
    if (
      (req.headers.authorization !== 'Bearer ' + key && req.headers['x-api-key'] !== key) ||
      req.method !== 'POST' ||
      req.url !==
        (upstream.protocol === 'anthropic.messages' ? '/v1/messages' : '/v1/chat/completions')
    ) {
      res.writeHead(403).end();
      return;
    }
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });
    const record = { usage: null, status: 'pending', reasoningCharacters: 0, answerCharacters: 0 };
    let terminal = false;
    try {
      const identity = await options.identify?.(req);
      for (const field of [
        'runId',
        'callId',
        'attemptId',
        'purpose',
        'logicalRequestId',
        'requestId',
        'sessionId',
        'parentCallId',
        'routeId'
      ]) {
        if (typeof identity?.[field] === 'string') record[field] = identity[field];
      }
      record.purpose ??= 'unknown';
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = Buffer.concat(chunks);
      const body = JSON.parse(payload);
      if (options.sampleTag) record.sampleTag = options.sampleTag(body);
      const view = observeView(
        record,
        body,
        upstream.protocol,
        payload.byteLength,
        options.readbacks
      );
      record.startedAt = performance.now();
      let response;
      try {
        response = await upstream.request(body, abort.signal, identity);
      } catch (error) {
        if (error?.dispatched === false) {
          record.status = error.code === 'acceptance_request_limit' ? 'request_limit' : 'refused';
          refusals.push(record);
          res.writeHead(403).end();
          return;
        }
        // Preserve pre-inference refusals for the caller's governed retry policy.
        if (!isProviderHttpError(error) || !isTransientProviderRefusal(error)) throw error;
        const headers = new Headers();
        if (Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0)
          headers.set('retry-after', String(Math.ceil(error.retryAfterMs / 1000)));
        response = new Response(null, {
          status: error.code === 'provider_rate_limited' ? 429 : error.status,
          headers
        });
      } finally {
        if (record.status === 'pending') {
          if (view) {
            record.continuity = compareView(views.get(record.runId), view);
            views.set(record.runId, view);
          }
          calls.push(record);
        }
      }
      record.headersMs = Math.round(performance.now() - record.startedAt);
      record.connectMs = response.connectMs ?? null;
      record.status = response.status;
      const type = response.headers.get('content-type') ?? 'application/json';
      const headers = { 'content-type': type };
      for (const field of ['request-id', 'x-request-id', 'retry-after']) {
        const value = response.headers.get(field);
        if (value) headers[field] = value;
      }
      res.writeHead(response.status, headers);
      const accept = observeReply(record, upstream.protocol);
      const stream = response.body?.pipeThrough(
        new globalThis.TransformStream({
          async transform(chunk, controller) {
            if (record.firstByteAt == null) {
              record.firstByteAt = performance.now();
              record.firstByteMs = Math.round(record.firstByteAt - record.startedAt);
            }
            if (!res.write(chunk)) await once(res, 'drain', { signal: abort.signal });
            controller.enqueue(chunk);
          }
        })
      );
      if (stream && type.includes('event-stream')) {
        for await (const frame of iterateSse(
          new Response(stream),
          128 * 1024 * 1024,
          120_000,
          abort.signal
        )) {
          if (accept(frame.data)) terminal = true;
        }
      } else if (stream) {
        accept(await new Response(stream).text());
      }
      res.end();
    } catch {
      // The native reader may close as soon as it consumes the terminal frame, before HTTP EOF.
      if (terminal && abort.signal.aborted) return;
      record.status = abort.signal.aborted ? 'canceled' : 'transport_error';
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    } finally {
      if (record.startedAt != null) {
        record.endedAt = performance.now();
        record.elapsedMs = Math.round(record.endedAt - record.startedAt);
      }
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    apiKey: key,
    calls,
    refusals,
    async close() {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  };
}

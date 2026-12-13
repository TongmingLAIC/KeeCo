import type { GatewayTraceRecord, TraceSink } from '@keeco/model-gateway';
import type { StorageEngine } from '@keeco/storage';
import { TraceStore, type TraceRow } from './sql-store.js';

/**
 * Write-side adapter (追踪板块): maps the model-gateway's per-call trace
 * record onto the request_traces hot-plane row and upserts it through
 * TraceStore (started → settled converge on request_id). Keeco's gateway
 * has no LLM payload capture plane, so the legacy llm_capture_* columns stay
 * absent from the hot table; cache columns are 0 because the dispatch client
 * does not break them out (the usage ledger keeps the authoritative cost).
 */

export function gatewayTraceToRow(record: GatewayTraceRecord): TraceRow {
  return {
    request_id: record.requestId,
    tenant_id: record.tenantId,
    user_id: record.userId,
    team_id: null,
    instance_id: null,
    model_catalog_id: record.modelCatalogId,
    provider_id: record.providerId,
    application_id: null,
    app_kind: 'gateway',
    operation:
      record.requestSummary['operation'] === 'count_tokens'
        ? record.protocol === 'openai.responses'
          ? 'responses.input_tokens'
          : 'messages.count_tokens'
        : record.protocol === 'openai.chat' || record.protocol === 'ark.chat'
          ? 'chat.completions'
          : record.protocol.replace(/^(openai|anthropic|gemini|cohere)\./, ''),
    streaming: record.streaming,
    provider: record.providerName,
    platform_model: record.platformModel,
    upstream_model: record.upstreamModel,
    model_name: record.platformModel,
    status: record.status,
    stage: record.stage,
    status_code: record.statusCode,
    error_reason: record.errorReason,
    error_message: record.errorMessage,
    request_snapshot: record.requestSummary,
    response_snapshot: record.responseSummary,
    stage_events: [...record.stageEvents],
    spans: [...record.spans],
    prompt_tokens: record.promptTokens,
    completion_tokens: record.completionTokens,
    total_tokens: record.totalTokens,
    cached_tokens: 0,
    implicit_cache_hit_tokens: 0,
    explicit_cache_read_tokens: 0,
    explicit_cache_create_5m_tokens: 0,
    explicit_cache_create_1h_tokens: 0,
    cost_cents: 0,
    cost_currency: 'CNY',
    latency_ms: record.latencyMs,
    first_chunk_latency_ms: record.firstChunkLatencyMs,
    trace_id: record.traceId,
    caller_type: record.callerType,
    agent_id: record.agentId,
    agent_name: '',
    caller_name: null,
    caller_runtime: null,
    client_id: null,
    client_kind: 'keeco',
    client_label: 'model-gateway',
    client_app: 'keeco',
    client_version: null,
    client_detection: '',
    created_at: record.startedAt,
    updated_at: record.completedAt ?? record.startedAt,
    completed_at: record.completedAt
  };
}

/** Binds the model-gateway trace port to the hot-plane store. */
export function createGatewayTraceSink(engine: StorageEngine): TraceSink {
  const store = new TraceStore(engine);
  return {
    write: (record) => store.insertTrace(gatewayTraceToRow(record))
  };
}

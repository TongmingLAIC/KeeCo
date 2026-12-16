import type { PriceCurrency } from './models';
import type { MonthlyQuota } from './quota';
import type {
  ExternalProtocolSnapshot,
  GatewayRouteDecision,
  GatewayTraceAttributes,
  PaginationMeta,
  UsageExportFilters,
  UsageRecalculationResult
} from './common';

// ---- Usage ----

export interface UsagePricingEvidence {
  unpricedRequestCount?: number;
  unconvertedRequestCount?: number;
  missingUsageRequestCount?: number;
}
export interface UsageTotals extends UsagePricingEvidence {
  pricingStatus?: 'complete' | 'partial' | 'unpriced';
  requestCount: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  implicitCacheHitTokens: number;
  explicitCacheReadTokens: number;
  explicitCacheCreateTokens: number;
  /** Settled cost in major units (yuan). Authoritative for statistics. */
  cost?: number | string;
  /** Legacy minor-unit projection of `cost` (ROUND(cost*100)). Prefer `cost` for new UI. */
  costCents: number;
  costByCurrency?: CostByCurrency[];
}

export interface UsageBreakdown extends UsageTotals {
  id: string;
  label: string;
}

export interface CostByCurrency {
  currency: PriceCurrency;
  /** Exact original-currency sum in major units, when provided by the server. */
  costDecimal?: string;
  /** Rounded major-unit projection. Earlier platform responses used a decimal string. */
  cost?: number | string;
  /** Rounded minor-unit projection. */
  costCents: number;
}

export interface UsageSummary {
  /** Distinct callers across the full requested window, independent of ranking limits. */
  activeUserCount?: number;
  tenantId?: string;
  userId?: string;
  scope?: 'platform' | 'tenant' | 'self';
  from: string;
  to: string;
  billingPeriod?: UsageBillingPeriod;
  totals: UsageTotals;
  memberQuota?: MonthlyQuota;
  trend?: UsageTrendPoint[];
  meta?: UsageStatisticsMeta;
  byTenant?: (UsageBreakdown & { activeUserCount?: number })[];
  byUser?: UsageBreakdown[];
  byModel?: UsageBreakdown[];
  byInstance?: UsageBreakdown[];
  byTeam?: UsageBreakdown[];
  byProvider?: UsageBreakdown[];
  byAgent?: UsageBreakdown[];
  byApplication?: UsageBreakdown[];
  byOperation?: UsageBreakdown[];
  byStatus?: UsageBreakdown[];
  byApiKey?: UsageBreakdown[];
}

export interface UsageBillingPeriod {
  /** 周期起始日；例如 6 日对应展示区间 08-06 至 09-05。 */
  cycleDay: number;
  key: string;
  /** 含起始时刻。 */
  start: string;
  /** 不含结束时刻；界面展示的末日为此前一日。 */
  end: string;
}

export interface UsageTrendPoint extends UsageTotals {
  bucket: string;
  successCount: number;
  failureCount: number;
  /** Distinct users with real usage in this bucket. */
  activeUserCount?: number;
  latencyP50Ms?: number;
  latencyP95Ms?: number;
  latencyP99Ms?: number;
}

export interface UsageStatisticsMeta extends UsagePricingEvidence {
  generatedAt: string;
  dataFreshnessSeconds: number | null;
  sourceLagSeconds: number;
  isRecalculating: boolean;
  hasMissingEvents: boolean;
  pendingDeliveryEvents: number;
  failedDeliveryEvents: number;
  lastSuccessfulEventAt?: string;
  healthStatus: 'healthy' | 'degraded' | 'recalculating';
}

export interface UsageQueryParams {
  month?: string;
  days?: number;
  from?: string;
  to?: string;
  interval?: 'day' | 'hour' | 'month';
  sections?: string;
  metric?: 'tokens' | 'cost' | 'requests';
  /** 使用当前租户最近结算周期；仅租户和个人统计接口支持。 */
  period?: 'billing';
  /** 限定到该团队及其全部下级团队成员（任意层级）的用量。 */
  teamId?: string;
  /** 限定到租户内的单个成员；仅租户级统计接口接受该作用域。 */
  userId?: string;
  /** 平台统计限定到单个企业；仅平台统计接口接受该过滤。 */
  tenantId?: string;
}

export interface GatewayRequestTraceStage {
  stage: string;
  status: string;
  message?: string;
  latencyMs: number;
  at: string;
}

export type GatewayLLMPayloadKind = 'llm_request' | 'llm_response';

export interface GatewayLLMCaptureSummary {
  status: 'unavailable' | 'pending' | 'complete' | 'failed';
  requestBytes: number;
  responseBytes: number;
  responseChunks: number;
  completedAt?: string | null;
  error: string;
}

export interface GatewayLLMPayload {
  id: number;
  kind: GatewayLLMPayloadKind;
  sequence: number;
  protocol: string;
  mediaType: string;
  isStream: boolean;
  isTerminal: boolean;
  payloadBase64: string;
  byteLength: number;
  sha256: string;
  observedAt: string;
  createdAt: string;
}

export interface GatewayLLMContextQuery {
  afterId?: number;
  limit?: number;
}

export interface GatewayLLMContextPage {
  requestId: string;
  capture: GatewayLLMCaptureSummary;
  data: GatewayLLMPayload[];
  pagination: {
    nextAfterId: number;
    hasMore: boolean;
  };
}

export interface GatewayRequestTraceSpan {
  traceId?: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: string;
  status: string;
  message?: string;
  startedAt: string;
  endedAt?: string;
  durationMs: number;
  attributes?: GatewayTraceAttributes;
  errorReason?: string;
  errorMessage?: string;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
  costCents?: number;
  costCurrency?: PriceCurrency | 'UNKNOWN';
}

export interface GatewayRequestTrace {
  requestId: string;
  traceId?: string;
  tenantId: string;
  userId: string;
  userDisplayName?: string;
  userEmail?: string;
  teamId?: string;
  instanceId?: string;
  modelCatalogId?: string;
  providerId?: string;
  clientId?: string;
  clientKind?: string;
  clientLabel?: string;
  clientApp: string;
  clientVersion?: string;
  clientDetection: string;
  applicationId?: string;
  appKind?: string;
  callerType?: string;
  agentId?: string;
  agentName?: string;
  callerName?: string;
  callerRuntime?: string;
  operation: string;
  streaming: boolean;
  provider?: string;
  modelId?: string;
  modelName?: string;
  platformModel?: string;
  upstreamModel?: string;
  routeDecision?: GatewayRouteDecision;
  status: 'started' | 'succeeded' | 'failed' | string;
  stage: string;
  statusCode: number;
  errorReason?: string;
  errorMessage?: string;
  requestSnapshot?: ExternalProtocolSnapshot;
  responseSnapshot?: ExternalProtocolSnapshot;
  stageEvents?: GatewayRequestTraceStage[];
  spans?: GatewayRequestTraceSpan[];
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  implicitCacheHitTokens: number;
  explicitCacheReadTokens: number;
  explicitCacheCreate5mTokens: number;
  explicitCacheCreate1hTokens: number;
  costCents: number;
  costCurrency: PriceCurrency | 'UNKNOWN';
  latencyMs: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface GatewayRequestTraceQuery {
  model?: string;
  page?: number;
  pageSize?: number;
  requestId?: string;
  traceId?: string;
  search?: string;
  status?: string;
  callerType?: string;
  agentId?: string;
  gatewayRevision?: string;
  gatewayInstance?: string;
  from?: string;
  to?: string;
  interval?: 'hour' | 'day';
  limit?: number;
}

export interface GatewayRequestTraceList {
  data: GatewayRequestTrace[];
  pagination: PaginationMeta;
}

export interface GatewayRequestTraceStatisticsTotals {
  requestCount: number;
  succeededCount: number;
  failedCount: number;
  successRate: number;
  avgLatencyMs: number;
  avgFirstChunkLatencyMs: number;
  totalTokens: number;
  costCents: number;
  costCurrency: string;
  abnormalCount: number;
}

export interface GatewayRequestTraceTrendPoint {
  bucket: string;
  requestCount: number;
  succeededCount: number;
  failedCount: number;
}

export interface GatewayRequestTraceStatusCount {
  status: string;
  count: number;
}

export interface GatewayRequestTraceStatistics {
  totals: GatewayRequestTraceStatisticsTotals;
  trend: GatewayRequestTraceTrendPoint[];
  byStatus: GatewayRequestTraceStatusCount[];
}

export interface UsageExportJob {
  id: string;
  tenantId: string;
  requestedBy?: string;
  scope: string;
  filters: UsageExportFilters;
  status: string;
  rowCount: number;
  createdAt: string;
}

export interface UsageExportRow {
  createdAt: string;
  userId: string;
  teamId?: string;
  instanceId?: string;
  modelCatalogId?: string;
  providerId?: string;
  requestId: string;
  clientId?: string;
  clientKind?: string;
  clientLabel?: string;
  agentId?: string;
  agentName?: string;
  modelId?: string;
  modelName?: string;
  applicationId?: string;
  appKind?: string;
  provider?: string;
  platformModel?: string;
  upstreamModel?: string;
  operation?: string;
  statusCode: number;
  errorReason?: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  implicitCacheHitTokens: number;
  explicitCacheReadTokens: number;
  explicitCacheCreate5mTokens: number;
  explicitCacheCreate1hTokens: number;
  costCents: number;
  costCurrency: PriceCurrency;
  latencyMs: number;
  hasUsage: boolean;
}

export interface UsageExportDetail {
  job: UsageExportJob;
  rows: UsageExportRow[];
}

export interface UsageRecalculationJob {
  id: string;
  tenantId: string;
  requestedBy?: string;
  from: string;
  to: string;
  status: string;
  result: UsageRecalculationResult;
  errorReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProviderBill {
  id: string;
  tenantId: string;
  providerId?: string;
  billingMonth: string;
  currency: PriceCurrency;
  amountCents: number;
  fileName?: string;
  fileSha256?: string;
  importedBy?: string;
  status: string;
  createdAt: string;
}

export interface ImportProviderBillRequest {
  providerId?: string;
  billingMonth: string;
  currency?: PriceCurrency;
  amountCents: number;
  fileName?: string;
  fileContent?: string;
}

export interface BillingCalibration {
  id: string;
  tenantId: string;
  providerBillId?: string;
  providerId?: string;
  billingMonth: string;
  estimatedCostCents: number;
  billedCostCents: number;
  differenceCents: number;
  differenceRatio: number;
  reason: string;
  status: string;
  confirmedBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ExchangeRate {
  baseCurrency: string;
  quoteCurrency: string;
  rateDate: string;
  rate: number;
  source: string;
}

export interface SyncExchangeRateRequest {
  date?: string;
}

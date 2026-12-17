import dayjs from 'dayjs';
import { tenantRoute } from '@keeco/shared/menu/consoleRoutes';

export interface GatewayTraceQueryForm {
  keyword?: string;
  agentId?: string;
  model?: string;
  gatewayRevision?: string;
  gatewayInstance: 'all' | 'gateway-a' | 'gateway-b' | 'api';
  status: 'all' | 'succeeded' | 'failed';
  callerType: 'all' | 'platform' | 'tl_agent' | 'coding_agent' | 'gateway_api' | 'self_gateway';
  from?: string;
  to?: string;
}

export const DEFAULT_GATEWAY_TRACE_FILTERS: GatewayTraceQueryForm = {
  keyword: '',
  agentId: '',
  gatewayRevision: '',
  gatewayInstance: 'all',
  status: 'all',
  callerType: 'all',
  from: undefined,
  to: undefined
};

export interface GatewayRequestTracesLinkInput {
  q?: string;
  agentId?: string;
  model?: string;
  status?: GatewayTraceQueryForm['status'];
  callerType?: GatewayTraceQueryForm['callerType'];
  gatewayRevision?: string;
  gatewayInstance?: GatewayTraceQueryForm['gatewayInstance'];
  from?: string;
  to?: string;
  requestId?: string;
}

export interface GatewayTraceUrlState {
  filters: GatewayTraceQueryForm;
  requestId?: string;
}

const STATUS_VALUES = new Set(['all', 'succeeded', 'failed']);
const CALLER_TYPE_VALUES = new Set([
  'all',
  'platform',
  'tl_agent',
  'coding_agent',
  'gateway_api',
  'self_gateway'
]);
const GATEWAY_INSTANCE_VALUES = new Set(['all', 'gateway-a', 'gateway-b', 'api']);

/** Build `/tenant/traces?tid=...` for cross-page drill-down. */
export function gatewayRequestTracesPath(
  tenantId: string,
  input: GatewayRequestTracesLinkInput = {}
): string {
  const params = gatewayTraceSearchParams({
    filters: {
      keyword: input.q?.trim() ?? '',
      agentId: input.agentId?.trim() ?? '',
      model: input.model?.trim(),
      gatewayRevision: input.gatewayRevision?.trim() ?? '',
      gatewayInstance: input.gatewayInstance ?? 'all',
      status: input.status ?? 'all',
      callerType: input.callerType ?? 'all',
      from: input.from,
      to: input.to
    },
    requestId: input.requestId
  });
  return tenantRoute(tenantId, 'traces', Object.fromEntries(params.entries()));
}

/** Returning from a request or span restores the original list filters. */
export function traceListReturnPath(tenantId: string, search?: unknown): string {
  const filters = new URLSearchParams(typeof search === 'string' ? search : '');
  filters.delete('tid');
  return tenantRoute(tenantId, 'traces', Object.fromEntries(filters));
}

/** Build the query-parameterized trace detail route. */
export function traceDetailPath(
  tenantId: string,
  requestId: string,
  options: { spanId?: string } = {}
): string {
  return tenantRoute(tenantId, 'traces/detail', {
    request: requestId,
    spanId: options.spanId?.trim()
  });
}

/** Build the query-parameterized dedicated Span page. */
export function spanDetailPath(tenantId: string, requestId: string, spanId: string): string {
  return tenantRoute(tenantId, 'traces/span', { request: requestId, span: spanId });
}

export function gatewayTraceStateFromSearch(searchParams: URLSearchParams): GatewayTraceUrlState {
  const statusRaw = searchParams.get('status')?.trim() ?? 'all';
  const callerTypeValue = searchParams.get('callerType')?.trim() ?? 'all';
  const callerTypeRaw = ['agent_runtime', 'instance_gateway'].includes(callerTypeValue)
    ? 'tl_agent'
    : callerTypeValue;
  const gatewayInstanceRaw = searchParams.get('gatewayInstance')?.trim() ?? 'all';
  const requestId =
    valueOrUndefined(searchParams.get('requestId')) ?? valueOrUndefined(searchParams.get('id'));

  return {
    filters: {
      keyword: searchParams.get('q')?.trim() ?? '',
      agentId: searchParams.get('agentId')?.trim() ?? '',
      ...(searchParams.get('model') ? { model: searchParams.get('model')!.trim() } : {}),
      gatewayRevision: searchParams.get('gatewayRevision')?.trim() ?? '',
      gatewayInstance: GATEWAY_INSTANCE_VALUES.has(gatewayInstanceRaw)
        ? (gatewayInstanceRaw as GatewayTraceQueryForm['gatewayInstance'])
        : 'all',
      status: STATUS_VALUES.has(statusRaw) ? (statusRaw as GatewayTraceQueryForm['status']) : 'all',
      callerType: CALLER_TYPE_VALUES.has(callerTypeRaw)
        ? (callerTypeRaw as GatewayTraceQueryForm['callerType'])
        : 'all',
      from: valueOrUndefined(searchParams.get('from')),
      to: valueOrUndefined(searchParams.get('to'))
    },
    requestId
  };
}

export function gatewayTraceSearchParams(state: GatewayTraceUrlState): URLSearchParams {
  const params = new URLSearchParams();
  const { filters, requestId } = state;
  const keyword = filters.keyword?.trim() ?? '';
  const agentId = filters.agentId?.trim() ?? '';
  const gatewayRevision = filters.gatewayRevision?.trim() ?? '';

  if (keyword) params.set('q', keyword);
  if (agentId) params.set('agentId', agentId);
  if (filters.model?.trim()) params.set('model', filters.model.trim());
  if (gatewayRevision) params.set('gatewayRevision', gatewayRevision);
  if (filters.gatewayInstance && filters.gatewayInstance !== 'all') {
    params.set('gatewayInstance', filters.gatewayInstance);
  }
  if (filters.status && filters.status !== 'all') params.set('status', filters.status);
  if (filters.callerType && filters.callerType !== 'all') {
    params.set('callerType', filters.callerType);
  }
  if (filters.from?.trim()) params.set('from', filters.from.trim());
  if (filters.to?.trim()) params.set('to', filters.to.trim());
  if (requestId?.trim()) params.set('requestId', requestId.trim());
  return params;
}

export function gatewayTraceSearchEquals(a: URLSearchParams, b: URLSearchParams): boolean {
  return a.toString() === b.toString();
}

/** Default studio window when the URL has no explicit from/to. */
export const DEFAULT_TRACE_RANGE_DAYS = 7;

export function defaultGatewayTraceRange(now = dayjs()): { from: string; to: string } {
  return {
    from: now.subtract(DEFAULT_TRACE_RANGE_DAYS, 'day').startOf('minute').toISOString(),
    to: now.endOf('minute').toISOString()
  };
}

/** Fill missing time bounds so list + statistics share the same studio window. */
export function withDefaultGatewayTraceRange(
  filters: GatewayTraceQueryForm,
  now = dayjs()
): GatewayTraceQueryForm {
  if (filters.from?.trim() && filters.to?.trim()) return filters;
  const range = defaultGatewayTraceRange(now);
  return {
    ...filters,
    from: filters.from?.trim() || range.from,
    to: filters.to?.trim() || range.to
  };
}

/** Hour buckets for short windows; day buckets otherwise. */
export function gatewayTraceStatisticsInterval(from?: string, to?: string): 'hour' | 'day' {
  if (!from?.trim() || !to?.trim()) return 'day';
  const start = dayjs(from);
  const end = dayjs(to);
  if (!start.isValid() || !end.isValid()) return 'day';
  return end.diff(start, 'hour', true) <= 48 ? 'hour' : 'day';
}

function valueOrUndefined(value: string | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

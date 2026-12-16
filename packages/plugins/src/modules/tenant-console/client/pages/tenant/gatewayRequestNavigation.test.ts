import { describe, expect, it } from 'vitest';
import dayjs from 'dayjs';
import {
  DEFAULT_GATEWAY_TRACE_FILTERS,
  gatewayRequestTracesPath,
  gatewayTraceSearchParams,
  gatewayTraceStatisticsInterval,
  gatewayTraceStateFromSearch,
  spanDetailPath,
  traceDetailPath,
  withDefaultGatewayTraceRange
} from './gatewayRequestNavigation';

describe('gatewayRequestNavigation', () => {
  it('builds a filtered traces path for user email drill-down', () => {
    expect(gatewayRequestTracesPath('TenantA', { q: 'alice@example.com' })).toBe(
      '/tenant/traces?tid=TenantA&q=alice%40example.com'
    );
  });

  it('builds an agentId-filtered path', () => {
    expect(gatewayRequestTracesPath('TenantA', { agentId: 'coding_agent' })).toBe(
      '/tenant/traces?tid=TenantA&agentId=coding_agent'
    );
  });

  it('builds a trace detail path with optional spanId', () => {
    expect(traceDetailPath('TenantA', 'req-1')).toBe(
      '/tenant/traces/detail?tid=TenantA&request=req-1'
    );
    expect(traceDetailPath('TenantA', 'req-1', { spanId: 'span-llm' })).toBe(
      '/tenant/traces/detail?tid=TenantA&request=req-1&spanId=span-llm'
    );
  });

  it('builds a dedicated span detail path', () => {
    expect(spanDetailPath('TenantA', 'req-1', 'span-llm')).toBe(
      '/tenant/traces/span?tid=TenantA&request=req-1&span=span-llm'
    );
  });

  it('round-trips URL search params including time range', () => {
    const params = gatewayTraceSearchParams({
      filters: {
        ...DEFAULT_GATEWAY_TRACE_FILTERS,
        keyword: 'glm-5',
        agentId: 'agent-1',
        status: 'failed',
        callerType: 'tl_agent',
        from: '2026-07-01T00:00:00.000Z',
        to: '2026-07-22T23:59:59.000Z'
      },
      requestId: 'req-1'
    });
    expect(gatewayTraceStateFromSearch(params)).toEqual({
      filters: {
        keyword: 'glm-5',
        agentId: 'agent-1',
        gatewayRevision: '',
        gatewayInstance: 'all',
        status: 'failed',
        callerType: 'tl_agent',
        from: '2026-07-01T00:00:00.000Z',
        to: '2026-07-22T23:59:59.000Z'
      },
      requestId: 'req-1'
    });
  });

  it('accepts id as an alias for requestId', () => {
    const params = new URLSearchParams('id=req-alias');
    expect(gatewayTraceStateFromSearch(params).requestId).toBe('req-alias');
  });

  it('fills a 7-day default range and picks hour/day intervals', () => {
    const now = dayjs('2026-07-22T12:00:00.000Z');
    const withDefaults = withDefaultGatewayTraceRange(DEFAULT_GATEWAY_TRACE_FILTERS, now);
    expect(withDefaults.from).toBe(now.subtract(7, 'day').startOf('minute').toISOString());
    expect(withDefaults.to).toBe(now.endOf('minute').toISOString());
    expect(
      gatewayTraceStatisticsInterval('2026-07-22T00:00:00.000Z', '2026-07-22T12:00:00.000Z')
    ).toBe('hour');
    expect(
      gatewayTraceStatisticsInterval('2026-07-01T00:00:00.000Z', '2026-07-22T00:00:00.000Z')
    ).toBe('day');
  });
});

import type { FastifyInstance, FastifyReply } from 'fastify';
import type { MonitorService } from '@keeco/monitor';
import { validProductMetric } from '@keeco/contracts';

/**
 * Browser RUM ingress (`POST /api/public/v1/telemetry/rum`), contract pinned
 * to the legacy observability module: small non-authenticated, deliberately
 * non-identifying payloads (web-vital samples, error fingerprints and bounded
 * product observations). Browser observations are not task/accounting facts. Valid
 * envelopes are recorded into the bounded Monitor diagnostic window and
 * acknowledged with 202; anything else is rejected without retention.
 */

const MAX_RUM_BODY_BYTES = 8 << 10;
const FINGERPRINT_PATTERN = /^[a-f0-9]{8,64}$/;
const RELEASE_PATTERN = /^[A-Za-z0-9._-]{0,64}$/;
const WEB_VITAL_NAMES = ['CLS', 'INP', 'LCP', 'FCP', 'TTFB'] as const;
const RATINGS = ['good', 'needs-improvement', 'poor'] as const;
const ERROR_SOURCES = [
  'global',
  'unhandled_rejection',
  'page_boundary',
  'route_boundary',
  'react_recoverable',
  'root'
] as const;

interface RumPayload {
  readonly app?: unknown;
  readonly kind?: unknown;
  readonly name?: unknown;
  readonly rating?: unknown;
  readonly source?: unknown;
  readonly fingerprint?: unknown;
  readonly release?: unknown;
  readonly value?: unknown;
}

function rumProblem(reply: FastifyReply, requestId: string, code: string, message: string) {
  return reply.code(400).send({ error: { code, message, requestId } });
}

function validRumPayload(payload: RumPayload): boolean {
  if (
    (payload.app !== 'admin' && payload.app !== 'app' && payload.app !== 'employee') ||
    typeof payload.release !== 'string' ||
    !RELEASE_PATTERN.test(payload.release)
  ) {
    return false;
  }
  if (payload.kind === 'web_vital') {
    return (
      typeof payload.name === 'string' &&
      (WEB_VITAL_NAMES as readonly string[]).includes(payload.name) &&
      typeof payload.rating === 'string' &&
      (RATINGS as readonly string[]).includes(payload.rating) &&
      (payload.source === undefined || payload.source === '') &&
      (payload.fingerprint === undefined || payload.fingerprint === '') &&
      typeof payload.value === 'number' &&
      Number.isFinite(payload.value) &&
      payload.value >= 0 &&
      payload.value <= 600_000
    );
  }
  if (payload.kind === 'product_metric') {
    return (
      payload.app === 'app' &&
      validProductMetric(payload.name, payload.value) &&
      Object.keys(payload).every((key) => ['app', 'kind', 'name', 'value', 'release'].includes(key))
    );
  }
  return (
    payload.kind === 'error' &&
    (payload.rating === undefined || payload.rating === '') &&
    (payload.value === undefined || payload.value === 0) &&
    typeof payload.name === 'string' &&
    payload.name.length > 0 &&
    payload.name.length <= 64 &&
    typeof payload.fingerprint === 'string' &&
    FINGERPRINT_PATTERN.test(payload.fingerprint) &&
    typeof payload.source === 'string' &&
    (ERROR_SOURCES as readonly string[]).includes(payload.source)
  );
}

export function registerTelemetryRoutes(
  app: FastifyInstance,
  options: { monitor: MonitorService }
): void {
  app.post('/api/public/v1/telemetry/rum', async (request, reply) => {
    const raw = request.body;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return rumProblem(reply, request.id, 'rum_payload_invalid', '浏览器遥测载荷无效。');
    }
    const payload = raw as RumPayload;
    if (
      request.headers['content-length'] !== undefined &&
      Number(request.headers['content-length']) > MAX_RUM_BODY_BYTES
    ) {
      return rumProblem(reply, request.id, 'rum_payload_invalid', '浏览器遥测载荷无效。');
    }
    if (!validRumPayload(payload)) {
      return rumProblem(reply, request.id, 'rum_payload_invalid', '浏览器遥测载荷无效。');
    }
    options.monitor.record({
      layer: 'L4',
      level: payload.kind === 'error' ? 'warn' : 'info',
      component: 'telemetry',
      name: `rum.${payload.kind}.${String(payload.name)}`,
      message:
        payload.kind === 'product_metric'
          ? `${String(payload.name)}=${String(payload.value)} on app (browser observation)`
          : payload.kind === 'web_vital'
            ? `${String(payload.name)}=${String(payload.value)} (${String(payload.rating)}) on ${String(payload.app)}`
            : `error ${String(payload.name)} via ${String(payload.source)} [${String(payload.fingerprint)}] on ${String(payload.app)}`,
      requestId: request.id
    });
    return reply.code(202).send({ status: 'accepted' });
  });
}

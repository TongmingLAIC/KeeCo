import { collaborationBridge } from './collaboration-bridge.js';
import { ConfirmedDeliveryRejection, type OutboundDelivery } from '@keeco/channels';
import { EgressError, type EgressBindInput, type EgressService } from '@keeco/connections';
import {
  type FeishuChannelRequest,
  type FeishuDeliveryAuthority,
  type FeishuPlatformCredentialBinding
} from '@keeco/plugins/composition/libraries/channel-delivery';

/** Provider protocol names only; publication and domain permission mapping are
 * owned by the application composition root. These are not new permissions. */
export const FEISHU_CHANNEL_SEND_OPERATION = 'send-message';
export const FEISHU_CHANNEL_UPDATE_OPERATION = 'update-card';
const ORIGIN = 'https://open.feishu.cn';
const TOKEN_URL = ORIGIN + '/open-apis/auth/v3/tenant_access_token/internal';
const MESSAGES_URL = ORIGIN + '/open-apis/im/v1/messages';
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_REQUEST_BYTES = 1024 * 1024;
type SelectedDelivery = OutboundDelivery & { messageId?: string };

/** Both inputs must come from existing installation, resource, credential and
 * execution authorities. This adapter creates no connection, call, grant or
 * ledger identity. Each credential source must revalidate at actual dispatch;
 * business markEffectStarted must be the original execution/outbox fence. */
export interface PreparedFeishuDelivery {
  authentication: EgressBindInput;
  delivery: EgressBindInput;
  platformBinding?: FeishuPlatformCredentialBinding;
}

function refused(): ConfirmedDeliveryRejection {
  return new ConfirmedDeliveryRejection('delivery_request_refused');
}
function isAuditFailure(error: unknown): error is EgressError {
  return error instanceof EgressError && error.code === 'egress_audit_failed';
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw refused();
  return value as Record<string, unknown>;
}
function sameBody(actual: Record<string, unknown>, expected: Record<string, unknown>): boolean {
  const keys = Object.keys(actual);
  return (
    keys.length === Object.keys(expected).length &&
    keys.every((key) => actual[key] === expected[key])
  );
}

function expectedRequests(selected: SelectedDelivery) {
  const bridge = collaborationBridge();
  if (!bridge) throw refused();
  if (selected.provider !== 'feishu' || !selected.tenantId || !selected.accountId) throw refused();
  if (selected.messageId !== undefined) {
    if (!selected.messageId.trim() || !selected.content) throw refused();
    return {
      url: MESSAGES_URL + '/' + encodeURIComponent(selected.messageId),
      method: 'PATCH',
      bodies: [{ content: JSON.stringify(bridge.card(selected.content)) }] as Record<
        string,
        unknown
      >[]
    };
  }
  const destination = selected.providerConversation.trim();
  const type = destination.startsWith('user:') ? 'open_id' : 'chat_id';
  const receiveId = destination.replace(/^(?:user:|chat:)/, '');
  if (!receiveId) throw refused();
  const parts = bridge.parts(selected, receiveId);
  return {
    url: MESSAGES_URL + '?receive_id_type=' + type,
    method: 'POST',
    bodies: parts.map(({ msg_type, content }) => ({ receive_id: receiveId, msg_type, content }))
  };
}

function validateBinding(
  input: EgressBindInput,
  selected: SelectedDelivery,
  authentication: boolean
) {
  if (
    input.provider.id !== 'feishu' ||
    !input.provider.endpoints.origins.includes(ORIGIN) ||
    !input.connectionId ||
    !input.call.runId ||
    !input.call.callId ||
    !Number.isFinite(input.operation.timeoutMs) ||
    input.operation.timeoutMs <= 0 ||
    (authentication
      ? input.activity !== 'authentication' || input.operation.effect !== 'none'
      : input.tenantId !== selected.tenantId ||
        input.activity !== undefined ||
        input.operation.effect !== 'external-unknown' ||
        input.operation.id !==
          (selected.messageId !== undefined
            ? FEISHU_CHANNEL_UPDATE_OPERATION
            : FEISHU_CHANNEL_SEND_OPERATION) ||
        !input.operation.dataClasses.includes('external-write') ||
        !input.operation.dataClasses.includes('message-send') ||
        typeof input.markEffectStarted !== 'function')
  )
    throw refused();
}

/** Stream the entire JSON response within a shared invocation budget, including
 * token responses. No provider body is copied into an error or audit message. */
export async function readFeishuChannelResponse(
  response: Response,
  signal: AbortSignal,
  budget: { remaining: number }
): Promise<Record<string, unknown>> {
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > budget.remaining)) {
    await response.body?.cancel();
    throw new Error('delivery_failed');
  }
  if (!response.body) throw new Error('delivery_failed');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let stop: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    const cancel = () => reject(new Error('delivery_failed'));
    signal.addEventListener('abort', cancel, { once: true });
    stop = () => signal.removeEventListener('abort', cancel);
  });
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await Promise.race([reader.read(), aborted]);
      if (next.done) break;
      budget.remaining -= next.value.byteLength;
      if (budget.remaining < 0) throw new Error('delivery_failed');
      chunks.push(next.value);
    }
    return object(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    );
  } catch {
    await reader.cancel().catch(() => undefined);
    throw new Error('delivery_failed');
  } finally {
    stop?.();
    reader.releaseLock();
  }
}

/** Concrete channel-to-egress adapter. The trusted prepare callback must bind
 * real authorities; the adapter itself pins paths/bodies, disables gateway
 * refresh and redirect replay, and owns both capabilities through settlement. */
export function createFeishuChannelDeliveryAuthority(options: {
  egress: Pick<EgressService, 'bind'>;
  prepare(delivery: Readonly<SelectedDelivery>): Promise<PreparedFeishuDelivery>;
}): FeishuDeliveryAuthority {
  const bind = options.egress.bind.bind(options.egress);
  const prepare = options.prepare;
  return async (input, task) => {
    const selected = structuredClone(input);
    const expected = expectedRequests(selected);
    const capabilities: { close(): void; settle(): Promise<void> }[] = [];
    const pending = new Set<Promise<Record<string, unknown>>>();
    const lifetime = new AbortController();
    const budget = { remaining: MAX_RESPONSE_BYTES };
    let accepting = true,
      busy = false,
      tokenAttempted = false;
    let tenantToken: string | undefined;
    let nextPart = 0,
      completedParts = 0,
      businessMayHaveEffect = false;
    let failed = false,
      failure: unknown,
      requestFailure: unknown;
    let result: Awaited<ReturnType<typeof task>> | undefined;
    try {
      const prepared = await prepare(structuredClone(selected));
      validateBinding(prepared.authentication, selected, true);
      validateBinding(prepared.delivery, selected, false);
      const platform = prepared.platformBinding
        ? structuredClone(prepared.platformBinding)
        : undefined;
      if (
        platform &&
        (platform.credentialTenantId !== '' ||
          platform.deliveryTenantId !== selected.tenantId ||
          platform.provider !== 'feishu' ||
          platform.appId !== selected.accountId)
      )
        throw refused();
      if (
        prepared.authentication.tenantId !== selected.tenantId &&
        !(platform && prepared.authentication.tenantId === '')
      )
        throw refused();
      const bindInput = (value: EgressBindInput, authentication: boolean) => {
        const markEffectStarted = value.markEffectStarted;
        const capability = bind({
          ...value,
          operation: structuredClone(value.operation),
          call: structuredClone(value.call),
          obligations: structuredClone(value.obligations),
          refresh: false,
          provider: {
            ...value.provider,
            endpoints: { ...value.provider.endpoints, origins: [ORIGIN] },
            redirectPolicy: 'manual'
          },
          ...(!authentication
            ? {
                markEffectStarted() {
                  businessMayHaveEffect = true;
                  markEffectStarted!();
                }
              }
            : {})
        });
        const close =
          typeof capability.close === 'function' ? capability.close.bind(capability) : undefined;
        const settle =
          typeof capability.settle === 'function' ? capability.settle.bind(capability) : undefined;
        // Retain any available cleanup even when a malformed bind port omits
        // the other method. Such a capability is never exposed to the task.
        capabilities.push({
          close: close ?? (() => undefined),
          settle: settle ?? (async () => undefined)
        });
        if (!close || !settle) throw refused();
        return capability;
      };
      const authentication = bindInput(prepared.authentication, true);
      const delivery = bindInput(prepared.delivery, false);
      const perform: FeishuChannelRequest = async (url, init = {}, phase = 'send') => {
        const earlierEffect = businessMayHaveEffect;
        const tokenPhase = phase === 'token';
        let entered = false;
        try {
          if (!accepting || busy || (phase !== 'token' && phase !== 'send')) throw refused();
          busy = true;
          entered = true;
          const parsed = new URL(url);
          if (
            parsed.origin !== ORIGIN ||
            parsed.username ||
            parsed.password ||
            parsed.hash ||
            url !== (tokenPhase ? TOKEN_URL : expected.url)
          )
            throw refused();
          if (
            (init.method ?? 'GET') !== (tokenPhase ? 'POST' : expected.method) ||
            typeof init.body !== 'string' ||
            Buffer.byteLength(init.body, 'utf8') > MAX_REQUEST_BYTES
          )
            throw refused();
          const headers = new Headers(init.headers);
          if (
            headers.get('content-type') !== 'application/json' ||
            [...headers.keys()].some(
              (key) => !['content-type', 'authorization', 'accept'].includes(key)
            )
          )
            throw refused();
          const body = object(JSON.parse(init.body));
          if (tokenPhase) {
            if (
              tokenAttempted ||
              nextPart ||
              headers.has('authorization') ||
              !sameBody(body, { app_id: selected.accountId, app_secret: body.app_secret }) ||
              typeof body.app_secret !== 'string' ||
              !body.app_secret ||
              body.app_secret.length > 8192
            )
              throw refused();
            tokenAttempted = true;
          } else {
            if (
              !tenantToken ||
              headers.get('authorization') !== 'Bearer ' + tenantToken ||
              nextPart >= expected.bodies.length ||
              !sameBody(body, expected.bodies[nextPart]!)
            )
              throw refused();
            nextPart++;
          }
          const source = tokenPhase ? prepared.authentication : prepared.delivery;
          const signal = AbortSignal.any([
            lifetime.signal,
            AbortSignal.timeout(source.operation.timeoutMs),
            ...(source.signal ? [source.signal] : []),
            ...(init.signal ? [init.signal] : [])
          ]);
          const response = await (tokenPhase ? authentication : delivery)(url, {
            method: tokenPhase ? 'POST' : expected.method,
            headers,
            body: init.body,
            redirect: 'manual',
            signal
          });
          if (!response.ok) {
            await response.body?.cancel();
            if (response.status >= 400 && response.status < 500) {
              if (!tokenPhase) businessMayHaveEffect = earlierEffect;
              throw new ConfirmedDeliveryRejection('delivery_failed');
            }
            throw new Error('delivery_failed');
          }
          const value = await readFeishuChannelResponse(response, signal, budget);
          if (tokenPhase) {
            if (
              value.code !== 0 ||
              typeof value.tenant_access_token !== 'string' ||
              !value.tenant_access_token
            )
              throw refused();
            tenantToken = value.tenant_access_token;
          } else {
            if (typeof value.code === 'number' && value.code !== 0) {
              businessMayHaveEffect = earlierEffect;
              throw new ConfirmedDeliveryRejection('delivery_failed');
            }
            if (value.code !== 0) throw new Error('delivery_failed');
            if (expected.method === 'POST') {
              const data = object(value.data);
              if (typeof data.message_id !== 'string' || !data.message_id)
                throw new Error('delivery_failed');
            }
            completedParts++;
          }
          return value;
        } catch (error) {
          if (isAuditFailure(error)) throw error;
          if (!businessMayHaveEffect && (tokenPhase || error instanceof ConfirmedDeliveryRejection))
            throw new ConfirmedDeliveryRejection('delivery_failed');
          // eslint-disable-next-line preserve-caught-error -- Upstream errors may contain secret-bearing request/response diagnostics.
          throw new Error('delivery_failed');
        } finally {
          if (entered) busy = false;
        }
      };
      const request: FeishuChannelRequest = (...args) => {
        const work = perform(...args).catch((error: unknown) => {
          requestFailure ??= error;
          throw error;
        });
        pending.add(work);
        void work.then(
          () => pending.delete(work),
          () => pending.delete(work)
        );
        return work;
      };
      result = await task(request, platform);
      if (!tenantToken || completedParts !== expected.bodies.length) throw refused();
    } catch (error) {
      failed = true;
      failure = error;
    } finally {
      accepting = false;
      lifetime.abort();
      for (const capability of capabilities) {
        try {
          capability.close();
        } catch (error) {
          failed = true;
          if (!isAuditFailure(failure) || isAuditFailure(error)) failure = error;
        }
      }
      await Promise.allSettled([...pending]);
      const settled = await Promise.allSettled(
        capabilities.map((capability) => Promise.resolve().then(() => capability.settle()))
      );
      for (const outcome of settled)
        if (outcome.status === 'rejected') {
          failed = true;
          if (!isAuditFailure(failure) || isAuditFailure(outcome.reason)) failure = outcome.reason;
        }
    }
    if (requestFailure !== undefined) {
      failed = true;
      if (!isAuditFailure(failure)) failure = requestFailure;
    }
    if (failed) {
      if (isAuditFailure(failure)) throw failure;
      if (!businessMayHaveEffect && failure instanceof ConfirmedDeliveryRejection) throw failure;
      throw new Error('delivery_failed');
    }
    return result!;
  };
}

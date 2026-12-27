import {
  describeMobileDevice,
  performMobileDeviceAction,
  mobileDeviceCapabilities
} from './mobileDevice';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { builtinModelServiceRegistrations } from '@keeco/contracts/omniroute/model-service-setup.generated';
import {
  handleMobileNativeApiRequest,
  hasMobileNativeCarrier,
  resetMobileNativeTransportForTest
} from './mobileNativeTransport';
import { getSessionItems, streamSessionEvents } from '../../app/session/sessionApi';
import { pendingSessionSubmission, sendSessionInput } from '../../app/session/submission';
import type { SessionEventView, SessionPreviewFrameView } from '../../app/session/types';
import { decideRunApproval } from '../../app/genui/api';
import { apiCommand } from './client';
import {
  clearSessionHint,
  getSessionFlag,
  markSessionAbsent,
  markSessionPresent,
  onAuthChallenge
} from './session';

/**
 * Phase 5a account-vertical verification (client half). The transport is the
 * shared UI's ONLY path to the native trusted host; these assertions pin:
 *
 *  - web default unchanged: without a carrier every /api path returns null
 *    (the fetch path stays byte-for-byte the previous behavior), and carrier
 *    ABSENCE is never cached — a carrier that disappears mid-session yields
 *    null (fetch fallback) and one that (re)appears is picked up immediately;
 *  - activation is capability-derived: a carrier that does not report
 *    verified_mobile_runtime answers typed 503 unavailability, never a fake
 *    success and never a localhost fetch — and once it reports ready, the
 *    same carrier serves mapped paths without a restart;
 *  - the three mapped paths answer from the trusted account view with the
 *    REAL owner-user projection (roles come from the view verbatim — no
 *    role synthesis), and a null current-account is an honest 401;
 *  - every other /api path answers the typed mobile_native_unavailable 503;
 *  - a carrier answering a foreign correlation key, a foreign protocol
 *    major, garbage, or nothing at all before the deadline is a TYPED
 *    transport failure (never not-ready, never a raw exception).
 *
 * Fixtures emit REAL protocol v1.1 envelopes (the contracts validator inside
 * the shared client parses them exactly as the native host would produce
 * them); no production capability check is weakened to make them pass.
 */

interface CarrierCall {
  operation: string;
  payload: Record<string, unknown> | null;
}

/** A truthful READY capability report of the current Android build. */
const READY_CAPABILITIES: Record<string, boolean> = {
  verified_mobile_runtime: true,
  local_sqlite: true,
  os_secure_storage: true,
  local_execution: false,
  private_files: false,
  offline_pending_queue: false
};

function installCarrier(handler: (call: CarrierCall, key: string) => unknown): {
  calls: CarrierCall[];
  carrier: object;
} {
  const calls: CarrierCall[] = [];
  const carrier = {
    request: (envelope: {
      key: string;
      operation: string;
      payload: Record<string, unknown> | null;
    }) =>
      new Promise((resolve) => {
        calls.push({ operation: envelope.operation, payload: envelope.payload });
        resolve(
          handler({ operation: envelope.operation, payload: envelope.payload }, envelope.key)
        );
      })
  };
  vi.stubGlobal('__keecoNativeBridge', carrier);
  return { calls, carrier };
}

const describeResult = (
  key: string,
  capabilities: Record<string, boolean> = READY_CAPABILITIES,
  minor = 4
) => ({
  kind: 'result',
  protocol: { major: 1, minor },
  key,
  result: { protocol: { major: 1, minor }, capabilities, platformLabel: 'android' }
});

const ownerView = {
  kind: 'local-owner',
  ownerId: '0192abba-0000-7000-8000-000000000001',
  deviceId: '0192abba-0000-7000-8000-000000000004',
  deviceName: 'KeeCo mobile',
  scope: {
    userId: '0192abba-0000-7000-8000-000000000002',
    tenantId: '0192abba-0000-7000-8000-000000000003',
    status: 'active'
  }
};

const resultEnvelope = (key: string, result: unknown) => ({
  kind: 'result',
  protocol: { major: 1, minor: 4 },
  key,
  result
});

const scheduledMetadata = {
  scheduledTask: true,
  scheduledTaskId: '019a1234-0000-7000-8000-000000000210',
  scheduledTaskName: '每日简报',
  scheduledAt: '2026-10-23T08:00:00.000+08:00'
};

it('maps meeting creation to the native owner with project and retry identity intact', async () => {
  const input = {
    title: '会议记录',
    commandKey: 'meeting-retry-command',
    projectId: ownerView.ownerId
  };
  const { calls } = installCarrier((call, key) =>
    call.operation === 'host.describe'
      ? describeResult(key)
      : resultEnvelope(key, { sessionId: ownerView.scope.userId })
  );
  const response = await handleMobileNativeApiRequest('POST', '/api/v1/sessions', undefined, input);
  expect(response?.status).toBe(201);
  expect(await response?.json()).toEqual({ sessionId: ownerView.scope.userId });
  expect(calls.find((call) => call.operation === 'session.create')?.payload).toEqual(input);
  const invalid = await handleMobileNativeApiRequest('POST', '/api/v1/sessions', undefined, {
    title: '会议'
  });
  expect(invalid?.status).toBe(400);
});

it('keeps the draft editable without waiting for a receipt when the bridge rejected it locally', async () => {
  const { calls } = installCarrier((call, key) => {
    if (call.operation === 'host.describe') return describeResult(key);
    return resultEnvelope(key, {
      ok: true,
      status: 201,
      body: { submissionToken: 'isolated-submission-token' }
    });
  });
  const key = 'oversize-mobile:new';
  await expect(
    sendSessionInput(key, { kind: 'advance', text: '文'.repeat(90_000) })
  ).rejects.toMatchObject({ status: 413 });
  expect(pendingSessionSubmission(key)).toBeNull();
  expect(calls.map((call) => call.operation)).toEqual(['host.describe', 'session.draft.create']);
});

it('does not wait for a receipt when the native handshake failed before submission', async () => {
  let ready = true;
  const { calls } = installCarrier((call, key) => {
    if (call.operation === 'host.describe') return ready ? describeResult(key) : null;
    ready = false;
    resetMobileNativeTransportForTest();
    return resultEnvelope(key, { submissionToken: 'isolated-handshake-token' });
  });
  const key = 'handshake-mobile:new';
  await expect(sendSessionInput(key, { kind: 'advance', text: '你好' })).rejects.toMatchObject({
    body: { error: { code: 'mobile_session_prepare_failed' } }
  });
  expect(pendingSessionSubmission(key)).toBeNull();
  expect(calls.map((call) => call.operation)).toEqual([
    'host.describe',
    'session.draft.create',
    'host.describe'
  ]);
});

it('preserves an unknown outcome when a malformed reply follows dispatch', async () => {
  const { calls } = installCarrier((call, key) =>
    call.operation === 'host.describe' ? describeResult(key) : { key, kind: 'invalid' }
  );
  const response = await handleMobileNativeApiRequest('POST', '/api/v1/session-inputs', undefined, {
    submissionToken: 'isolated-submission-token',
    kind: 'advance',
    text: '你好'
  });
  expect(response?.status).toBe(503);
  expect(calls.at(-1)?.operation).toBe('session.input.submit');
});

it('keeps the first plugin catalog read open while the native host provisions its bundles', async () => {
  vi.useFakeTimers();
  installCarrier((call, key) =>
    call.operation === 'host.describe'
      ? describeResult(key)
      : new Promise((resolve) =>
          setTimeout(() => resolve(resultEnvelope(key, { packages: [] })), 20_000)
        )
  );
  const catalog = handleMobileNativeApiRequest('GET', '/api/v1/standard-plugins/packages');
  await vi.advanceTimersByTimeAsync(20_000);
  expect((await catalog)?.status).toBe(200);
});

beforeEach(() => {
  resetMobileNativeTransportForTest();
});

it.each([31, 32])(
  'gates reply feedback by bridge support and preserves the item identity (minor %i)',
  async (minor) => {
    const sessionId = ownerView.ownerId;
    const itemId = 'run:reply/one';
    const path =
      '/api/v1/sessions/' + sessionId + '/items/' + encodeURIComponent(itemId) + '/feedback';
    const input = { rating: 'down', reasons: ['速度慢或效率低'], details: '' };
    const feedback = { ...input, id: ownerView.deviceId, updatedAt: new Date().toISOString() };
    const { calls } = installCarrier((call, key) => {
      if (call.operation === 'host.describe') return describeResult(key, READY_CAPABILITIES, minor);
      if (call.operation === 'owner.current') return resultEnvelope(key, ownerView);
      return resultEnvelope(key, {
        feedback: call.operation === 'session.feedback.get' ? null : feedback
      });
    });
    const request = handleMobileNativeApiRequest;
    const me = await (await request('GET', '/api/center/v1/me'))?.json();
    expect(me.unavailableFeatures.includes('sessionReplyFeedback')).toBe(minor < 32);
    const read = await request('GET', path);
    const save = await request('POST', path, undefined, input);
    if (minor < 32) {
      expect([read?.status, save?.status]).toEqual([503, 503]);
      expect(calls.some((call) => call.operation.startsWith('session.feedback.'))).toBe(false);
      return;
    }
    expect(await read?.json()).toEqual({ feedback: null });
    expect(await save?.json()).toEqual({ feedback });
    expect((await request('POST', path, undefined, { ...input, itemId: 'forged' }))?.status).toBe(
      400
    );
    expect(calls.slice(-2)).toEqual([
      { operation: 'session.feedback.get', payload: { sessionId, itemId } },
      { operation: 'session.feedback.save', payload: { sessionId, itemId, input } }
    ]);
  }
);

it('routes goals by session and goal id and preserves the goal receipt, execution options and conflict', async () => {
  const sessionId = ownerView.ownerId;
  const goalId = ownerView.deviceId;
  const path = '/api/v1/sessions/' + sessionId + '/goals';
  const goal = { sessionId, id: goalId, status: 'active', revision: 1 };
  const commands = { commands: [{ command: '/goal' }], reservedCommands: ['/goal'] };
  const { calls } = installCarrier((call, key) => {
    if (call.operation === 'host.describe') return describeResult(key, READY_CAPABILITIES, 27);
    if (call.operation === 'session.commands') return resultEnvelope(key, commands);
    if (call.operation === 'session.goals.list') return resultEnvelope(key, { goals: [goal] });
    if (call.operation === 'session.goals.create')
      return resultEnvelope(key, { ok: true, status: 201, body: { goal } });
    if (call.operation === 'session.goals.control')
      return resultEnvelope(key, {
        ok: false,
        status: 409,
        code: 'goal_revision_conflict',
        message: '目标已更新'
      });
    return resultEnvelope(key, {
      ok: true,
      sessionId,
      goalId,
      inputId: 'input',
      inputSeq: 1,
      disposition: 'context',
      cursor: 'head'
    });
  });
  const request = handleMobileNativeApiRequest;
  expect(await (await request('GET', '/api/v1/session-commands/standard'))?.json()).toEqual(
    commands
  );
  const executionOptions = {
    taskMode: 'execute',
    approvalMode: 'always_ask',
    thinkingEffort: 'high',
    speedPreference: 'fast'
  };
  const submitted = await request('POST', '/api/v1/session-inputs', undefined, {
    submissionToken: 'server-issued-submission-token',
    text: '/goal 检查会议摘要',
    kind: 'advance',
    executionOptions
  });
  expect(await submitted?.json()).toMatchObject({ sessionId, goalId });
  expect(calls.at(-1)?.payload).toMatchObject({ executionOptions });
  const create = {
    creationToken: 'server-issued-draft-token',
    draftId: goalId,
    objective: '会议摘要'
  };
  expect((await request('POST', path, undefined, create))?.status).toBe(201);
  expect(calls.at(-1)).toEqual({
    operation: 'session.goals.create',
    payload: { sessionId, ...create }
  });
  expect(await (await request('GET', path))?.json()).toEqual({ goals: [goal] });
  const controlPath = path + '/' + goalId + '/control';
  const control = { status: 'paused', expectedRevision: 0 };
  expect((await request('POST', controlPath, undefined, control))?.status).toBe(409);
  expect(calls.at(-1)).toEqual({
    operation: 'session.goals.control',
    payload: { sessionId, goalId, ...control }
  });
  const count = calls.length;
  for (const forged of [{ sessionId: goalId }, { goalId: sessionId }, { actorId: sessionId }])
    expect((await request('POST', controlPath, undefined, { ...control, ...forged }))?.status).toBe(
      400
    );
  expect(calls).toHaveLength(count);
});

it('does not send goal commands as ordinary messages to a pre-goals mobile host', async () => {
  const { calls } = installCarrier((_call, key) => describeResult(key, READY_CAPABILITIES, 26));
  const request = handleMobileNativeApiRequest;
  expect((await request('GET', '/api/v1/session-commands/standard'))?.status).toBe(503);
  expect((await request('GET', '/api/v1/sessions/' + ownerView.ownerId + '/goals'))?.status).toBe(
    503
  );
  expect(
    (
      await request('POST', '/api/v1/session-inputs', undefined, {
        submissionToken: 'server-issued-submission-token',
        text: '/goal 检查会议摘要',
        kind: 'advance'
      })
    )?.status
  ).toBe(503);
  expect(calls.map(({ operation }) => operation)).toEqual(['host.describe']);
});

it('binds recovery and control to the requested session, without accepting identity fields from the body', async () => {
  const sessionId = ownerView.ownerId;
  const path = '/api/v1/sessions/' + sessionId;
  const checkpoint = {
    inputSeq: 1,
    expectedRevision: 2,
    expectedControlRevision: 0,
    expectedPolicyRevision: 1,
    expectedEventHead: 5
  };
  const receipt = {
    id: ownerView.deviceId,
    inputSeq: 1,
    draft: { text: '恢复草稿', attachmentVersionIds: [] }
  };
  const { calls } = installCarrier((call, key) =>
    call.operation === 'host.describe'
      ? describeResult(key, READY_CAPABILITIES, 27)
      : resultEnvelope(key, receipt)
  );
  for (const action of ['controls', 'recovery']) {
    const response = await handleMobileNativeApiRequest('POST', path + '/' + action, undefined, {
      ...checkpoint,
      sessionId: ownerView.deviceId
    });
    expect(response?.status).toBe(400);
  }
  expect(calls.map(({ operation }) => operation)).toEqual(['host.describe']);
  const recovery = await handleMobileNativeApiRequest(
    'POST',
    path + '/recovery',
    undefined,
    checkpoint
  );
  expect(await recovery?.json()).toEqual(receipt);
  expect(calls.at(-1)).toEqual({
    operation: 'session.recover',
    payload: { sessionId, ...checkpoint }
  });
});

it('answers session drafts, controls and submission recovery with the route statuses', async () => {
  const sessionId = ownerView.ownerId;
  const { calls } = installCarrier((call, key) => {
    if (call.operation === 'host.describe') return describeResult(key);
    if (call.operation === 'session.draft.create')
      return resultEnvelope(key, { ok: true, status: 201, body: { draftId: 'd1' } });
    if (call.operation === 'session.control')
      return resultEnvelope(key, { ok: true, status: 202, body: { ok: true, outcome: 'stopped' } });
    return resultEnvelope(key, {
      ok: false,
      status: 404,
      code: 'submission_not_found',
      message: 'missing'
    });
  });
  const draft = await handleMobileNativeApiRequest('POST', '/api/v1/session-drafts');
  expect(draft?.status).toBe(201);
  expect(await draft?.json()).toEqual({ draftId: 'd1' });
  const control = await handleMobileNativeApiRequest(
    'POST',
    `/api/v1/sessions/${sessionId}/controls`,
    undefined,
    { controlToken: 'control-token-1', action: 'stop' }
  );
  expect(control?.status).toBe(202);
  expect(calls.at(-1)).toEqual({
    operation: 'session.control',
    payload: { sessionId, controlToken: 'control-token-1', action: 'stop' }
  });
  const status = await handleMobileNativeApiRequest(
    'GET',
    '/api/v1/session-submissions/submission-token-0001'
  );
  expect(status?.status).toBe(404);
  expect(await status?.json()).toMatchObject({ error: { code: 'submission_not_found' } });
});

it('routes plugin lifecycle controls to the trusted owner and rejects forged owner fields before dispatch', async () => {
  const id = ownerView.ownerId;
  const { calls } = installCarrier((call, key) =>
    call.operation === 'host.describe'
      ? describeResult(key)
      : resultEnvelope(key, { id, controlVersion: 4 })
  );
  expect(
    (
      await handleMobileNativeApiRequest(
        'POST',
        `/api/v1/standard-plugins/installations/${id}/disable`,
        undefined,
        { expectedControlVersion: 3 }
      )
    )?.status
  ).toBe(200);
  expect(calls.at(-1)).toEqual({
    operation: 'plugin.installations.control',
    payload: { id, action: 'disable', expectedControlVersion: 3 }
  });
  const digest = 'sha256:' + 'a'.repeat(64);
  const enablePath = `/api/v1/standard-plugins/installations/${id}/enable`;
  const approval = { expectedControlVersion: 4, approvedDigest: digest };
  expect(
    (await handleMobileNativeApiRequest('POST', enablePath, undefined, approval))?.status
  ).toBe(200);
  expect(calls.at(-1)).toEqual({
    operation: 'plugin.installations.control',
    payload: { id, action: 'enable', ...approval }
  });
  const upgrade = {
    expectedControlVersion: 5,
    targetPackageId: '019a0245-3b42-7000-8000-000000000002'
  };
  expect(
    (
      await handleMobileNativeApiRequest(
        'POST',
        enablePath.replace(/enable$/, 'upgrade'),
        undefined,
        upgrade
      )
    )?.status
  ).toBe(200);
  expect(calls.at(-1)).toEqual({
    operation: 'plugin.installations.control',
    payload: { id, action: 'upgrade', ...upgrade }
  });
  const before = calls.length;
  for (const change of ['disable', 'revoke', 'enable', 'upgrade']) {
    const bad = change === 'enable' ? { ...approval, approvedDigest: 'invalid' } : approval;
    expect(
      (
        await handleMobileNativeApiRequest(
          'POST',
          enablePath.replace(/enable$/, change),
          undefined,
          bad
        )
      )?.status
    ).not.toBe(200);
  }
  expect(calls).toHaveLength(before);
  const path = '/api/v1/standard-plugins/builtins/meeting/install';
  expect((await handleMobileNativeApiRequest('POST', path, undefined, { digest }))?.status).toBe(
    200
  );
  expect(calls.at(-1)).toEqual({
    operation: 'plugin.installations.control',
    payload: { action: 'install', builtin: 'meeting', digest }
  });
  const count = calls.length;
  expect(
    (await handleMobileNativeApiRequest('POST', path, undefined, { digest, ownerId: 'forged' }))
      ?.status
  ).not.toBe(200);
  expect(
    (
      await handleMobileNativeApiRequest(
        'POST',
        `/api/v1/standard-plugins/installations/${id}/enable`,
        undefined,
        { expectedControlVersion: 4, ownerId: 'forged' }
      )
    )?.status
  ).not.toBe(200);
  expect(calls).toHaveLength(count);
  const capabilities = await handleMobileNativeApiRequest(
    'GET',
    '/api/v1/standard-plugins/capabilities'
  );
  expect(await capabilities?.json()).toEqual({ import: false, catalog: true });
  const runtime = await handleMobileNativeApiRequest(
    'GET',
    '/api/v1/standard-plugins/runtime-capabilities'
  );
  expect(runtime?.status).toBe(200);
  expect(calls.at(-1)).toEqual({
    operation: 'plugin.packages.list',
    payload: { inventory: 'runtime-capabilities' }
  });
  expect(
    (await handleMobileNativeApiRequest('POST', '/api/v1/standard-plugins/imports', undefined, {}))
      ?.status
  ).toBe(501);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetMobileNativeTransportForTest();
});

describe('shared approval commands over the native transport', () => {
  const runId = '019a0000-0000-7000-8000-000000000001';
  const requestDigest = 'a'.repeat(64);

  it.each(['approved', 'rejected'] as const)(
    'delivers %s with the same JSON payload as HTTP, including an unset offer',
    async (decision) => {
      const { calls } = installCarrier((call, key) =>
        call.operation === 'host.describe'
          ? describeResult(key)
          : resultEnvelope(key, { outcome: 'decided' })
      );
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      await expect(
        decideRunApproval(runId, 'provider-call', {
          requestDigest,
          decision,
          offerDigest: undefined
        })
      ).resolves.toEqual({ outcome: 'decided' });
      expect(calls.filter((call) => call.operation === 'run.approval.decide')).toEqual([
        {
          operation: 'run.approval.decide',
          payload: { runId, callId: 'provider-call', requestDigest, decision }
        }
      ]);
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it.each([
    { decision: 'approved' },
    { requestDigest, decision: 'approved', offerDigest: 'not-a-single-call-field' }
  ])('still refuses an invalid single-call decision: %j', async (body) => {
    const { calls } = installCarrier((_call, key) => describeResult(key));
    await expect(
      apiCommand(`/api/v1/genui/runs/${runId}/permissions/provider-call`, body)
    ).rejects.toMatchObject({ status: 400 });
    expect(calls.some((call) => call.operation === 'run.approval.decide')).toBe(false);
  });
});

async function errorBody(response: Response | null): Promise<{ error: { code: string } }> {
  expect(response).not.toBeNull();
  return (await response?.json()) as { error: { code: string } };
}

describe('mobile native transport activation', () => {
  it('returns null for every /api path when no carrier exists (web default)', async () => {
    expect(await handleMobileNativeApiRequest('GET', '/api/center/v1/me')).toBeNull();
    expect(await handleMobileNativeApiRequest('POST', '/api/v1/auth/local-default')).toBeNull();
    expect(hasMobileNativeCarrier()).toBe(false);
  });

  it('answers typed 503 unavailability while the host is not verified yet', async () => {
    installCarrier((call, key) =>
      describeResult(key, { verified_mobile_runtime: false, local_sqlite: true })
    );
    const response = await handleMobileNativeApiRequest('GET', '/api/public/v1/auth-mode');
    expect(response?.status).toBe(503);
    expect((await errorBody(response)).error).toMatchObject({
      code: 'mobile_native_runtime_not_ready',
      message: '手机运行服务暂不可用，请稍后重试。'
    });
  });

  it('waits for foreground readiness before dispatching the original pairing action once', async () => {
    let probes = 0;
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(
            key,
            ++probes > 1 ? READY_CAPABILITIES : { verified_mobile_runtime: false }
          )
        : resultEnvelope(key, { available: true })
    );
    const reply = await handleMobileNativeApiRequest(
      'POST',
      '/api/v1/connectors/devices/lan/prepare',
      undefined,
      {}
    );
    expect(reply?.status).toBe(200);
    expect(calls.filter((call) => call.operation === 'peer.command')).toHaveLength(1);
  });

  it('rechecks readiness after a share without repeating the native receive or refusing a local attachment', async () => {
    const id = '0192abba-0000-7000-8000-000000000033';
    let probes = 0;
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(
            key,
            ++probes > 1 ? READY_CAPABILITIES : { verified_mobile_runtime: false }
          )
        : resultEnvelope(key, {
            artifactId: id,
            digest: 'digest',
            status: 'ready',
            mediaType: 'text/plain'
          })
    );
    const reply = await handleMobileNativeApiRequest(
      'GET',
      '/api/self/v1/agent-attachments/detail?attachmentId=' + id
    );
    expect(reply?.status).toBe(200);
    expect(await reply?.json()).toMatchObject({ id, status: 'ready' });
    expect(calls.filter((call) => call.operation !== 'host.describe')).toEqual([
      { operation: 'attachment.metadata', payload: { id } }
    ]);
  });

  it('waits for foreground readiness before reading the draft default once', async () => {
    let probes = 0;
    const view = { defaultModelId: 'auto', effectiveModelId: null, available: false };
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(
            key,
            ++probes > 1 ? READY_CAPABILITIES : { verified_mobile_runtime: false }
          )
        : resultEnvelope(key, view)
    );
    const reply = await handleMobileNativeApiRequest('GET', '/api/self/v1/models/default');
    expect(await reply?.json()).toEqual(view);
    expect(calls.filter((call) => call.operation !== 'host.describe')).toEqual([
      { operation: 'model.default.get', payload: null }
    ]);
  });

  it.each(['hidden', 'logout'])('stops waiting for the draft default on %s', async (reason) => {
    vi.useFakeTimers();
    const { calls } = installCarrier((_, key) =>
      describeResult(key, { verified_mobile_runtime: false })
    );
    const pending = handleMobileNativeApiRequest('GET', '/api/self/v1/models/default');
    await vi.advanceTimersByTimeAsync(100);
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    try {
      if (reason === 'hidden') visibility.mockReturnValue('hidden');
      else markSessionAbsent();
      await vi.advanceTimersByTimeAsync(6000);
      expect((await errorBody(await pending)).error.code).toBe('mobile_native_runtime_not_ready');
      expect(calls.map((call) => call.operation)).toEqual(['host.describe']);
    } finally {
      visibility.mockRestore();
    }
  });

  it('never repeats a refused model read or save when a picker closes', async () => {
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key, READY_CAPABILITIES)
        : resultEnvelope(key, { ok: false, status: 503, code: 'model_unavailable' })
    );
    const path = '/api/self/v1/models/default';
    const read = await handleMobileNativeApiRequest('GET', path);
    const save = await handleMobileNativeApiRequest('POST', path, undefined, {
      defaultModelId: 'auto'
    });
    expect(read?.status).toBe(503);
    expect(save?.status).toBe(503);
    expect(
      calls.filter((call) => call.operation !== 'host.describe').map((c) => c.operation)
    ).toEqual(['model.default.get', 'model.default.save']);
  });

  it('does not repeat an attachment read after the owner has refused it', async () => {
    const id = '0192abba-0000-7000-8000-000000000033';
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key, READY_CAPABILITIES)
        : resultEnvelope(key, { ok: false, status: 503, code: 'attachment_unavailable' })
    );
    const reply = await handleMobileNativeApiRequest(
      'GET',
      '/api/self/v1/agent-attachments/detail?attachmentId=' + id
    );
    expect(reply?.status).toBe(503);
    expect(calls.filter((call) => call.operation === 'attachment.metadata')).toHaveLength(1);
  });

  it('passes non-/api paths through untouched', async () => {
    installCarrier((call, key) => describeResult(key));
    expect(await handleMobileNativeApiRequest('GET', '/assets/app.js')).toBeNull();
  });

  it('leaves file reads unavailable on a v1.22 carrier with account resource support', async () => {
    const { calls } = installCarrier((_call, key) => describeResult(key, READY_CAPABILITIES, 22));
    const response = await handleMobileNativeApiRequest('GET', '/api/v1/files');
    expect((await errorBody(response)).error.code).toBe('mobile_native_unavailable');
    expect(calls.map((call) => call.operation)).toEqual(['host.describe']);
  });

  it('routes Starmap edits to the device and preserves conflict and removal responses', async () => {
    const member = 'agent:keeco-agent';
    const callBody = { name: 'Review', memberIds: [member] };
    const path = '/api/v1/starmap/agent-groups';
    const id = '0192abba-0000-7000-8000-000000000099';
    const { calls } = installCarrier((call, key) => {
      if (call.operation === 'host.describe') return describeResult(key, READY_CAPABILITIES, 24);
      if (call.payload?.action === 'remove')
        return resultEnvelope(key, { ok: true, status: 204, body: null });
      if (call.payload?.action === 'update')
        return resultEnvelope(key, { ok: false, status: 409, code: 'starmap_group_changed' });
      return resultEnvelope(key, { groups: [] });
    });
    expect((await handleMobileNativeApiRequest('GET', path))?.status).toBe(200);
    expect((await handleMobileNativeApiRequest('POST', path, undefined, callBody))?.status).toBe(
      200
    );
    const patch = { ...callBody, previousMemberIds: [], version: 1 };
    const conflict = await handleMobileNativeApiRequest('PATCH', path + '/' + id, undefined, patch);
    expect(conflict?.status).toBe(409);
    expect((await errorBody(conflict)).error.code).toBe('starmap_group_changed');
    expect(
      (
        await handleMobileNativeApiRequest('POST', path + '/' + id + '/remove', undefined, {
          version: 2
        })
      )?.status
    ).toBe(204);
    expect(
      calls.filter((call) => call.operation === 'starmap.groups').map((call) => call.payload)
    ).toEqual([
      { action: 'list' },
      { action: 'create', input: callBody },
      { action: 'update', id, input: patch },
      { action: 'remove', id, input: { version: 2 } }
    ]);
  });

  it('uses the native file catalog for directory and entry reads', async () => {
    const { calls } = installCarrier((call, key) => {
      if (call.operation === 'host.describe') return describeResult(key, READY_CAPABILITIES, 23);
      return resultEnvelope(
        key,
        call.operation === 'files.list' ? { data: [] } : { id: ownerView.ownerId }
      );
    });
    const listed = await handleMobileNativeApiRequest(
      'GET',
      '/api/v1/files?type=attachment&offset=10&query=notes'
    );
    expect(await listed?.json()).toEqual({ data: [] });
    const entry = await handleMobileNativeApiRequest(
      'GET',
      `/api/v1/files/entry?kind=attachment&id=${ownerView.ownerId}`
    );
    expect(await entry?.json()).toEqual({ id: ownerView.ownerId });
    expect(calls.filter((call) => call.operation.startsWith('files.'))).toEqual([
      { operation: 'files.list', payload: { query: 'notes', offset: 10, type: 'attachment' } },
      { operation: 'files.get', payload: { id: ownerView.ownerId, kind: 'attachment' } }
    ]);
    const invalid = await handleMobileNativeApiRequest('GET', '/api/v1/files?offset=-1');
    expect(invalid?.status).toBe(400);
    expect((await errorBody(invalid)).error.code).toBe('file_operation_failed');
    const unavailable = await handleMobileNativeApiRequest('GET', '/api/v1/files/version');
    expect(unavailable?.ok).toBe(false);
    expect(calls.some(({ operation }) => operation === 'files.version')).toBe(false);
  });

  it('reads the current file version without forwarding client identity or paths', async () => {
    const version = 'c'.repeat(64);
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key, READY_CAPABILITIES, 30)
        : resultEnvelope(key, { version })
    );
    const response = await handleMobileNativeApiRequest(
      'GET',
      '/api/v1/files/version?userId=other'
    );
    expect(await response?.json()).toEqual({ version });
    expect(calls.filter(({ operation }) => operation === 'files.version')).toEqual([
      { operation: 'files.version', payload: {} }
    ]);
  });

  it('admits outbound relay pairing and management only with bounded, device-specific inputs', async () => {
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key, READY_CAPABILITIES, 28)
        : resultEnvelope(key, { ready: true })
    );
    const connectionId = '019a1234-0000-7000-8000-000000000201';
    const pairingId = '019a1234-0000-7000-8000-000000000202';
    const code = 'x'.repeat(150);
    const configure = { connectionId, pairingId, ttlSeconds: 3600, mode: 'relay-only' };
    const join = { connectionId, code, ttlSeconds: 3600 };
    const send = (action: string, input: unknown) =>
      handleMobileNativeApiRequest(
        'POST',
        '/api/v1/connectors/devices/lan/' + action,
        undefined,
        input
      );
    const allowed = [
      { action: 'remote-services', input: {} },
      { action: 'preview', input: { code, connectionId } },
      { action: 'remote-join', input: { ...join, autoRenew: true } },
      { action: 'remote-configure', input: { ...configure, autoRenew: true } },
      { action: 'remote-configure', input: { ...configure, connectionId: null } },
      { action: 'check-connection', input: { pairingId } }
    ];
    for (const { action, input } of allowed) expect((await send(action, input))?.status).toBe(200);
    for (const { action, input } of [
      { action: 'remote-services', input: { accountId: connectionId } },
      { action: 'preview', input: { code, connectionId: 'other' } },
      { action: 'join', input: { code, connectionId } },
      { action: 'remote-invite', input: { connectionId, ttlSeconds: 3600 } },
      { action: 'remote-join', input: { ...join, mode: 'direct-preferred' } },
      { action: 'remote-join', input: { ...join, ttlSeconds: 86401 } },
      { action: 'remote-join', input: { ...join, endpoint: 'https://other.example' } },
      { action: 'remote-configure', input: { ...configure, mode: 'direct-preferred' } },
      { action: 'remote-configure', input: { ...configure, connectionId: null, autoRenew: true } }
    ])
      expect((await send(action, input))?.status).toBe(503);
    expect(
      calls.filter((call) => call.operation === 'peer.command').map((call) => call.payload)
    ).toEqual(allowed);
  });

  it('keeps LAN pairing usable without forwarding relay commands to an older native bridge', async () => {
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key, READY_CAPABILITIES, 27)
        : resultEnvelope(key, { clientOnly: true, remoteAvailable: true })
    );
    const send = (action: string, input: unknown = {}) =>
      handleMobileNativeApiRequest(
        'POST',
        '/api/v1/connectors/devices/lan/' + action,
        undefined,
        input
      );
    const code = 'x'.repeat(150);
    const connectionId = '019a1234-0000-7000-8000-000000000201';
    expect(await (await send('status'))?.json()).toMatchObject({
      clientOnly: true,
      remoteAvailable: false
    });
    expect((await send('preview', { code }))?.status).toBe(200);
    for (const action of ['remote-services', 'remote-join', 'remote-configure', 'preview']) {
      const response = await send(action, action === 'preview' ? { code, connectionId } : {});
      expect((await errorBody(response)).error.code).toBe('mobile_native_unavailable');
    }
    expect(calls.filter((call) => call.operation === 'peer.command')).toHaveLength(2);
  });

  it('preserves device enumeration and targeted directory reads through the native bridge', async () => {
    const deviceId = '019a1234-0000-7000-8000-000000000201';
    const group = {
      deviceId,
      pairingId: '019a1234-0000-7000-8000-000000000202',
      label: 'Computer',
      state: 'available',
      sessions: []
    };
    const session = {
      id: '019a1234-0000-7000-8000-000000000203',
      title: '简报记录',
      lifecycle: 'open',
      updatedAt: '2026-10-23T00:01:00.000Z',
      grantId: '019a1234-0000-7000-8000-000000000204',
      actions: ['read'],
      ...scheduledMetadata
    };
    const { calls } = installCarrier((call, key) => {
      if (call.operation === 'host.describe') return describeResult(key, READY_CAPABILITIES);
      const input = call.payload?.input as { deviceId?: string };
      return resultEnvelope(key, {
        groups: [
          input.deviceId === deviceId
            ? { ...group, sessionsState: 'ready', sessions: [session] }
            : group
        ]
      });
    });
    for (const input of [{ devicesOnly: true }, { deviceId }] as const) {
      const response = await handleMobileNativeApiRequest(
        'POST',
        '/api/v1/connectors/devices/lan/sessions-list',
        undefined,
        input
      );
      expect(response?.status).toBe(200);
      expect((await response!.json()).groups[0].sessions).toEqual(
        'deviceId' in input ? [session] : []
      );
      expect(calls.filter((call) => call.operation === 'peer.command').at(-1)?.payload).toEqual({
        action: 'sessions-list',
        input
      });
    }
    const count = calls.length;
    for (const input of [
      { deviceId: 'wrong', accountId: deviceId },
      { deviceId, kee: true }
    ]) {
      const invalid = await handleMobileNativeApiRequest(
        'POST',
        '/api/v1/connectors/devices/lan/sessions-list',
        undefined,
        input
      );
      expect(invalid?.status).toBe(503);
    }
    expect(calls.length).toBe(count);
  });

  it('forwards a device-bound create command and rejects extra authority supplied by the caller', async () => {
    const deviceId = '019a1234-0000-7000-8000-000000000201';
    const pairingId = '019a1234-0000-7000-8000-000000000202';
    const sessionId = '019a1234-0000-7000-8000-000000000203';
    const input = { deviceId, pairingId, commandKey: 'new-conversation-1' };
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key, READY_CAPABILITIES)
        : resultEnvelope(key, { sessionId })
    );
    const path = '/api/v1/connectors/devices/lan/sessions-create';
    const created = await handleMobileNativeApiRequest('POST', path, undefined, input);
    expect(created?.status).toBe(200);
    expect(await created?.json()).toEqual({ sessionId });
    const invalid = await handleMobileNativeApiRequest('POST', path, undefined, {
      ...input,
      ownerId: deviceId
    });
    expect(invalid?.ok).toBe(false);
    expect(
      calls.filter((call) => call.operation === 'peer.command').map((call) => call.payload)
    ).toEqual([{ action: 'sessions-create', input }]);
  });

  it('re-reads the carrier every call: absence is never cached, reappearance is honored', async () => {
    installCarrier((call, key) =>
      call.operation === 'owner.current' ? resultEnvelope(key, ownerView) : describeResult(key)
    );
    // 1. carrier present: mapped answer
    const withCarrier = await handleMobileNativeApiRequest('GET', '/api/center/v1/me');
    expect(withCarrier?.status).toBe(200);
    // 2. carrier disappears: the ORIGINAL fetch path resumes immediately
    //    (null — never a cached verdict, never a typed 503 against a browser)
    vi.unstubAllGlobals();
    expect(hasMobileNativeCarrier()).toBe(false);
    expect(await handleMobileNativeApiRequest('GET', '/api/center/v1/me')).toBeNull();
    // 3. carrier reappears (next launch generation): picked up on the very
    //    next call with a fresh handshake, no restart needed
    installCarrier((call, key) =>
      call.operation === 'owner.current' ? resultEnvelope(key, ownerView) : describeResult(key)
    );
    const again = await handleMobileNativeApiRequest('GET', '/api/center/v1/me');
    expect(again?.status).toBe(200);
  });

  it('a not-ready host converges to ready without a page restart', async () => {
    let ready = false;
    installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key, ready ? READY_CAPABILITIES : { local_sqlite: true })
        : resultEnvelope(key, ownerView)
    );
    const first = await handleMobileNativeApiRequest('GET', '/api/center/v1/me');
    expect(first?.status).toBe(503);
    expect((await errorBody(first)).error.code).toBe('mobile_native_runtime_not_ready');
    // The not-ready verdict expires (REPROBE_INTERVAL_MS); fake timers move
    // both the clock and the transport's re-probe window forward.
    ready = true;
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(600);
    const second = await handleMobileNativeApiRequest('GET', '/api/center/v1/me');
    expect(second?.status).toBe(200);
  });

  it('a READY verdict never leaks to a different carrier object', async () => {
    // Carrier A earns READY and serves a mapped call…
    installCarrier((call, key) =>
      call.operation === 'owner.current' ? resultEnvelope(key, ownerView) : describeResult(key)
    );
    const onA = await handleMobileNativeApiRequest('GET', '/api/center/v1/me');
    expect(onA?.status).toBe(200);
    // …then B replaces it IMMEDIATELY (inside the 500 ms window) without the
    // verified capability. B must handshake itself: no inherited READY.
    installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key, { verified_mobile_runtime: false, local_sqlite: true })
        : resultEnvelope(key, ownerView)
    );
    const onB = await handleMobileNativeApiRequest('GET', '/api/public/v1/auth-mode');
    expect(onB?.status).toBe(503);
    expect((await errorBody(onB)).error.code).toBe('mobile_native_runtime_not_ready');
    // And a BROKEN replacement carrier is a transport failure, never a
    // silent 200 inherited from A.
    installCarrier((_call, key) => ({
      kind: 'result',
      protocol: { major: 2, minor: 0 },
      key,
      result: ownerView
    }));
    const onBroken = await handleMobileNativeApiRequest('GET', '/api/public/v1/auth-mode');
    expect(onBroken?.status).toBe(503);
    expect((await errorBody(onBroken)).error.code).toBe('mobile_native_transport_failed');
  });
});

describe('mapped trusted-owner paths', () => {
  it('auth-mode reports local-host', async () => {
    installCarrier((call, key) => describeResult(key));
    const response = await handleMobileNativeApiRequest('GET', '/api/public/v1/auth-mode');
    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toEqual({ mode: 'local-host' });
  });

  it('local-host drives owner bootstrap without creating account fields', async () => {
    const { calls } = installCarrier((call, key) =>
      call.operation === 'owner.bootstrap' ? resultEnvelope(key, ownerView) : describeResult(key)
    );
    const response = await handleMobileNativeApiRequest('POST', '/api/v1/auth/local-host');
    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toEqual({
      kind: ownerView.kind,
      ownerId: ownerView.ownerId,
      deviceId: ownerView.deviceId,
      deviceName: ownerView.deviceName,
      accountLinks: []
    });
    expect(calls.some((call) => call.operation === 'owner.bootstrap')).toBe(true);
  });

  it('me derives the owner-user view verbatim (no role synthesis)', async () => {
    installCarrier((call, key) =>
      call.operation === 'owner.current' ? resultEnvelope(key, ownerView) : describeResult(key)
    );
    const response = await handleMobileNativeApiRequest('GET', '/api/center/v1/me');
    expect(response?.status).toBe(200);
    const me = (await response?.json()) as Record<string, unknown>;
    expect(me['ownerId']).toBe(ownerView.ownerId);
    expect(me['unavailableFeatures']).toContain('interactionResources');
    expect(me['unavailableFeatures']).toContain('userTerminals');
    expect(me).not.toHaveProperty('accountId');
    expect(me).not.toHaveProperty('email');
    expect(me['scope']).toEqual({
      userId: ownerView.scope.userId,
      tenantId: ownerView.scope.tenantId
    });
    expect(me).not.toHaveProperty('roles');
    expect(me['productSurface']).toBe('application');
  });

  it('only presents the packaged enterprise name together with its site', async () => {
    installCarrier((call, key) =>
      call.operation === 'owner.current' ? resultEnvelope(key, ownerView) : describeResult(key)
    );
    const me = async () => (await handleMobileNativeApiRequest('GET', '/api/v1/me'))?.json();
    const origin = 'https://enterprise.example.test';
    try {
      vi.stubEnv('KEECO_DEFAULT_ENTERPRISE_NAME', '示例企业');
      vi.stubEnv('KEECO_DEFAULT_ENTERPRISE_ORIGIN', undefined);
      expect(await me()).not.toHaveProperty('defaultEnterpriseName');
      vi.stubEnv('KEECO_DEFAULT_ENTERPRISE_ORIGIN', origin);
      expect(await me()).toMatchObject({
        defaultEnterpriseOrigin: origin,
        defaultEnterpriseName: '示例企业'
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('preserves remote account links across bootstrap and me without changing the local owner', async () => {
    const link = {
      linkId: '0192abba-0000-7000-8000-000000000005',
      accountId: '0192abba-0000-7000-8000-000000000006',
      displayName: '',
      authority: 'https://cloud.example.test',
      state: 'active'
    };
    installCarrier((call, key) =>
      call.operation.startsWith('owner.')
        ? resultEnvelope(key, { ...ownerView, accountLinks: [link] })
        : describeResult(key)
    );
    for (const [method, path] of [
      ['POST', '/api/v1/auth/local-host'],
      ['GET', '/api/v1/me']
    ] as const) {
      const response = await handleMobileNativeApiRequest(method, path);
      expect(response?.status).toBe(200);
      expect(await response?.json()).toMatchObject({
        ownerId: ownerView.ownerId,
        accountLinks: [link]
      });
    }
  });

  it('refuses malformed remote link projections instead of hiding the failure', async () => {
    installCarrier((call, key) =>
      call.operation === 'owner.current'
        ? resultEnvelope(key, { ...ownerView, accountLinks: [{ accountId: 'remote' }] })
        : describeResult(key)
    );
    expect((await handleMobileNativeApiRequest('GET', '/api/v1/me'))?.status).toBe(503);
  });

  it('a null current owner is an honest 401', async () => {
    installCarrier((call, key) =>
      call.operation === 'owner.current' ? resultEnvelope(key, null) : describeResult(key)
    );
    const response = await handleMobileNativeApiRequest('GET', '/api/center/v1/me');
    expect(response?.status).toBe(401);
  });

  it.each(['active', 'missing', 'disconnected'] as const)(
    'checks peer denials against the native owner only (%s)',
    async (state) => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      const { calls } = installCarrier((call, key) => {
        if (call.operation === 'host.describe') return describeResult(key);
        if (call.operation === 'owner.current')
          return resultEnvelope(key, state === 'missing' ? null : ownerView);
        if (state === 'disconnected') vi.stubGlobal('__keecoNativeBridge', undefined);
        return resultEnvelope(key, { ok: false, status: 401, code: 'peer_local_auth_required' });
      });
      markSessionPresent();
      const challenge = vi.fn();
      const stop = onAuthChallenge(challenge);
      try {
        await expect(
          apiCommand('/api/v1/connectors/devices/lan/nearby-verify', {
            candidates: [{ address: '192.0.2.20', port: 4311 }]
          })
        ).rejects.toMatchObject({
          status: 401,
          body: { error: { code: 'peer_local_auth_required' } }
        });
        expect(fetch).not.toHaveBeenCalled();
        expect(calls.map(({ operation }) => operation)).toEqual([
          'host.describe',
          'peer.command',
          ...(state === 'disconnected' ? [] : ['owner.current'])
        ]);
        expect(getSessionFlag()).toBe(state !== 'missing');
        if (state === 'missing') expect(challenge).toHaveBeenCalledExactlyOnceWith('expired');
        else expect(challenge).not.toHaveBeenCalled();
      } finally {
        stop();
        markSessionAbsent();
        clearSessionHint();
      }
    }
  );

  it('a view without the owner projection answers typed unavailability, not a guessed user', async () => {
    installCarrier((call, key) =>
      call.operation === 'owner.current'
        ? resultEnvelope(key, { ...ownerView, scope: null })
        : describeResult(key)
    );
    const response = await handleMobileNativeApiRequest('GET', '/api/center/v1/me');
    expect(response?.status).toBe(503);
    expect((await errorBody(response)).error.code).toBe('mobile_native_transport_failed');
  });
});

describe('unbacked paths and carrier misbehavior', () => {
  it('every unbacked /api path answers the typed mobile_native_unavailable 503', async () => {
    installCarrier((call, key) => describeResult(key));
    for (const [method, path] of [
      ['GET', '/api/self/v1/sessions'],
      ['POST', '/api/self/v1/sessions'],
      ['GET', '/api/self/v1/collaboration-run']
    ] as const) {
      const response = await handleMobileNativeApiRequest(method, path);
      expect(response?.status).toBe(503);
      expect((await errorBody(response)).error.code).toBe('mobile_native_unavailable');
    }
  });

  it('a carrier answering a foreign correlation key is a typed transport failure', async () => {
    installCarrier(() => ({
      kind: 'result',
      protocol: { major: 1, minor: 1 },
      key: 'nb-00000000deadbeef',
      result: ownerView
    }));
    const response = await handleMobileNativeApiRequest('GET', '/api/center/v1/me');
    expect(response?.status).toBe(503);
    expect((await errorBody(response)).error.code).toBe('mobile_native_transport_failed');
  });

  it('a carrier speaking a foreign protocol major is a typed transport failure, not not-ready', async () => {
    const { calls } = installCarrier((_call, key) => ({
      kind: 'result',
      protocol: { major: 2, minor: 0 },
      key,
      result: ownerView
    }));
    for (const path of ['/api/center/v1/me', '/api/public/v1/auth-mode']) {
      const response = await handleMobileNativeApiRequest('GET', path);
      expect(response?.status).toBe(503);
      expect((await errorBody(response)).error.code).toBe('mobile_native_transport_failed');
    }
    expect(calls).toHaveLength(1);
  });

  it('a carrier that never answers fails typed at the deadline, never hangs', async () => {
    vi.useFakeTimers();
    const carrier = {
      request: () => new Promise<unknown>(() => undefined) // never settles
    };
    vi.stubGlobal('__keecoNativeBridge', carrier);
    const pending = handleMobileNativeApiRequest('GET', '/api/center/v1/me');
    const response = await vi.advanceTimersByTimeAsync(20_000).then(() => pending);
    expect(response?.status).toBe(503);
    expect((await errorBody(response)).error.code).toBe('mobile_native_transport_failed');
  });

  it('a carrier refusing an operation surfaces its typed code, not a raw exception', async () => {
    installCarrier((_call, key) => ({
      kind: 'failure',
      protocol: { major: 1, minor: 1 },
      key,
      failure: { code: 'mobile_bridge_operation_unavailable' }
    }));
    const response = await handleMobileNativeApiRequest('GET', '/api/center/v1/me');
    expect(response?.status).toBe(503);
    expect((await errorBody(response)).error.code).toBe('mobile_native_runtime_not_ready');
  });

  it('an already-aborted caller rejects before touching the carrier', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      handleMobileNativeApiRequest('GET', '/api/center/v1/me', controller.signal)
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('aborting a pending handshake propagates as a caller abort, not a 503 verdict', async () => {
    vi.useFakeTimers();
    // The carrier answers NOTHING — neither the handshake nor the deadline
    // path decides the outcome; the caller's abort does.
    vi.stubGlobal('__keecoNativeBridge', {
      request: () => new Promise<unknown>(() => undefined)
    });
    const controller = new AbortController();
    const pending = handleMobileNativeApiRequest('GET', '/api/center/v1/me', controller.signal);
    // Attach the rejection assertion BEFORE the abort can fire, so the
    // rejection is always observed by this handler and never surfaces as an
    // unhandled rejection between the timer advance and the await below.
    const observed = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    setTimeout(() => controller.abort(), 100);
    await vi.advanceTimersByTimeAsync(150);
    await observed;
  });

  it('shares a pending handshake without tying it to the first caller’s signal', async () => {
    let completeHandshake!: () => void;
    const handshake = new Promise<void>((resolve) => {
      completeHandshake = resolve;
    });
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? handshake.then(() => describeResult(key))
        : resultEnvelope(key, ownerView)
    );
    const controller = new AbortController();
    const cancelled = handleMobileNativeApiRequest('GET', '/api/center/v1/me', controller.signal);
    const surviving = handleMobileNativeApiRequest('GET', '/api/center/v1/me');
    const observed = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await observed;
    completeHandshake();
    expect((await surviving)?.status).toBe(200);
    expect(calls.map((call) => call.operation)).toEqual(['host.describe', 'owner.current']);
  });
});

describe('mobile project and title search mappings', () => {
  it('preserves incremental meeting cursors and explicit history reads', async () => {
    const id = '0192abba-0000-7000-8000-000000000010';
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key)
        : resultEnvelope(key, { meeting: null })
    );
    expect(
      (
        await handleMobileNativeApiRequest(
          'GET',
          `/api/v1/sessions/${id}/meeting?history=1&afterSource=12&meetingId=${id}`
        )
      )?.status
    ).toBe(200);
    expect(
      (
        await handleMobileNativeApiRequest(
          'POST',
          `/api/v1/sessions/${id}/meeting?afterSource=12&meetingId=${id}`,
          undefined,
          { action: 'heartbeat', captureId: id }
        )
      )?.status
    ).toBe(200);
    await apiCommand(
      `/api/v1/sessions/${id}/meeting`,
      { action: 'heartbeat', captureId: id },
      { query: { afterSource: 13, meetingId: id } }
    );
    expect(calls.filter((call) => call.operation.startsWith('meeting.'))).toEqual([
      {
        operation: 'meeting.get',
        payload: { sessionId: id, history: true, afterSource: 12, meetingId: id }
      },
      {
        operation: 'meeting.command',
        payload: {
          sessionId: id,
          command: { action: 'heartbeat', captureId: id },
          afterSource: 12,
          meetingId: id
        }
      },
      {
        operation: 'meeting.command',
        payload: {
          sessionId: id,
          command: { action: 'heartbeat', captureId: id },
          afterSource: 13,
          meetingId: id
        }
      }
    ]);
  });
  it('preserves meeting filters and pagination through the native bridge', async () => {
    const id = '0192abba-0000-7000-8000-000000000010';
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe' ? describeResult(key) : resultEnvelope(key, { items: [] })
    );
    const response = await handleMobileNativeApiRequest(
      'GET',
      `/api/v1/meetings?projectId=${id}&after=${id}&from=2024-01-01T00:00:00.000Z&until=2024-02-01T00:00:00.000Z`
    );
    expect(response?.status).toBe(200);
    expect(calls.filter((call) => call.operation === 'meeting.list')).toEqual([
      {
        operation: 'meeting.list',
        payload: {
          projectId: id,
          after: id,
          from: '2024-01-01T00:00:00.000Z',
          until: '2024-02-01T00:00:00.000Z'
        }
      }
    ]);
  });
  it('binds project edits, assignments and references to the route and the native owner', async () => {
    const projectId = '0192abba-0000-7000-8000-000000000010';
    const sessionId = '0192abba-0000-7000-8000-000000000011';
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key, READY_CAPABILITIES, 26)
        : resultEnvelope(key, { updated: true })
    );
    const edit = { name: '项目', description: '计划', lifecycle: 'active', expectedRevision: 4 };
    const assign = { projectId, expectedRevision: 0 };
    const updatePath = `/api/v1/projects/${projectId}/update`;
    const assignmentPath = `/api/v1/sessions/${sessionId}/project`;
    expect((await handleMobileNativeApiRequest('POST', updatePath, undefined, edit))?.status).toBe(
      200
    );
    expect(
      (await handleMobileNativeApiRequest('POST', assignmentPath, undefined, assign))?.status
    ).toBe(200);
    expect(
      (await handleMobileNativeApiRequest('GET', `/api/v1/projects/${projectId}/materials`))?.status
    ).toBe(200);
    expect(
      (
        await handleMobileNativeApiRequest('POST', updatePath, undefined, {
          ...edit,
          projectId: sessionId
        })
      )?.status
    ).toBe(400);
    expect(
      (
        await handleMobileNativeApiRequest('POST', assignmentPath, undefined, {
          ...assign,
          userId: 'other'
        })
      )?.status
    ).toBe(400);
    expect(calls.filter((call) => call.operation !== 'host.describe')).toEqual([
      { operation: 'project.update', payload: { projectId, ...edit } },
      { operation: 'project.assign', payload: { sessionId, ...assign } },
      { operation: 'project.materials', payload: { projectId } }
    ]);
  });

  it('does not send unsupported project changes to an older host', async () => {
    const { calls } = installCarrier((_call, key) => describeResult(key, READY_CAPABILITIES, 25));
    const answer = await handleMobileNativeApiRequest(
      'POST',
      '/api/v1/sessions/s/project',
      undefined,
      { projectId: null, expectedRevision: 1 }
    );
    expect(answer?.status).toBe(503);
    expect(calls.map((call) => call.operation)).toEqual(['host.describe']);
  });

  it('routes project reads, creation and search to the native owner', async () => {
    const id = '0192abba-0000-7000-8000-000000000010';
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key)
        : resultEnvelope(key, { projects: [], items: [], sessions: [] })
    );
    for (const path of [
      '/api/v1/projects',
      `/api/v1/projects/${id}`,
      `/api/v1/projects/${id}/sessions`
    ]) {
      expect((await handleMobileNativeApiRequest('GET', path))?.status).toBe(200);
    }
    expect(
      (
        await handleMobileNativeApiRequest('POST', '/api/v1/projects/session-pages', undefined, {
          queries: [{ projectIds: [id] }]
        })
      )?.status
    ).toBe(200);
    expect(
      (
        await handleMobileNativeApiRequest('POST', '/api/v1/projects', undefined, {
          name: '项目',
          commandKey: 'create-project'
        })
      )?.status
    ).toBe(200);
    expect(
      (
        await handleMobileNativeApiRequest('POST', '/api/v1/search/query', undefined, {
          category: 'sessions',
          query: '标题',
          offset: 20
        })
      )?.status
    ).toBe(200);
    expect(calls.filter((call) => call.operation !== 'host.describe')).toEqual([
      { operation: 'project.list', payload: null },
      { operation: 'project.get', payload: { projectId: id } },
      { operation: 'project.sessions', payload: { projectId: id } },
      { operation: 'project.sessionPages', payload: { queries: [{ projectIds: [id] }] } },
      {
        operation: 'project.create',
        payload: { name: '项目', description: '', commandKey: 'create-project' }
      },
      { operation: 'session.search', payload: { query: '标题', offset: 20, limit: 20 } }
    ]);
  });

  it('forwards only validated search categories and paging to the native owner', async () => {
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key, READY_CAPABILITIES, 25)
        : resultEnvelope(key, { items: [], categories: ['sessions', 'projects', 'files'] })
    );
    const search = (input: Record<string, unknown>) =>
      handleMobileNativeApiRequest('POST', '/api/v1/search/query', undefined, {
        query: ' 周报 ',
        language: 'zh',
        offset: 1,
        limit: 5,
        ...input
      });
    const categories = ['all', 'projects', 'files'];
    for (const category of categories) {
      const response = await search({ category });
      expect(await response?.json()).toMatchObject({
        categories: ['sessions', 'projects', 'files']
      });
    }
    for (const invalid of [{ category: 'unknown' }, { ownerId: 'forged' }, { offset: -1 }])
      expect((await search(invalid))?.status).toBe(400);
    expect(calls.filter((call) => call.operation !== 'host.describe')).toEqual(
      categories.map((category) => ({
        operation: 'session.search',
        payload: { query: '周报', offset: 1, limit: 5, category }
      }))
    );
  });

  it('uses title search on older hosts without returning sessions for a file request', async () => {
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key, READY_CAPABILITIES, 24)
        : resultEnvelope(key, { items: [] })
    );
    const search = (category: string) =>
      handleMobileNativeApiRequest('POST', '/api/v1/search/query', undefined, {
        query: '',
        category
      });
    expect((await search('all'))?.status).toBe(200);
    expect((await search('files'))?.status).toBe(503);
    expect(calls.filter((call) => call.operation === 'session.search')).toEqual([
      { operation: 'session.search', payload: { query: '', offset: 0, limit: 20 } }
    ]);
  });

  it('preserves project access refusal instead of returning an empty success', async () => {
    installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key)
        : resultEnvelope(key, {
            ok: false,
            status: 403,
            code: 'project_denied',
            message: '项目不存在'
          })
    );
    const response = await handleMobileNativeApiRequest(
      'GET',
      '/api/v1/projects/0192abba-0000-7000-8000-000000000010'
    );
    expect(response?.status).toBe(403);
    expect((await errorBody(response)).error.code).toBe('project_denied');
  });
});

describe('phase 5b durable conversation mappings (v1.2 operations)', () => {
  it('GET /api/v1/sessions maps to session.list and answers the shared SessionSummary shape', async () => {
    const { calls } = installCarrier((call, key) =>
      call.operation === 'session.list'
        ? resultEnvelope(key, {
            sessions: [
              {
                sessionId: '0192abba-0000-7000-8000-000000000010',
                title: 'durable conversation',
                preview: '已核对季度数据。',
                lifecycle: 'open',
                liveRun: { runId: 'run-a', status: 'running' },
                revision: 1,
                mainRunId: null,
                createdAt: '2026-10-23T00:00:00.000Z',
                updatedAt: '2026-10-23T00:00:00.000Z'
              }
            ],
            nextCursor: null
          })
        : describeResult(key)
    );
    const response = await handleMobileNativeApiRequest('GET', '/api/v1/sessions');
    expect(response?.status).toBe(200);
    const body = (await response?.json()) as { sessions: Record<string, unknown>[] };
    expect(body.sessions).toEqual([
      {
        id: '0192abba-0000-7000-8000-000000000010',
        title: 'durable conversation',
        preview: '已核对季度数据。',
        projectId: null,
        lifecycle: 'open',
        revision: 1,
        mainRunId: null,
        createdAt: '2026-10-23T00:00:00.000Z',
        updatedAt: '2026-10-23T00:00:00.000Z'
      }
    ]);
    const running = await handleMobileNativeApiRequest('GET', '/api/v1/sessions?runningOnly=true');
    expect(calls.at(-1)?.payload).toEqual({ runningOnly: true });
    expect(running?.status).toBe(200);
    expect((await running!.json()).sessions[0].liveRun).toEqual({
      runId: 'run-a',
      status: 'running'
    });
  });

  it('preserves only validated schedule metadata on native session summaries', async () => {
    const row = {
      sessionId: '0192abba-0000-7000-8000-000000000010',
      title: '已改名的会话',
      lifecycle: 'open',
      revision: 1,
      mainRunId: null,
      createdAt: '2026-10-23T00:00:00.000Z',
      updatedAt: '2026-10-23T00:01:00.000Z',
      ...scheduledMetadata
    };
    installCarrier((call, key) =>
      call.operation === 'session.list'
        ? resultEnvelope(key, { sessions: [{ ...row, ownerId: ownerView.ownerId }] })
        : describeResult(key)
    );
    const { sessionId, ...summary } = row;
    const response = await handleMobileNativeApiRequest('GET', '/api/v1/sessions');
    expect((await response!.json()).sessions).toEqual([
      { ...summary, id: sessionId, projectId: null }
    ]);

    row.scheduledAt = 'invalid';
    const malformed = await handleMobileNativeApiRequest('GET', '/api/v1/sessions');
    expect((await errorBody(malformed)).error.code).toBe('mobile_native_transport_failed');
  });

  it('delivers an unauthenticated list refusal without a transport retry', async () => {
    installCarrier((call, key) =>
      call.operation === 'session.list'
        ? resultEnvelope(key, {
            ok: false,
            status: 401,
            code: 'AUTHENTICATION_REQUIRED',
            message: '需要登录后使用会话。'
          })
        : describeResult(key)
    );
    const response = await handleMobileNativeApiRequest('GET', '/api/v1/sessions');
    expect(response?.status).toBe(401);
    expect((await response!.json()).error.code).toBe('AUTHENTICATION_REQUIRED');
  });

  it('a malformed session.list result is a typed transport failure, never a fake list', async () => {
    installCarrier((call, key) =>
      call.operation === 'session.list'
        ? resultEnvelope(key, { sessions: 'nope' })
        : describeResult(key)
    );
    const response = await handleMobileNativeApiRequest('GET', '/api/v1/sessions');
    expect(response?.status).toBe(503);
    expect((await errorBody(response)).error.code).toBe('mobile_native_transport_failed');
  });

  it('GET/POST /api/self/v1/models/default round-trips the trusted default view and its refusals', async () => {
    const view = {
      defaultModelId: 'connected/conn-1/dev-1/tenant-1/res-1',
      effectiveModelId: 'connected/conn-1/dev-1/tenant-1/res-1',
      displayName: 'GLM · test enterprise',
      available: true
    };
    const { calls } = installCarrier((call, key) =>
      call.operation === 'model.default.get' || call.operation === 'model.default.save'
        ? resultEnvelope(key, view)
        : describeResult(key)
    );
    const read = await handleMobileNativeApiRequest('GET', '/api/self/v1/models/default');
    expect(read?.status).toBe(200);
    // The authority's OWN verdict crosses verbatim — availability is the
    // defaultPreferenceView / connected-registrar owner's live computation,
    // never a value this transport asserts.
    expect(await read?.json()).toEqual(view);

    const write = await handleMobileNativeApiRequest(
      'POST',
      '/api/self/v1/models/default',
      undefined,
      { defaultModelId: view.defaultModelId, apiKey: 'sk-never-forwarded' }
    );
    expect(write?.status).toBe(200);
    expect(await write?.json()).toEqual(view);
    // The bridge payload carries ONLY the frozen field — an apiKey never
    // crosses, even if the caller set one in the HTTP body.
    const save = calls.find((call) => call.operation === 'model.default.save');
    expect(save?.payload).toEqual({ defaultModelId: view.defaultModelId });
  });

  it('POST /api/self/v1/models/default crosses the entry refusal with its own status and code', async () => {
    installCarrier((call, key) =>
      call.operation === 'model.default.save'
        ? resultEnvelope(key, {
            ok: false,
            code: 'model_not_authorized',
            status: 403,
            message: '所选企业模型当前不可用。'
          })
        : describeResult(key)
    );
    const write = await handleMobileNativeApiRequest(
      'POST',
      '/api/self/v1/models/default',
      undefined,
      { defaultModelId: 'connected/conn-revoked/dev-1/tenant-1/res-1' }
    );
    expect(write?.status).toBe(403);
    const body = await errorBody(write);
    expect(body.error.code).toBe('model_not_authorized');
  });

  it('restores only host-selected services with matching digests and preserves disabled services', async () => {
    const selected = builtinModelServiceRegistrations[0]!;
    const { id, digest } = selected.service;
    const data = { builtinRefs: [{ id, digest }], installed: [], disabled: [id] };
    installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key, READY_CAPABILITIES, 27)
        : resultEnvelope(key, { data })
    );
    const read = () => handleMobileNativeApiRequest('GET', '/api/self/v1/maas/model-services');
    expect(await (await read())?.json()).toEqual({
      data: { builtin: [selected], installed: [], disabled: [id] }
    });
    data.builtinRefs = [{ id, digest: 'mismatch' }];
    expect((await read())?.status).toBe(503);
    data.builtinRefs = [
      { id, digest },
      { id, digest }
    ];
    expect((await read())?.status).toBe(503);
  });

  it('requests the host service directory and changes only the status of an owned model', async () => {
    const services = { builtin: [], installed: [], disabled: ['test-service'] };
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key, READY_CAPABILITIES, 27)
        : resultEnvelope(key, {
            data: call.operation === 'model.settings.get' ? services : call.payload
          })
    );
    const directory = await handleMobileNativeApiRequest('GET', '/api/self/v1/maas/model-services');
    expect(await directory?.json()).toEqual({ data: services });
    expect(calls.at(-1)?.payload).toEqual({ view: 'services' });
    const update = (body: unknown) =>
      handleMobileNativeApiRequest(
        'POST',
        '/api/self/v1/maas/models/update?id=m-1',
        undefined,
        body
      );
    for (const status of ['enabled', 'disabled']) {
      expect((await update({ status }))?.status).toBe(200);
      expect(calls.at(-1)).toMatchObject({
        operation: 'model.model.save',
        payload: { id: 'm-1', status }
      });
    }
    expect((await update({ status: 'active' }))?.status).toBe(400);
    expect((await update({ status: 'enabled', id: 'other' }))?.status).toBe(400);
    expect(calls.filter((call) => call.operation === 'model.model.save')).toHaveLength(2);
  });

  it('does not send service or model status payloads to hosts older than 1.27', async () => {
    const { calls } = installCarrier((_call, key) => describeResult(key, READY_CAPABILITIES, 26));
    const listing = await handleMobileNativeApiRequest('GET', '/api/self/v1/maas/model-services');
    const toggle = await handleMobileNativeApiRequest(
      'POST',
      '/api/self/v1/maas/models/update?id=record',
      undefined,
      { status: 'disabled' }
    );
    expect(listing?.status).toBe(503);
    expect(toggle?.status).toBe(503);
    expect(calls.every((call) => call.operation === 'host.describe')).toBe(true);
  });

  it('only sends a gateway ticket to a supporting phone host and never falls back to HTTP', async () => {
    const path = '/api/self/v1/maas/providers/import-gateway-key';
    const input = {
      origin: 'https://gateway.example',
      ticket: 'a'.repeat(43),
      name: 'KeeCo',
      providerKey: 'setup-test'
    };
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(apiCommand(path, input)).rejects.toMatchObject({ status: 503 });
    expect(fetch).not.toHaveBeenCalled();
    const older = installCarrier((_call, key) => describeResult(key, READY_CAPABILITIES, 32));
    await expect(apiCommand(path, input)).rejects.toMatchObject({ status: 503 });
    expect(older.calls.map(({ operation }) => operation)).toEqual(['host.describe']);
    const provider = { id: 'p-1', apiKeyPreview: null };
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key, READY_CAPABILITIES, 33)
        : resultEnvelope(key, { ok: true, status: 201, body: { data: provider } })
    );
    await expect(apiCommand(path, { ...input, providerId: 'existing' })).rejects.toMatchObject({
      status: 400
    });
    expect(await apiCommand(path, input)).toEqual({ data: provider });
    expect(calls.filter((call) => call.operation !== 'host.describe')).toEqual([
      { operation: 'model.provider.importGateway', payload: input }
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('answers the personal provider and model routes with the shared route answers', async () => {
    const provider = { id: 'p-1', providerKey: 'zai', apiKeyPreview: null };
    const { calls } = installCarrier((call, key) =>
      call.operation === 'model.settings.get'
        ? resultEnvelope(key, {
            providers: { data: [provider] },
            models: { ok: false, status: 403, code: 'modelhub_unauthorized', message: 'denied' }
          })
        : call.operation === 'model.provider.save'
          ? resultEnvelope(
              key,
              (call.payload as { providerId?: string }).providerId
                ? { ok: false, status: 404, code: 'modelhub_not_found', message: 'missing' }
                : { ok: true, status: 201, body: { data: provider } }
            )
          : describeResult(key)
    );
    const providers = await handleMobileNativeApiRequest('GET', '/api/self/v1/maas/providers');
    expect(providers?.status).toBe(200);
    expect(await providers?.json()).toEqual({ data: [provider] });
    const models = await handleMobileNativeApiRequest('GET', '/api/self/v1/maas/models');
    expect(models?.status).toBe(403);
    expect((await errorBody(models)).error.code).toBe('modelhub_unauthorized');

    const created = await handleMobileNativeApiRequest(
      'POST',
      '/api/self/v1/maas/providers',
      undefined,
      { providerKey: 'zai', name: 'Z', baseUrl: 'https://z.test', rpmLimit: 5 }
    );
    expect(created?.status).toBe(201);
    expect(await created?.json()).toEqual({ data: provider });
    expect(calls.at(-1)?.payload).toEqual({
      providerKey: 'zai',
      name: 'Z',
      baseUrl: 'https://z.test'
    });
    const updated = await handleMobileNativeApiRequest(
      'POST',
      '/api/self/v1/maas/providers/update?id=p-9',
      undefined,
      { name: 'Y' }
    );
    expect(updated?.status).toBe(404);
    expect(calls.at(-1)?.payload).toEqual({ providerId: 'p-9', name: 'Y' });
    const unaddressed = await handleMobileNativeApiRequest(
      'POST',
      '/api/self/v1/maas/models/update',
      undefined,
      { modelId: 'm' }
    );
    expect(unaddressed?.status).toBe(400);
    expect((await errorBody(unaddressed)).error.code).toBe('modelhub_invalid_request');
  });

  it('GET /api/self/v1/agent-center/agents maps the native built-in never-selectable', async () => {
    installCarrier((call, key) =>
      call.operation === 'agent.catalog'
        ? resultEnvelope(key, {
            agents: [
              {
                id: 'keeco-agent',
                name: 'KeeCo Agent',
                description: 'built-in',
                builtIn: true,
                executionAvailable: true,
                missing: []
              }
            ]
          })
        : describeResult(key)
    );
    const response = await handleMobileNativeApiRequest('GET', '/api/self/v1/agent-center/agents');
    expect(response?.status).toBe(200);
    const body = (await response?.json()) as {
      data: { id: string; name: string; source: string; status: string; launchQuery: unknown }[];
      total: number;
    };
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({
      id: 'keeco-agent',
      name: 'KeeCo Agent',
      source: 'builtin',
      executionAvailable: true,
      missing: [],
      // Honest selection boundary: the trusted composition resolves no
      // agentId submission (the session run port refuses it with
      // agent_selection_unavailable), so even a NATIVE-LANE-READY row is
      // listed disabled — never a fabricated selectable launch.
      status: 'disabled',
      // And the launch query mints no agentId a launch cannot honor.
      launchQuery: {}
    });
    expect(body.total).toBe(1);
  });
});

describe('phase 5d authorized-model mappings (v1.7 operations)', () => {
  const catalogRow = (id: string, source: string) => ({
    id,
    modelId: id,
    displayName: id,
    modelSource: source,
    status: 'enabled'
  });

  it('GET /api/self/v1/models forwards the route query vocabulary and answers the bare list envelope', async () => {
    const { calls } = installCarrier((call, key) =>
      call.operation === 'model.catalog'
        ? resultEnvelope(key, { data: [catalogRow('m-1', 'manual')] })
        : describeResult(key)
    );
    const response = await handleMobileNativeApiRequest(
      'GET',
      '/api/self/v1/models?view=execution'
    );
    expect(response?.status).toBe(200);
    // The recognized view crosses; the payload is the frozen vocabulary only.
    expect(calls.find((call) => call.operation === 'model.catalog')?.payload).toEqual({
      view: 'execution'
    });
    const body = (await response?.json()) as { data: unknown[]; pagination?: unknown };
    // Desktop envelope parity: without paging params the bare { data } shape.
    expect(body.data).toEqual([catalogRow('m-1', 'manual')]);
    expect(body.pagination).toBeUndefined();
  });

  it('drops unrecognized query values to the route default and never forwards them', async () => {
    const { calls } = installCarrier((call, key) =>
      call.operation === 'model.catalog' ? resultEnvelope(key, { data: [] }) : describeResult(key)
    );
    await handleMobileNativeApiRequest(
      'GET',
      '/api/self/v1/models?view=bogus&operation=all&tenantId=t-1'
    );
    // view=bogus is not the route's vocabulary → dropped (the entry applies
    // the route's own defaulting); operation=all crosses; a tenant context
    // param is not the models route's vocabulary either.
    expect(calls.find((call) => call.operation === 'model.catalog')?.payload).toEqual({
      operation: 'all'
    });
  });

  it('GET /api/v1/models/available shares the mapping (desktop route alias)', async () => {
    const { calls } = installCarrier((call, key) =>
      call.operation === 'model.catalog'
        ? resultEnvelope(key, { data: [catalogRow('m-2', 'enterprise')] })
        : describeResult(key)
    );
    const response = await handleMobileNativeApiRequest(
      'GET',
      '/api/v1/models/available?operation=all'
    );
    expect(response?.status).toBe(200);
    expect(calls.find((call) => call.operation === 'model.catalog')?.payload).toEqual({
      operation: 'all'
    });
    const body = (await response?.json()) as { data: unknown[] };
    expect(body.data).toEqual([catalogRow('m-2', 'enterprise')]);
  });

  it('paginates with the desktop paginationQuery semantics when current/pageSize are present', async () => {
    const rows = [1, 2, 3, 4, 5].map((n) => catalogRow(`m-${n}`, 'manual'));
    installCarrier((call, key) =>
      call.operation === 'model.catalog' ? resultEnvelope(key, { data: rows }) : describeResult(key)
    );
    const paged = await handleMobileNativeApiRequest(
      'GET',
      '/api/self/v1/models?current=2&pageSize=2'
    );
    expect(paged?.status).toBe(200);
    expect(await paged?.json()).toEqual({
      data: [catalogRow('m-3', 'manual'), catalogRow('m-4', 'manual')],
      pagination: { current: 2, pageSize: 2, total: 5 }
    });
    // An out-of-range page keeps the envelope shape with an empty slice —
    // the route's own answer, no row loss and no invented rows.
    const past = await handleMobileNativeApiRequest(
      'GET',
      '/api/self/v1/models?current=9&pageSize=2'
    );
    expect(await past?.json()).toEqual({
      data: [],
      pagination: { current: 9, pageSize: 2, total: 5 }
    });
    // An INVALID page size fails the desktop zod parse → the bare envelope.
    const invalid = await handleMobileNativeApiRequest('GET', '/api/self/v1/models?pageSize=150');
    expect(await invalid?.json()).toEqual({ data: rows });
  });

  it('crosses a model.catalog refusal with its own status and code', async () => {
    installCarrier((call, key) =>
      call.operation === 'model.catalog'
        ? resultEnvelope(key, {
            ok: false,
            code: 'modelhub_invalid_request',
            status: 400,
            message: '请求无效。'
          })
        : describeResult(key)
    );
    const response = await handleMobileNativeApiRequest(
      'GET',
      '/api/self/v1/models?view=execution'
    );
    expect(response?.status).toBe(400);
    const body = await errorBody(response);
    expect(body.error.code).toBe('modelhub_invalid_request');
  });

  it('a malformed model.catalog row set is a typed transport failure, never a fake list', async () => {
    installCarrier((call, key) =>
      call.operation === 'model.catalog'
        ? resultEnvelope(key, { data: ['not-a-row'] })
        : describeResult(key)
    );
    const response = await handleMobileNativeApiRequest('GET', '/api/self/v1/models');
    expect(response?.status).toBe(503);
    expect((await errorBody(response)).error.code).toBe('mobile_native_transport_failed');
  });
});

describe('phase 5d conversation-slice mappings (v1.5 operations)', () => {
  const SID = '0199f0b6-0000-7000-8000-0000000000aa';

  it('forwards the shared listSessions paging lane verbatim (cursor + limit)', async () => {
    const { calls } = installCarrier((call, key) =>
      call.operation === 'session.list'
        ? resultEnvelope(key, { sessions: [], nextCursor: 'next-page' })
        : describeResult(key)
    );
    const paged = await handleMobileNativeApiRequest(
      'GET',
      '/api/v1/sessions?cursor=next-page&limit=25&historyOnly=true'
    );
    expect(paged?.status).toBe(200);
    expect(calls.find((call) => call.operation === 'session.list')?.payload).toEqual({
      cursor: 'next-page',
      historyOnly: true,
      limit: 25
    });
    // No query → the null payload (the whole first page, no frozen repeat).
    await handleMobileNativeApiRequest('GET', '/api/v1/sessions');
    expect(calls.filter((call) => call.operation === 'session.list').at(-1)?.payload).toBeNull();
  });

  it('routes local edits with their revision and preserves a stale delete refusal', async () => {
    const { calls } = installCarrier((call, key) => {
      if (call.operation !== 'session.edit') return describeResult(key);
      return resultEnvelope(
        key,
        (call.payload as { action: string }).action === 'rename'
          ? { title: '周报', revision: 5 }
          : { ok: false, status: 409, code: 'revision_conflict', message: '会话已更新' }
      );
    });
    const path = `/api/v1/sessions/${SID}`;
    const renamed = await handleMobileNativeApiRequest('PATCH', path, undefined, {
      title: '周报',
      expectedRevision: 4
    });
    expect(await renamed?.json()).toEqual({ title: '周报', revision: 5 });
    expect(calls.at(-1)?.payload).toEqual({
      sessionId: SID,
      action: 'rename',
      title: '周报',
      expectedRevision: 4
    });
    const stale = await handleMobileNativeApiRequest('DELETE', path, undefined, {
      expectedRevision: 4
    });
    expect(stale?.status).toBe(409);
    expect(calls.at(-1)?.payload).toEqual({
      sessionId: SID,
      action: 'delete',
      expectedRevision: 4
    });
    const invalid = await handleMobileNativeApiRequest('DELETE', path, undefined, {});
    expect(invalid?.status).toBe(400);
    for (const fields of [
      {},
      { title: 'ignored', archive: true },
      { title: '   ' },
      { archive: false, ownerId: 'other' },
      { archive: true, sessionId: SID }
    ]) {
      const result = await handleMobileNativeApiRequest('PATCH', path, undefined, {
        expectedRevision: 4,
        ...fields
      });
      expect(result?.status).toBe(400);
      expect((await result!.json()).error.code).toBe('invalid_request');
    }
    expect(calls.filter((call) => call.operation === 'session.edit')).toHaveLength(2);
  });

  it('reads context statistics only through a capable session owner and rejects incomplete answers', async () => {
    const path = '/api/v1/sessions/' + SID + '/context-statistics';
    const old = installCarrier((_, key) => describeResult(key, READY_CAPABILITIES, 26));
    expect((await handleMobileNativeApiRequest('GET', path))?.status).toBe(503);
    expect(old.calls.map((call) => call.operation)).toEqual(['host.describe']);
    const stats = {
      latest: null,
      cache: {
        precision: 'reported',
        reportedCalls: 0,
        eligibleCalls: 0,
        inputTokens: 0,
        readTokens: 0,
        hitRate: null
      }
    };
    let complete = false;
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key, READY_CAPABILITIES, 27)
        : resultEnvelope(key, complete ? stats : {})
    );
    expect((await handleMobileNativeApiRequest('GET', path))?.status).toBe(503);
    complete = true;
    expect(await (await handleMobileNativeApiRequest('GET', path))?.json()).toEqual(stats);
    expect(calls.at(-1)).toEqual({
      operation: 'session.contextStatistics',
      payload: { sessionId: SID }
    });
  });

  it('reads a reviewed plan through the session owner and preserves access failures', async () => {
    const plan = {
      objective: '准备彩排',
      markdown: '检查资料',
      reference: { projectId: null, nextInputSeq: 3 }
    };
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key, READY_CAPABILITIES, 26)
        : resultEnvelope(
            key,
            call.payload?.sessionId === SID
              ? { plan }
              : { ok: false, status: 403, code: 'permission_denied', message: '会话不可用' }
          )
    );
    const read = (id: string) =>
      handleMobileNativeApiRequest('GET', `/api/v1/sessions/${id}/plan-review`);
    expect(await (await read(SID))?.json()).toEqual({ plan });
    expect(calls.at(-1)).toEqual({ operation: 'session.planReview', payload: { sessionId: SID } });
    expect((await read('0199f0b6-0000-7000-8000-0000000000bb'))?.status).toBe(403);
  });

  it('the trusted domain verdict maps to the shared 404/403 wire (missing vs foreign); null stays the defensive 404', async () => {
    // The REAL verdict objects the trusted entries now return (desktop
    // readRole parity) — not a hand-made null: missing → 404, foreign owner →
    // 403, and the codes cross verbatim instead of a generic 503.
    installCarrier((call, key) => {
      if (call.operation === 'session.detail') {
        return resultEnvelope(key, {
          ok: false,
          code: 'session_not_found',
          status: 404,
          message: '会话不存在。'
        });
      }
      if (call.operation === 'session.items') {
        return resultEnvelope(key, {
          ok: false,
          code: 'permission_denied',
          status: 403,
          message: '无权访问该会话。'
        });
      }
      if (call.operation === 'session.events') {
        return resultEnvelope(key, null);
      }
      return describeResult(key);
    });
    const detail = await handleMobileNativeApiRequest('GET', `/api/v1/sessions/${SID}`);
    expect(detail?.status).toBe(404);
    expect((await errorBody(detail)).error.code).toBe('session_not_found');
    const items = await handleMobileNativeApiRequest('GET', `/api/v1/sessions/${SID}/items`);
    expect(items?.status).toBe(403);
    expect((await errorBody(items)).error.code).toBe('permission_denied');
    // A verdict crossing the events PAGE lane maps the same way.
    const events = await handleMobileNativeApiRequest('GET', `/api/v1/sessions/${SID}/events`);
    expect(events?.status).toBe(404);
    expect((await errorBody(events)).error.code).toBe('session_not_found');
  });

  it('a stream whose pre-poll carries the foreign-session verdict answers the shared 403 the reader maps to SESSION_REVOKED', async () => {
    let polls = 0;
    installCarrier((call, key) => {
      if (call.operation !== 'session.events') return describeResult(key);
      polls += 1;
      return resultEnvelope(key, {
        ok: false,
        code: 'permission_denied',
        status: 403,
        message: '无权访问该会话。'
      });
    });
    const response = await handleMobileNativeApiRequest(
      'GET',
      `/api/v1/sessions/${SID}/events?stream=1`
    );
    expect(response?.status).toBe(403);
    expect((await errorBody(response)).error.code).toBe('permission_denied');
    // REAL shared reader path: streamSessionEvents must observe the SAME
    // verdict it sees from the desktop route (401/403 → SESSION_REVOKED) —
    // never a 200 stream that closes and makes its reconnect loop spin.
    const codes: string[] = [];
    await streamSessionEvents(
      SID,
      undefined,
      {
        onEnvelope: () => {
          throw new Error('no frame may cross an unreadable stream');
        },
        onServerError: (code) => codes.push(code)
      },
      new AbortController().signal
    );
    expect(codes).toEqual(['SESSION_REVOKED']);
    // The refused open never started a poll tail: exactly one probe happened.
    expect(polls).toBe(2);
  });

  it('a stream whose pre-poll carries the typed session_not_found verdict reports that code — the reader stops, not retries', async () => {
    installCarrier((call, key) => {
      if (call.operation !== 'session.events') return describeResult(key);
      return resultEnvelope(key, {
        ok: false,
        code: 'session_not_found',
        status: 404,
        message: '会话不存在。'
      });
    });
    const response = await handleMobileNativeApiRequest(
      'GET',
      `/api/v1/sessions/${SID}/events?stream=1`
    );
    // The HTTP/domain fact stays a real 404 — only the shared reader learns
    // to recognize its typed code.
    expect(response?.status).toBe(404);
    expect((await errorBody(response)).error.code).toBe('session_not_found');
    // REAL shared reader: streamSessionEvents must surface the typed code the
    // useSessionView onServerError path stops on — never STREAM_UNAVAILABLE,
    // whose reconnect loop would spin forever on a missing session.
    const codes: string[] = [];
    await streamSessionEvents(
      SID,
      undefined,
      {
        onEnvelope: () => {
          throw new Error('no frame may cross a missing session');
        },
        onServerError: (code) => codes.push(code)
      },
      new AbortController().signal
    );
    expect(codes).toEqual(['session_not_found']);
  });

  it('an untyped 404 at stream open stays STREAM_UNAVAILABLE (retryable), never revocation', async () => {
    // The typed-code gate is narrow on purpose: a 404 without the domain's
    // session_not_found code must NOT stop the reader as revoked.
    const original = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Promise.resolve(new Response(JSON.stringify({ error: { code: 'other' } }), { status: 404 }))
      )
    );
    const codes: string[] = [];
    await streamSessionEvents(
      SID,
      undefined,
      {
        onEnvelope: () => undefined,
        onServerError: (code) => codes.push(code)
      },
      new AbortController().signal
    );
    vi.stubGlobal('fetch', original);
    expect(codes).toEqual(['STREAM_UNAVAILABLE']);
  });

  it('a contradictory non-404 body claiming session_not_found cannot turn a transport outage terminal', async () => {
    // The typed gate is bound to the 404 STATUS: a 503 error page that happens
    // to name the code must stay a retryable STREAM_UNAVAILABLE — the body is
    // not even parsed off the 404 branch, so no outage can masquerade as a
    // missing-session verdict.
    const original = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Promise.resolve(
          new Response(JSON.stringify({ error: { code: 'session_not_found' } }), {
            status: 503
          })
        )
      )
    );
    const codes: string[] = [];
    await streamSessionEvents(
      SID,
      undefined,
      {
        onEnvelope: () => undefined,
        onServerError: (code) => codes.push(code)
      },
      new AbortController().signal
    );
    vi.stubGlobal('fetch', original);
    expect(codes).toEqual(['STREAM_UNAVAILABLE']);
  });

  it('drives the REAL streamSessionEvents over the poll tail: typed frames, a real ring-overflow gap, resync WITH progress, heartbeat', async () => {
    vi.useFakeTimers();
    const RUN = '0199f0b6-0000-7000-8000-0000000000bb';
    // TYPED real fixtures — the shapes the trusted host actually produces
    // (sessionModelDeltaToPreviewFrame frames and SessionEventView rows), not
    // stand-ins a real reducer could not consume.
    const previewFrame = (delta: string, chunkIndex: number): SessionPreviewFrameView => ({
      contentKind: 'text',
      sessionId: SID,
      runId: RUN,
      itemId: `message:${RUN}:call-1`,
      anchorItemId: 'call:call-1',
      attemptId: 'attempt-1',
      streamEpoch: 'attempt-1',
      chunkIndex,
      delta
    });
    const event = (seq: number): SessionEventView => ({
      eventId: `evt-${seq}`,
      sessionId: SID,
      seq: String(seq),
      schemaVersion: 1,
      source: { kind: 'session', id: SID, eventId: `evt-${seq}` },
      actor: { type: 'service', id: 'session-service' },
      type: 'input.accepted',
      payload: { inputSeq: 1 }
    });
    const polls: (Record<string, unknown> | null)[] = [];
    const outcome = (
      body: Partial<{
        events: unknown[];
        cursor: string;
        previews: { seq: number; frame: SessionPreviewFrameView }[];
        nextPreviewSeq: number;
        previewsTruncated: boolean;
        previewPending: boolean;
      }>
    ) => ({
      events: body.events ?? [],
      cursor: body.cursor ?? 'cur-1',
      resyncRequired: false,
      policyRevision: 7,
      previews: body.previews ?? [],
      nextPreviewSeq: body.nextPreviewSeq ?? 0,
      previewPending: body.previewPending ?? false,
      previewsTruncated: body.previewsTruncated ?? false
    });
    const last = previewFrame('。', 2);
    const next = {
      ...previewFrame('继续', 0),
      itemId: `message:${RUN}:call-2`,
      anchorItemId: 'call:call-2'
    };
    const script = [
      outcome({
        events: [event(1)],
        cursor: 'cur-1',
        previews: [{ seq: 1, frame: previewFrame('你', 0) }],
        nextPreviewSeq: 1
      }),
      // A REAL ring overflow: frames 2..4 were evicted before delivery (the
      // ring's oldest is now past the client's cursor+1), so the settlement
      // reports truncation AND still delivers the contiguous batch that
      // starts at the gap's far edge.
      outcome({
        cursor: 'cur-2',
        previews: [{ seq: 5, frame: previewFrame('好', 1) }],
        nextPreviewSeq: 5,
        previewsTruncated: true
      }),
      outcome({
        cursor: 'cur-3',
        events: [
          {
            ...event(2),
            source: { kind: 'run', id: RUN, eventId: 'evt-2' },
            type: 'agent.message.committed',
            itemId: last.itemId,
            payload: { runId: RUN, callId: 'call-1', status: 'succeeded' }
          }
        ],
        previews: [
          { seq: 6, frame: last },
          { seq: 7, frame: next }
        ],
        nextPreviewSeq: 7
      }),
      outcome({ cursor: 'cur-3', nextPreviewSeq: 7 })
    ];
    installCarrier((call, key) => {
      if (call.operation !== 'session.events') return describeResult(key);
      polls.push(call.payload);
      return resultEnvelope(key, script.shift() ?? outcome({}));
    });
    const envelopes: { kind: string; [field: string]: unknown }[] = [];
    const onOpeningCursor = vi.fn();
    const controller = new AbortController();
    const streamed = streamSessionEvents(
      SID,
      undefined,
      {
        onOpeningCursor,
        onEnvelope: (envelope) => envelopes.push(envelope as { kind: string }),
        onServerError: (code) => {
          throw new Error(`unexpected stream error: ${code}`);
        }
      },
      controller.signal
    );
    // Pre-poll frames flush on subscription.
    await vi.advanceTimersByTimeAsync(10);
    // Poll 2: the truncated ring settlement.
    await vi.advanceTimersByTimeAsync(1000);
    // Poll 3 proves the preview cursor ADVANCED past the gap (no
    // resync-forever cursor).
    await vi.advanceTimersByTimeAsync(1000);
    // A heartbeat keeps the stream alive at the desktop cadence.
    await vi.advanceTimersByTimeAsync(15_000);
    controller.abort();
    await streamed;

    // The opening request mints the head cursor exactly like the desktop
    // route; every later request carries the durable cursor AND the advanced
    // preview cursor — past the evicted gap, not stuck before it.
    expect(polls[0]).toMatchObject({ sessionId: SID, from: 'head' });
    expect(onOpeningCursor).toHaveBeenCalledExactlyOnceWith('cur-1');
    expect(polls[1]).toEqual({ sessionId: SID, cursor: 'cur-1', previewSeq: 1 });
    expect(polls[2]).toEqual({ sessionId: SID, cursor: 'cur-2', previewSeq: 5 });
    expect(polls[3]).toEqual({ sessionId: SID, cursor: 'cur-3', previewSeq: 7 });

    expect(envelopes.slice(0, 4).map((envelope) => envelope.kind)).toEqual([
      'events',
      'preview',
      'resync_required',
      'preview'
    ]);
    expect(envelopes.slice(4)).toMatchObject([
      { kind: 'preview', frame: last },
      { kind: 'events', page: { cursor: 'cur-3' } },
      { kind: 'preview', frame: next },
      { kind: 'heartbeat' }
    ]);
    // The events page crossed as ONE SessionStreamEnvelope with its cursor and
    // the FULL typed event row (decimal-string seq, source, actor).
    expect(envelopes[0]).toMatchObject({
      kind: 'events',
      page: { cursor: 'cur-1', policyRevision: 7 }
    });
    expect(
      (envelopes[0] as unknown as { page: { events: SessionEventView[] } }).page.events[0]
    ).toEqual(event(1));
    // The truncated settlement: the repair marker FIRST, then the contiguous
    // batch — the skipped deltas belong to the resync reload, never presented
    // as delivered increments. The delivered frame is the REAL producer shape
    // (delta + run/attempt/streamEpoch/chunk identity).
    expect(envelopes[2]).toMatchObject({
      kind: 'resync_required',
      reason: 'cursor_expired',
      policyRevision: 7
    });
    expect(envelopes[3]).toEqual({ kind: 'preview', frame: previewFrame('好', 1) });
  });

  it('drains the opening backlog and briefly polls faster at delivery and during preview', async () => {
    vi.useFakeTimers();
    const polls: (Record<string, unknown> | null)[] = [];
    installCarrier((call, key) => {
      if (call.operation !== 'session.events') return describeResult(key);
      polls.push(call.payload);
      const n = polls.length;
      return resultEnvelope(key, {
        events: n === 3 ? [{ type: 'input.delivered' }] : [],
        cursor: `cursor-${n}`,
        policyRevision: 1,
        previews: n === 4 ? [{ seq: 1, frame: { chunkIndex: 0, delta: '文' } }] : [],
        nextPreviewSeq: n >= 4 ? 1 : 0,
        previewPending: n === 1,
        eventsPending: n === 2
      });
    });
    const response = await handleMobileNativeApiRequest(
      'GET',
      `/api/v1/sessions/${SID}/events?stream=1&cursor=resume`
    );
    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(polls).toEqual([
        { sessionId: SID, cursor: 'resume', previewSeq: 0 },
        { sessionId: SID, cursor: 'cursor-1', previewSeq: 0 },
        { sessionId: SID, cursor: 'cursor-2', previewSeq: 0 }
      ]);
      await vi.advanceTimersByTimeAsync(250);
      expect(polls).toHaveLength(4);
      await vi.advanceTimersByTimeAsync(250);
      expect(polls).toHaveLength(5);
      await vi.advanceTimersByTimeAsync(700);
      expect(polls).toHaveLength(5);
    } finally {
      await response?.body?.cancel();
    }
  });

  it('coalesces native hints across opening and in-flight reads, then closes on revocation', async () => {
    vi.useFakeTimers();
    let notify!: (event: { kind: string }) => void;
    const off = vi.fn();
    const cursors: unknown[] = [];
    let release!: () => void;
    const { carrier } = installCarrier((call, key) => {
      if (call.operation !== 'session.events') return describeResult(key);
      cursors.push(call.payload?.cursor);
      const page = resultEnvelope(key, {
        events: [],
        previews: [],
        cursor: String(cursors.length),
        policyRevision: 1
      });
      if (cursors.length === 1) notify({ kind: 'session.changed' });
      if (cursors.length === 2)
        return new Promise((resolve) => {
          release = () => resolve(page);
        });
      return cursors.length === 5 ? resultEnvelope(key, null) : page;
    });
    Object.assign(carrier, {
      changeHints: true,
      onEvent(listener: typeof notify) {
        notify = listener;
        return off;
      }
    });
    const response = await handleMobileNativeApiRequest(
      'GET',
      `/api/v1/sessions/${SID}/events?stream=1`
    );
    await vi.advanceTimersByTimeAsync(1);
    notify({ kind: 'session.preview' });
    notify({ kind: 'session.changed' });
    await vi.advanceTimersByTimeAsync(10);
    expect(cursors).toEqual([undefined, '1']);
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(cursors).toEqual([undefined, '1', '2']);
    notify({ kind: 'todo.opened' });
    await vi.advanceTimersByTimeAsync(14_000);
    expect(cursors).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1000);
    expect(cursors).toEqual([undefined, '1', '2', '3']);
    notify({ kind: 'session.changed' });
    await vi.advanceTimersByTimeAsync(1);
    expect(cursors).toEqual([undefined, '1', '2', '3', '4']);
    expect(off).toHaveBeenCalledOnce();
    await response?.body?.cancel();
    expect(off).toHaveBeenCalledOnce();
  });

  it('backs off quiet native reads and wakes immediately after accepted input', async () => {
    vi.useFakeTimers();
    let polls = 0;
    installCarrier((call, key) => {
      if (call.operation === 'session.events') {
        polls++;
        return resultEnvelope(key, {
          events: [],
          cursor: 'quiet',
          policyRevision: 1,
          previews: [],
          nextPreviewSeq: 0
        });
      }
      if (call.operation === 'session.input.submit')
        return resultEnvelope(key, {
          inputId: 'accepted',
          sessionId: SID,
          inputSeq: 1,
          disposition: 'scheduled',
          cursor: 'submitted'
        });
      return describeResult(key);
    });
    const response = await handleMobileNativeApiRequest(
      'GET',
      `/api/v1/sessions/${SID}/events?stream=1&from=head`
    );
    try {
      expect(response?.headers.get('x-keeco-session-cursor')).toBe('quiet');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(polls).toBeLessThanOrEqual(5);
      const quiet = polls;
      const accepted = await handleMobileNativeApiRequest(
        'POST',
        '/api/v1/session-inputs',
        undefined,
        {
          sessionId: SID,
          submissionToken: 'isolated-submission-token',
          kind: 'advance',
          text: 'hello'
        }
      );
      expect(accepted?.status).toBe(202);
      await vi.advanceTimersByTimeAsync(1);
      expect(polls).toBe(quiet + 1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(polls).toBe(quiet + 2);
    } finally {
      await response?.body?.cancel();
    }
  });

  it('consumer cancel aborts the in-flight poll through the owned controller even without a caller signal', async () => {
    vi.useFakeTimers();
    const cancels: string[] = [];
    let polls = 0;
    vi.stubGlobal('__keecoNativeBridge', {
      request: (envelope: { key: string; operation: string }) => {
        if (envelope.operation !== 'session.events') {
          return Promise.resolve(describeResult(envelope.key));
        }
        polls += 1;
        // Only the opening poll answers; every later poll stays in flight.
        return polls === 1
          ? Promise.resolve(
              resultEnvelope(envelope.key, {
                events: [],
                cursor: 'cur-1',
                resyncRequired: false,
                policyRevision: 1,
                previews: [],
                nextPreviewSeq: 0,
                previewPending: false,
                previewsTruncated: false
              })
            )
          : new Promise<unknown>(() => undefined);
      },
      cancel: (key: string) => cancels.push(key)
    });
    const response = await handleMobileNativeApiRequest(
      'GET',
      `/api/v1/sessions/${SID}/events?stream=1`
    );
    expect(response?.status).toBe(200);
    // The 1s poll goes out and never settles.
    await vi.advanceTimersByTimeAsync(1000);
    expect(polls).toBe(2);
    // Consumer teardown with NO caller signal: releaseLock is not cancel —
    // the in-flight bridge request must be aborted through the stream's OWN
    // controller (observable as the carrier's cancel for its key).
    await response!.body!.cancel();
    await vi.advanceTimersByTimeAsync(50);
    expect(cancels.length).toBeGreaterThan(0);
    // No post-close poll may ever be dispatched.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(polls).toBe(2);
  });

  it('caller abort in the IDLE window (nothing in flight) tears the stream down at once: no later poll, no heartbeat', async () => {
    vi.useFakeTimers();
    let polls = 0;
    installCarrier((call, key) => {
      if (call.operation !== 'session.events') return describeResult(key);
      polls += 1;
      return resultEnvelope(key, {
        events: [],
        cursor: 'cur-1',
        resyncRequired: false,
        policyRevision: 1,
        previews: [],
        nextPreviewSeq: 0,
        previewPending: false,
        previewsTruncated: false
      });
    });
    const caller = new AbortController();
    const response = await handleMobileNativeApiRequest(
      'GET',
      `/api/v1/sessions/${SID}/events?stream=1`,
      caller.signal
    );
    expect(response?.status).toBe(200);
    const reader = response!.body!.getReader();
    // One quiet poll tail round settles; the stream is then IDLE with the
    // next poll timer armed and the heartbeat interval running.
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(1000);
    expect(polls).toBe(2);
    caller.abort();
    // The abort must tear down the OWNED timers/controller immediately — not
    // wait for the next poll to fail. The body ENDS (reader resolves done),
    // and neither a poll nor a heartbeat may cross afterwards.
    const settled = await reader.read();
    expect(settled.done).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(polls).toBe(2);
  });

  it('the REAL initial-timeline read (before: MAX_SAFE_INTEGER) crosses the validated bridge verbatim', async () => {
    // useSessionView's first hydration and meeting intelligence both page the
    // timeline with the shared safe-integer head-sentinel. Driving the REAL
    // sessionApi (not a constructed bridge result) proves the sentinel survives
    // the bridge's own outgoing validation — a 1e9-style cap would reject
    // every actual initial load while mocked SessionPage tests still pass.
    const { calls } = installCarrier((call, key) =>
      call.operation === 'session.items'
        ? resultEnvelope(key, {
            items: [],
            through: 0,
            hasMore: false,
            policyRevision: 3,
            cursor: 'cur-items'
          })
        : describeResult(key)
    );
    const page = await getSessionItems(SID, {
      before: Number.MAX_SAFE_INTEGER,
      limit: 40
    });
    expect(page.cursor).toBe('cur-items');
    expect(calls.find((call) => call.operation === 'session.items')?.payload).toEqual({
      sessionId: SID,
      before: Number.MAX_SAFE_INTEGER,
      limit: 40
    });
  });

  it.each([28, 29])(
    'negotiates conversation history flags with a v1.%i timeline host',
    async (minor) => {
      const { calls } = installCarrier((call, key) =>
        call.operation === 'session.items'
          ? resultEnvelope(key, { items: [], through: 4, hasMore: false, conversationEvents: [] })
          : describeResult(key, READY_CAPABILITIES, minor)
      );
      const flags = { conversation: true, roundBoundary: true, history: true };
      const older = await getSessionItems(SID, { before: 5, limit: 4, ...flags });
      expect(older.conversationEvents).toEqual([]);
      expect(calls.find((call) => call.operation === 'session.items')?.payload).toEqual({
        sessionId: SID,
        before: 5,
        limit: 4,
        ...(minor >= 29 ? flags : {})
      });
      await expect(getSessionItems(SID, { before: 1.5 })).rejects.toMatchObject({ status: 400 });
      expect(calls.filter((call) => call.operation === 'session.items')).toHaveLength(1);
    }
  );
});

describe('mobile native transport account-connection lane (phase 5d enterprise)', () => {
  it('reads a connected resource catalog through the native authority', async () => {
    const catalog = { models: [{ id: 'enterprise-model' }], agents: [] };
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key)
        : call.payload && (call.payload as { connectionId?: string }).connectionId === 'gone'
          ? resultEnvelope(key, {
              ok: true,
              status: 403,
              body: { error: { code: 'device_access_revoked', message: '授权已停止' } }
            })
          : resultEnvelope(key, { ok: true, status: 200, body: catalog })
    );
    const send = (connectionId: string) =>
      handleMobileNativeApiRequest('POST', '/api/v1/account/resources/catalog', undefined, {
        connectionId
      });
    const response = await send('conn-1');
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual(catalog);
    expect(calls.at(-1)).toEqual({
      operation: 'account.resources',
      payload: { action: 'catalog', connectionId: 'conn-1', input: {} }
    });
    const revoked = await send('gone');
    expect(revoked?.status).toBe(403);
    expect(await revoked?.json()).toEqual({
      error: { code: 'device_access_revoked', message: '授权已停止' }
    });
  });

  const CONNECTION_VIEW = {
    mode: 'local',
    connections: [
      {
        id: 'conn-1',
        accountId: 'acct:cloud-1',
        deviceId: 'dev-1',
        baseUrl: 'https://cloud.test',
        state: 'connected',
        availability: 'available',
        enterprises: [{ id: 'tenant-1', name: '测试企业' }]
      }
    ]
  };

  it('maps the connection list read verbatim and crosses the entry refusal with its own status', async () => {
    let refused = false;
    const { calls } = installCarrier((call, key) =>
      call.operation === 'account.connection.list'
        ? refused
          ? resultEnvelope(key, {
              ok: false,
              code: 'unauthenticated',
              status: 401,
              message: '没有有效会话'
            })
          : resultEnvelope(key, CONNECTION_VIEW)
        : describeResult(key)
    );
    const ok = await handleMobileNativeApiRequest('GET', '/api/v1/account/connection');
    expect(ok?.status).toBe(200);
    expect(await ok?.json()).toEqual(CONNECTION_VIEW);
    expect(calls.find((call) => call.operation === 'account.connection.list')?.payload).toBeNull();

    refused = true;
    const refusal = await handleMobileNativeApiRequest('GET', '/api/v1/account/connection');
    expect(refusal?.status).toBe(401);
    expect((await errorBody(refusal)).error.code).toBe('unauthenticated');
  });

  it('maps authorization start/status/cancel: origin payload, null payloads, refusal before the bridge', async () => {
    const { calls } = installCarrier((call, key) =>
      call.operation === 'account.connection.authorization.start'
        ? resultEnvelope(key, {
            state: 'pending',
            userCode: 'KEEC-OTES-TAAA-0001',
            expiresAt: '2026-10-23T12:00:00.000Z',
            verificationUrl: 'https://cloud.test/device/authorize'
          })
        : call.operation === 'account.connection.authorization.cancel'
          ? resultEnvelope(key, { state: 'canceled' })
          : describeResult(key)
    );
    const started = await handleMobileNativeApiRequest(
      'POST',
      '/api/v1/account/connection/authorization/start',
      undefined,
      { origin: 'https://cloud.test' }
    );
    expect(started?.status).toBe(200);
    expect(await started?.json()).toMatchObject({ state: 'pending' });
    expect(
      calls.find((call) => call.operation === 'account.connection.authorization.start')?.payload
    ).toEqual({ origin: 'https://cloud.test' });

    // A malformed origin is refused BEFORE any bridge call crosses.
    const bad = await handleMobileNativeApiRequest(
      'POST',
      '/api/v1/account/connection/authorization/start',
      undefined,
      { origin: '' }
    );
    expect(bad?.status).toBe(409);
    expect((await errorBody(bad)).error.code).toBe('device_authorization_not_completed');
    expect(
      calls.filter((call) => call.operation === 'account.connection.authorization.start')
    ).toHaveLength(1);

    const canceled = await handleMobileNativeApiRequest(
      'POST',
      '/api/v1/account/connection/authorization/cancel'
    );
    expect(canceled?.status).toBe(200);
    expect(
      calls.find((call) => call.operation === 'account.connection.authorization.cancel')?.payload
    ).toBeNull();
  });

  it('maps preview/connect with the frozen code payload and refuses garbage bodies before the bridge', async () => {
    let refusals = 0;
    const { calls } = installCarrier((call, key) =>
      call.operation === 'account.connection.preview' ||
      call.operation === 'account.connection.connect'
        ? refusals === 0
          ? resultEnvelope(key, {
              accountId: 'acct:cloud-1',
              displayName: '云端用户',
              tenantId: 'tenant-1',
              expiresAt: '2026-10-23T12:00:00.000Z',
              baseUrl: 'https://cloud.test'
            })
          : resultEnvelope(key, {
              ok: false,
              code: 'connection_not_completed',
              status: 409,
              message: '授权未完成。'
            })
        : describeResult(key)
    );
    const code = `keeco-connect:${'a'.repeat(40)}`;
    const preview = await handleMobileNativeApiRequest(
      'POST',
      '/api/v1/account/connection/preview',
      undefined,
      { authorizationCode: code, confirmAccountId: 'acct:cloud-1' }
    );
    expect(preview?.status).toBe(200);
    expect(await preview?.json()).toMatchObject({ accountId: 'acct:cloud-1' });
    expect(calls.find((call) => call.operation === 'account.connection.preview')?.payload).toEqual({
      authorizationCode: code,
      confirmAccountId: 'acct:cloud-1'
    });

    // A garbage body never reaches the bridge: the distinct 400 verdict.
    const garbage = await handleMobileNativeApiRequest(
      'POST',
      '/api/v1/account/connection/preview',
      undefined,
      { authorizationCode: 123 }
    );
    expect(garbage?.status).toBe(400);
    expect((await errorBody(garbage)).error.code).toBe('invalid_authorization');
    expect(calls.filter((call) => call.operation === 'account.connection.preview')).toHaveLength(1);

    refusals = 1;
    const refused = await handleMobileNativeApiRequest(
      'POST',
      '/api/v1/account/connection/connect',
      undefined,
      { authorizationCode: code }
    );
    expect(refused?.status).toBe(409);
    expect((await errorBody(refused)).error.code).toBe('connection_not_completed');
    // confirmAccountId ABSENT means the payload carries only the code.
    expect(calls.find((call) => call.operation === 'account.connection.connect')?.payload).toEqual({
      authorizationCode: code
    });
  });

  it('maps revoke: 202 revocation_pending, 200 revoked, and the 404 refusal verbatim', async () => {
    let outcome: unknown = { ok: true, status: 202, body: { state: 'revocation_pending' } };
    const { calls } = installCarrier((call, key) =>
      call.operation === 'account.connection.revoke'
        ? resultEnvelope(key, outcome)
        : describeResult(key)
    );
    const pending = await handleMobileNativeApiRequest(
      'POST',
      '/api/v1/account/connection/conn-1/revoke'
    );
    expect(pending?.status).toBe(202);
    expect(await pending?.json()).toEqual({ state: 'revocation_pending' });
    expect(calls.find((call) => call.operation === 'account.connection.revoke')?.payload).toEqual({
      connectionId: 'conn-1'
    });

    outcome = { state: 'revoked' };
    const revoked = await handleMobileNativeApiRequest(
      'POST',
      '/api/v1/account/connection/conn-1/revoke'
    );
    expect(revoked?.status).toBe(200);
    expect(await revoked?.json()).toEqual({ state: 'revoked' });

    outcome = { ok: false, code: 'not_found', status: 404, message: '连接不存在。' };
    const missing = await handleMobileNativeApiRequest(
      'POST',
      '/api/v1/account/connection/no-such/revoke'
    );
    expect(missing?.status).toBe(404);
    expect((await errorBody(missing)).error.code).toBe('not_found');
  });
});

describe('mobile shared meeting transport', () => {
  const sessionId = '0192abba-0000-7000-8000-000000000010';
  it('reads shared meeting state and forwards commands without actor fields', async () => {
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key)
        : resultEnvelope(key, { meeting: { status: 'recording' } })
    );
    expect(
      (await handleMobileNativeApiRequest('GET', `/api/v1/sessions/${sessionId}/meeting?history=1`))
        ?.status
    ).toBe(200);
    const command = { action: 'state', status: 'ended', durationMs: 1200 };
    expect(
      (
        await handleMobileNativeApiRequest(
          'POST',
          `/api/v1/sessions/${sessionId}/meeting`,
          undefined,
          command
        )
      )?.status
    ).toBe(200);
    expect(calls.filter((call) => call.operation.startsWith('meeting.'))).toEqual([
      { operation: 'meeting.get', payload: { sessionId, history: true } },
      { operation: 'meeting.command', payload: { sessionId, command } }
    ]);
  });
  it('keeps authorization and unavailable-audio failures actionable', async () => {
    installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key)
        : resultEnvelope(key, {
            ok: false,
            status: 403,
            code: 'INVALID_REQUEST',
            message: '无权访问该会议。'
          })
    );
    const response = await handleMobileNativeApiRequest(
      'GET',
      `/api/v1/sessions/${sessionId}/meeting`
    );
    expect(response?.status).toBe(403);
  });
});

it('routes shared Office reads with the same idempotency key and refuses phone edits before dispatch', async () => {
  const { calls } = installCarrier((call, key) =>
    call.operation === 'host.describe'
      ? describeResult(key)
      : resultEnvelope(key, { documentId: 'document', version: 1, format: 'docx' })
  );
  const base = '/api/self/v1/plugins/deployment%3Akeeco.office.office/tools/';
  const response = await handleMobileNativeApiRequest(
    'POST',
    base + 'export',
    undefined,
    { input: { documentId: 'document', targetVersion: 1 } },
    { 'Idempotency-Key': 'same-export' }
  );
  expect(response?.status).toBe(200);
  expect(calls.find((call) => call.operation === 'office.read')?.payload).toEqual({
    operation: 'export',
    input: { documentId: 'document', targetVersion: 1 },
    requestKey: 'same-export'
  });
  const count = calls.length;
  expect(
    (await handleMobileNativeApiRequest('POST', base + 'transact', undefined, { input: {} }))
      ?.status
  ).toBe(403);
  expect(calls.filter((call) => call.operation === 'office.read')).toHaveLength(1);
  expect(calls.length).toBeGreaterThanOrEqual(count);
});

it('retains the original permission request while the account wakes up after Settings', async () => {
  const id = '0192abba-0000-7000-8000-000000000033';
  let first = true;
  const { calls } = installCarrier(({ operation }, key) => {
    if (operation === 'device.start') return resultEnvelope(key, { id });
    if (operation === 'device.poll' && first) {
      first = false;
      return resultEnvelope(key, { status: 503 });
    }
    return resultEnvelope(key, { status: 'completed' });
  });
  expect(
    await performMobileDeviceAction('access.request', { permission: 'location' })
  ).toMatchObject({ status: 'completed' });
  expect(calls.filter((c) => c.operation === 'device.start')).toHaveLength(1);
  expect(calls.filter((c) => c.operation === 'device.poll').map((c) => c.payload)).toEqual([
    { id },
    { id }
  ]);
});
it('waits for account verification after returning from Camera and polls the same job once ready', async () => {
  const id = '0192abba-0000-7000-8000-000000000033';
  let ready = false;
  let polls = 0;
  const { calls } = installCarrier(({ operation }, key) => {
    if (operation === 'host.describe') {
      const verdict = ready;
      ready = true;
      return describeResult(key, { ...READY_CAPABILITIES, verified_mobile_runtime: verdict });
    }
    if (operation === 'device.describe')
      return resultEnvelope(key, { actions: ['camera.capture'] });
    if (operation === 'device.start') return resultEnvelope(key, { id });
    if (operation === 'device.poll' && !polls++)
      return {
        kind: 'failure',
        protocol: { major: 1, minor: 4 },
        key,
        failure: { code: 'mobile_bridge_operation_unavailable' }
      };
    return resultEnvelope(key, { status: 'completed', attachmentId: id });
  });
  expect(await mobileDeviceCapabilities()).toEqual(['camera.capture']);
  expect(await performMobileDeviceAction('camera.capture', { kind: 'photo' })).toMatchObject({
    attachmentId: id
  });
  expect(calls.filter((c) => c.operation === 'device.start')).toHaveLength(1);
  expect(calls.filter((c) => c.operation === 'device.poll').map((c) => c.payload)).toEqual([
    { id },
    { id }
  ]);
  expect(calls.at(-1)).toEqual({ operation: 'device.cancel', payload: { id } });
});
it.each(['device.start', 'device.poll'] as const)(
  'never replays %s on an ambiguous transport error',
  async (failed) => {
    const { calls } = installCarrier(({ operation }, key) => {
      if (operation === failed)
        return {
          kind: 'failure',
          protocol: { major: 1, minor: 4 },
          key,
          failure: {
            code:
              failed === 'device.start'
                ? 'mobile_bridge_operation_unavailable'
                : 'mobile_bridge_response_invalid'
          }
        };
      return resultEnvelope(key, { id: '0192abba-0000-7000-8000-000000000033' });
    });
    await expect(performMobileDeviceAction('camera.capture', { kind: 'photo' })).rejects.toThrow();
    expect(calls.filter((c) => c.operation === failed)).toHaveLength(1);
  }
);

it.each(['timeout', 'abort'] as const)(
  'bounds a suspended camera poll on %s without restarting capture',
  async (mode) => {
    vi.useFakeTimers();
    const signal = new AbortController();
    const id = '0192abba-0000-7000-8000-000000000033';
    const { calls } = installCarrier(({ operation }, key) => {
      if (operation === 'device.poll')
        return {
          kind: 'failure',
          protocol: { major: 1, minor: 4 },
          key,
          failure: { code: 'mobile_bridge_operation_unavailable' }
        };
      return resultEnvelope(key, { id });
    });
    const pending = performMobileDeviceAction('camera.capture', { kind: 'photo' }, signal.signal);
    const check = expect(pending).rejects.toThrow(
      mode === 'abort' ? 'cancelled' : '手机账户尚未就绪'
    );
    await vi.advanceTimersByTimeAsync(500);
    if (mode === 'abort') signal.abort(new Error('cancelled'));
    else await vi.advanceTimersByTimeAsync(10000);
    await check;
    expect(calls.filter((c) => c.operation === 'device.start')).toHaveLength(1);
    expect(calls.filter((c) => c.operation === 'device.cancel')).toEqual([
      { operation: 'device.cancel', payload: { id } }
    ]);
  }
);

it('refreshes history after camera resume without losing the cursor or reporting a spurious failure', async () => {
  let ready = false;
  const { calls } = installCarrier(({ operation }, key) => {
    if (operation === 'host.describe') {
      const state = ready;
      ready = true;
      return describeResult(key, state ? READY_CAPABILITIES : { local_sqlite: true });
    }
    return resultEnvelope(key, { sessions: [] });
  });
  const response = await handleMobileNativeApiRequest(
    'GET',
    '/api/v1/sessions?historyOnly=true&limit=50&cursor=next'
  );
  expect(response?.status).toBe(200);
  expect(calls.filter((c) => c.operation === 'session.list')).toEqual([
    { operation: 'session.list', payload: { historyOnly: true, limit: 50, cursor: 'next' } }
  ]);
});

it('forwards the owner and installation pin on an explicit personal action and reads only assistant flags from describe', async () => {
  const id = '0192abba-0000-7000-8000-000000000033';
  const target = { ownerId: 'phone-user', installationId: '0192abba-0000-7000-8000-000000000034' };
  const { calls } = installCarrier(({ operation }, key) => {
    if (operation === 'host.describe') return describeResult(key);
    if (operation === 'device.describe')
      return resultEnvelope(key, {
        actions: ['assistant.take', 'assistant.request'],
        assistantPending: true,
        communicationSignalsPaused: true,
        text: 'private'
      });
    if (operation === 'device.start') return resultEnvelope(key, { id });
    return resultEnvelope(key, { status: 'completed', data: { held: true } });
  });
  const description = await describeMobileDevice();
  expect(description).toMatchObject({ assistantPending: true, communicationSignalsPaused: true });
  expect(description).not.toHaveProperty('text');
  expect(await performMobileDeviceAction('assistant.request', {}, undefined, target)).toMatchObject(
    { status: 'completed', data: { held: true } }
  );
  expect(calls.filter((item) => item.operation === 'device.start')).toEqual([
    { operation: 'device.start', payload: { action: 'assistant.request', input: {}, target } }
  ]);
});

it('keeps all share attachment IDs and the caption across the native bridge', async () => {
  const id = '0192abba-0000-7000-8000-000000000033';
  const attachmentIds = [
    '0192abba-0000-7000-8000-000000000034',
    '0192abba-0000-7000-8000-000000000035'
  ];
  const result = { status: 'completed', attachmentIds, data: { text: '附言' } };
  let ready = false;
  const { calls } = installCarrier(({ operation }, key) => {
    if (operation === 'host.describe') return describeResult(key);
    if (operation === 'device.describe') {
      if (ready) return resultEnvelope(key, { actions: ['share.receive'], shared: true });
      ready = true;
      return resultEnvelope(key, { status: 503 });
    }
    if (operation === 'device.start') return resultEnvelope(key, { id });
    return resultEnvelope(key, result);
  });
  expect(await mobileDeviceCapabilities()).toEqual(['share.receive']);
  expect(await performMobileDeviceAction('share.receive', {})).toEqual(result);
  expect(calls.filter((c) => c.operation === 'device.start')).toHaveLength(1);
  expect(calls.at(-1)).toEqual({ operation: 'device.cancel', payload: { id } });
});

describe('returning from Android system screens', () => {
  const id = '0192abba-0000-7000-8000-000000000033';
  const target = { ownerId: 'owner', installationId: '0192abba-0000-7000-8000-000000000034' };
  const waking = (key: string) => ({
    kind: 'failure',
    protocol: { major: 1, minor: 4 },
    key,
    failure: { code: 'mobile_bridge_operation_unavailable' }
  });
  it.each([
    [{ total: 2, exported: 1 }, '已确认导出 1 个'],
    [{ total: 3, exported: 1 }, '无法确认'],
    [{ total: 2, exported: 2 }, '无法确认'],
    [{ total: 2, exported: 1, name: 'secret' }, '无法确认']
  ] as const)(
    'shows counts from a verifiable partial export without repeating it (%j)',
    async (data, text) => {
      const { calls } = installCarrier(({ operation }, key) =>
        operation === 'device.start'
          ? resultEnvelope(key, { id })
          : resultEnvelope(key, { status: 'failed', code: 'file_export_incomplete', data })
      );
      await expect(
        performMobileDeviceAction('files.export', {
          attachmentId: id,
          additionalAttachmentIds: [target.installationId]
        })
      ).rejects.toThrow(text);
      expect(calls.map((x) => x.operation)).toEqual([
        'device.start',
        'device.poll',
        'device.cancel'
      ]);
    }
  );
  it.each([
    ['accesses.read', { actions: ['installer.install'] }],
    ['access.read', {}],
    ['scope.read', { domain: 'location' }]
  ] as const)('waits for trusted startup before refreshing %s', async (action, input) => {
    vi.useFakeTimers();
    let start = 0;
    const { calls } = installCarrier(({ operation }, key) => {
      if (operation === 'device.start') {
        start++;
        if (start === 1) return waking(key);
        if (start === 2) return resultEnvelope(key, { status: 503 });
        if (start === 3) return resultEnvelope(key, { status: 409, code: 'device_unavailable' });
        return resultEnvelope(key, { id });
      }
      return resultEnvelope(key, { status: 'completed', records: [] });
    });
    const records = performMobileDeviceAction(action, input);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await records).toEqual({ status: 'completed', records: [] });
    expect(calls.filter((x) => x.operation === 'device.start')).toHaveLength(4);
    expect(calls.filter((x) => x.operation === 'device.poll')).toHaveLength(1);
  });
  it.each([
    ['device_busy', 'installer.status', { allowed: true }],
    ['foreground_required', 'installer.status', { allowed: true }],
    ['foreground_required', 'launcher.status', { pinned: ['photo'], widgets: 1 }],
    ['foreground_required', 'systemSearch.status', { enabled: true }]
  ] as const)(
    'releases the refused handle for %s and reuses owner and installation for %s',
    async (code, action, data) => {
      vi.useFakeTimers();
      let polls = 0;
      const { calls } = installCarrier(({ operation }, key) => {
        if (operation === 'device.start') return resultEnvelope(key, { id });
        if (operation === 'device.poll' && !polls++)
          return resultEnvelope(key, { status: 'failed', code });
        return resultEnvelope(key, { status: 'completed', data });
      });
      const pending = performMobileDeviceAction(action, {}, undefined, target);
      await vi.advanceTimersByTimeAsync(300);
      expect(await pending).toMatchObject({ data });
      expect(calls.map((x) => x.operation)).toEqual([
        'device.start',
        'device.poll',
        'device.cancel',
        'device.start',
        'device.poll',
        'device.cancel'
      ]);
      expect(calls.filter((x) => x.operation === 'device.start').map((x) => x.payload)).toEqual(
        Array(2).fill({ action, input: {}, target })
      );
    }
  );
  it.each(['logout', 'timeout', 'unmount'])('stops status recovery on %s', async (reason) => {
    vi.useFakeTimers();
    const { calls } = installCarrier((_, key) => waking(key));
    const controller = new AbortController();
    const pending = performMobileDeviceAction('screening.status', {}, controller.signal, target);
    const failed = expect(pending).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(50);
    if (reason === 'logout') markSessionAbsent();
    if (reason === 'unmount') controller.abort();
    await vi.advanceTimersByTimeAsync(4000);
    await failed;
    expect(calls.length).toBe(reason === 'timeout' ? 13 : 1);
  });
  it.each([
    ['installer.install', {}],
    ['systemSearch.set', { enabled: false }],
    ['shortcut.pin', { destination: 'file' }],
    ['tile.add', { destination: 'photos' }],
    ['widget.pin', {}],
    ['dialer.call', { number: '+12025550123' }],
    ['screening.request', {}],
    ['phoneApp.request', {}],
    ['messageApp.request', {}],
    ['phoneApp.open', {}],
    ['messageApp.open', {}],
    ['carrier.open', {}],
    ['dialer.history', {}],
    ['installer.jobs', {}],
    ['assistant.take', {}]
  ] as const)('never retries %s', async (action, input) => {
    const { calls } = installCarrier((_, key) => waking(key));
    await expect(performMobileDeviceAction(action, input, undefined, target)).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});

describe('localized mobile native transport refusals', () => {
  it('answers the gateway-key import route as unavailable without a carrier', async () => {
    const response = await handleMobileNativeApiRequest(
      'POST',
      '/api/self/v1/maas/providers/import-gateway-key',
      undefined,
      {}
    );
    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({
      error: {
        code: 'mobile_native_unavailable',
        message: '此功能暂不支持在手机上使用。',
        path: '/api/self/v1/maas/providers/import-gateway-key'
      }
    });
  });

  it('localizes authorized-model request validation failures', async () => {
    const { calls } = installCarrier((call, key) =>
      call.operation === 'host.describe'
        ? describeResult(key, READY_CAPABILITIES, 33)
        : resultEnvelope(key, {})
    );
    const invalidRequests = async (method: string, path: string, body: unknown) => {
      const response = await handleMobileNativeApiRequest(method, path, undefined, body);
      expect(response?.status).toBe(400);
      return (await response?.json()) as { error: { code: string; message: string } };
    };
    const expected = {
      code: 'modelhub_invalid_request',
      message: '模型目录请求无效，请检查填写内容。'
    };
    for (const body of [{ other: 1 }, { modelId: '' }, { modelId: 'a'.repeat(257) }, 'x'])
      expect((await invalidRequests('POST', '/api/v1/models/check', body)).error).toEqual(expected);
    expect((await invalidRequests('POST', '/api/self/v1/models/default', {})).error).toEqual(
      expected
    );
    expect((await invalidRequests('POST', '/api/self/v1/maas/providers', 'x')).error).toEqual(
      expected
    );
    expect((await invalidRequests('POST', '/api/self/v1/maas/providers/update', {})).error).toEqual(
      { code: 'modelhub_invalid_request', message: '缺少必需的查询参数：id' }
    );
    expect(
      (await invalidRequests('POST', '/api/self/v1/maas/providers/update?id=p', 'x')).error
    ).toEqual(expected);
    expect(
      (await invalidRequests('POST', '/api/self/v1/maas/providers/discover-models', {})).error
    ).toEqual(expected);
    expect((await invalidRequests('POST', '/api/self/v1/maas/models', 'x')).error).toEqual(
      expected
    );
    expect(
      (await invalidRequests('POST', '/api/self/v1/maas/models', { status: 'enabled' })).error
    ).toEqual(expected);
    expect((await invalidRequests('POST', '/api/self/v1/maas/models/update', {})).error).toEqual({
      code: 'modelhub_invalid_request',
      message: '缺少必需的查询参数：id'
    });
    expect(
      (await invalidRequests('POST', '/api/self/v1/maas/models/update?id=m', { status: 'bogus' }))
        .error
    ).toEqual(expected);
    expect(
      (
        await invalidRequests('POST', '/api/self/v1/maas/models/update?id=m', {
          status: 'enabled',
          extra: 1
        })
      ).error
    ).toEqual(expected);
    expect(calls.every((call) => call.operation === 'host.describe')).toBe(true);
  });
});

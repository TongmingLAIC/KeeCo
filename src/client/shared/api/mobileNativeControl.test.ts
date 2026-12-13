import { describe, expect, it, vi } from 'vitest';
import type { MobileNativeBridge } from '@keeco/contracts/mobile-native-bridge';
import { mobileNativeControlResponse } from './mobileNativeControl';
const id = '019a0000-0000-7000-8000-000000000001';
const digest = 'a'.repeat(64);
function bridge(result: unknown = { outcome: 'decided' }) {
  const request = vi.fn().mockResolvedValue(result);
  return { request, owner: { request } as unknown as MobileNativeBridge };
}
describe('native permission and decision transport', () => {
  it('uses the exact pending call and digest without inventing a lease generation', async () => {
    const { owner, request } = bridge();
    const response = await mobileNativeControlResponse(
      owner,
      'POST',
      `/api/v1/genui/runs/${id}/permissions/provider-call`,
      { requestDigest: digest, decision: 'approved' }
    );
    expect(response!.status).toBe(200);
    expect(request).toHaveBeenCalledWith(
      'run.approval.decide',
      { runId: id, callId: 'provider-call', requestDigest: digest, decision: 'approved' },
      {}
    );
  });
  it('refuses an unbound approval before crossing the trusted boundary', async () => {
    const { owner, request } = bridge();
    expect(
      (await mobileNativeControlResponse(
        owner,
        'POST',
        `/api/v1/genui/runs/${id}/permissions/provider-call`,
        { decision: 'approved' }
      ))!.status
    ).toBe(400);
    expect(request).not.toHaveBeenCalled();
  });
  it('preserves revision conflicts instead of claiming the permission mode was saved', async () => {
    const { owner, request } = bridge({
      ok: false,
      status: 409,
      code: 'APPROVAL_MODE_CONFLICT',
      message: '状态已变化'
    });
    const response = await mobileNativeControlResponse(
      owner,
      'POST',
      `/api/v1/runs/${id}/approval-mode`,
      { mode: 'always_ask', expectedRevision: 3 }
    );
    expect(response!.status).toBe(409);
    expect(request).toHaveBeenCalledWith(
      'run.approval.mode.set',
      { runId: id, mode: 'always_ask', expectedRevision: 3 },
      {}
    );
  });
  it('answers the event-owned decision using its unchanged candidates and digest', async () => {
    const { owner, request } = bridge({ accepted: true, duplicate: false });
    const response = await mobileNativeControlResponse(
      owner,
      'POST',
      `/api/v1/sessions/${id}/human-decisions/${id}/answer`,
      { digest, choice: 'accept' }
    );
    expect(await response!.json()).toEqual({ accepted: true, duplicate: false });
    expect(request).toHaveBeenCalledWith(
      'decision.answer',
      { sessionId: id, decisionId: id, digest, choice: 'accept' },
      {}
    );
  });
  it('answers no retired decision preference path', async () => {
    const { owner, request } = bridge({});
    for (const path of [
      '/api/v1/account/decision-preferences',
      `/api/v1/sessions/${id}/human-decisions/preferences`
    ])
      for (const method of ['GET', 'POST'])
        expect(await mobileNativeControlResponse(owner, method, path, {})).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });
  it('answers an invalid command with the code every host uses', async () => {
    const { owner, request } = bridge({});
    const response = await mobileNativeControlResponse(
      owner,
      'POST',
      `/api/v1/runs/${id}/approvals/call-1`,
      { decision: 'approved' }
    );
    expect(response!.status).toBe(400);
    expect((await response!.json()).error.code).toBe('INVALID_APPROVAL');
    expect(request).not.toHaveBeenCalled();
  });
  it('uses the shared memory scope and event identity without renderer allocation', async () => {
    const { owner, request } = bridge({ memory: { text: '真实偏好' }, revision: 1 });
    await mobileNativeControlResponse(
      owner,
      'GET',
      '/api/v1/memory/document',
      undefined,
      undefined,
      new URLSearchParams({ kind: 'personal', id })
    );
    expect(request).toHaveBeenLastCalledWith('memory.document.get', { kind: 'personal', id }, {});
    await mobileNativeControlResponse(
      owner,
      'GET',
      `/api/v1/sessions/${id}/memory-calls/event-item`,
      undefined
    );
    expect(request).toHaveBeenLastCalledWith(
      'memory.call',
      { sessionId: id, itemId: 'event-item' },
      {}
    );
  });
  it('loads memory history metadata separately from one requested revision', async () => {
    const { owner, request } = bridge({ items: [], nextBeforeRevision: null });
    await mobileNativeControlResponse(
      owner,
      'GET',
      '/api/v1/memory/document/history/index',
      undefined,
      undefined,
      new URLSearchParams({ kind: 'personal', id, beforeRevision: '10', limit: '3' })
    );
    expect(request).toHaveBeenLastCalledWith(
      'memory.document.history',
      { kind: 'personal', id, view: 'index', beforeRevision: 10, limit: 3 },
      {}
    );
    await mobileNativeControlResponse(
      owner,
      'GET',
      '/api/v1/memory/document/history/version',
      undefined,
      undefined,
      new URLSearchParams({ kind: 'personal', id, revision: '9' })
    );
    expect(request).toHaveBeenLastCalledWith(
      'memory.document.history',
      { kind: 'personal', id, view: 'version', revision: 9 },
      {}
    );
  });
  it('reads permission activity through the current native owner', async () => {
    const activity = { capabilities: [], records: [], taskDelegations: [] };
    const { owner, request } = bridge(activity);
    const response = await mobileNativeControlResponse(
      owner,
      'GET',
      '/api/v1/account/permission-activity',
      undefined,
      undefined,
      new URLSearchParams({ scope: 'all' })
    );
    expect(await response!.json()).toEqual(activity);
    expect(request).toHaveBeenCalledWith('permission.activity.list', { scope: 'all' }, {});
  });
  it('returns retired permission routes without invoking the native owner', async () => {
    const { owner, request } = bridge({ ok: true });
    for (const path of [
      'capability-settings',
      'capability-settings/mode',
      'capability-settings/batch',
      'capability-authorizations',
      'capability-authorizations/old-grant/revoke'
    ]) {
      const response = await mobileNativeControlResponse(
        owner,
        'POST',
        '/api/v1/account/' + path,
        {}
      );
      expect(response?.status).toBe(410);
      expect(await response?.json()).toEqual({ error: { code: 'capability_settings_retired' } });
    }
    for (const [method, path] of [
      ['GET', '/api/v1/account/capability-authorizations'],
      ['GET', `/api/v1/runs/${id}/approvals/a-call/persistent-offer`],
      ['POST', `/api/v1/runs/${id}/approvals/a-call/remember`]
    ] as const) {
      const response = await mobileNativeControlResponse(owner, method, path, undefined);
      expect(response?.status).toBe(410);
    }
    expect(request).not.toHaveBeenCalled();
  });
  it('uses the same memory owner for project documents and recall preview', async () => {
    const { owner, request } = bridge({
      memory: { text: '项目约定' },
      revision: 1,
      private: false
    });
    const document = await mobileNativeControlResponse(
      owner,
      'GET',
      `/api/v1/projects/${id}/memory`,
      undefined
    );
    expect(await document!.json()).not.toHaveProperty('private');
    expect(request).toHaveBeenLastCalledWith('memory.document.get', { kind: 'project', id }, {});
    const input = { query: '验证计划', scopes: [{ kind: 'personal', id }], maxBytes: 16384 };
    await mobileNativeControlResponse(owner, 'POST', '/api/v1/memory/recall-preview', input);
    expect(request).toHaveBeenLastCalledWith('memory.recall.preview', input, {});
  });
});

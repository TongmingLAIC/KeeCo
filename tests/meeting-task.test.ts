import { expect, it, vi } from 'vitest';
import { createMeetingTaskPort, meetingServiceToolScope } from '@keeco/plugins/meeting';
import type { SessionService, SessionAdmissionStore } from '@keeco/plugins/sessions';
import type { RunRecord, RunStore } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';

it('submits the meeting through ordinary admission and reads its real run status', async () => {
  const submissionStatus = vi.fn(async () => ({ status: 'accepted', inputId: 'accepted-input' }));
  const submit = vi.fn<SessionService['submit']>().mockResolvedValue({
    ok: true,
    sessionId: 'session',
    inputId: 'accepted-input',
    inputSeq: 1,
    disposition: 'accepted',
    cursor: '1',
    replayed: false
  });
  const getRunByIdempotency = vi.fn(
    async (): Promise<Pick<RunRecord, 'id' | 'status' | 'failure'>> => ({
      id: 'shared-run',
      status: 'running',
      failure: null
    })
  );
  const actor = { accountId: 'account', userId: 'user', tenantId: 'tenant' };
  const inputs = vi.fn(async () => [
    { deliveryBoundary: 'tool', sessionEventSeq: undefined as number | undefined }
  ]);
  const port = createMeetingTaskPort({
    ledger: () =>
      ({
        loadRunInputs: inputs,
        loadCorrelations: async () => [
          {
            kind: 'model',
            modelInput: { entry: { phase: 'entered' }, request: { boundary: { seq: 40 } } }
          }
        ]
      }) as never,
    workspaceId: 'workspace',
    ceiling: async () => ({ tenantId: 'tenant', workspaceId: 'workspace', marker: 'trusted' }),
    service: () =>
      ({
        createDraft: async () => ({ submissionToken: 'issued-token' }),
        submit,
        submissionStatus
      }) as unknown as SessionService,
    admission: {
      getInput: async () => ({ status: 'runtime_received' }),
      listInputs: async () => [{ targetRunId: 'shared-run', status: 'runtime_received' }]
    } as unknown as SessionAdmissionStore,
    runs: () => ({ getRunByIdempotency, getRun: async () => null }) as unknown as RunStore
  });
  const task = {
    submissionToken: await port.prepare(actor),
    modelId: 'chosen-model',
    request: {
      kind: 'meeting.organize' as const,
      source: 'meeting-control' as const,
      meetingId: newEntityId(),
      sessionId: 'session',
      operation: 'start' as const,
      requestedBy: { accountId: actor.accountId, userId: actor.userId },
      requestedAt: new Date().toISOString()
    }
  };
  expect(await port.submit(actor, 'session', task)).toBe('accepted-input');
  expect(submit.mock.calls[0]).toEqual([
    { tenantId: 'tenant', workspaceId: 'workspace' },
    {
      type: 'service',
      id: 'meeting-organizer',
      authorityCeiling: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        marker: 'trusted',
        meetingOrganization: task.request,
        onBehalfOf: { userId: 'user', source: 'automation' }
      }
    },
    expect.objectContaining({
      sessionId: 'session',
      submissionToken: 'issued-token',
      kind: 'advance',
      modelId: 'chosen-model',
      content: task.request,
      executionOptions: {
        taskMode: 'execute',
        initialTools: ['meeting.transcript.read', 'meeting.transcript.wait', 'meeting.notes.update']
      }
    })
  ]);
  const submission = {
    actor: submit.mock.calls[0]![1],
    idempotencyKey: task.submissionToken,
    sessionId: task.request.sessionId,
    prompt: '',
    executionOptions: { approvalMode: 'on_demand', taskMode: 'execute' } as const
  };
  const discovery = [
    'tools.load',
    'meeting.transcript.read',
    'meeting.transcript.wait',
    'meeting.notes.update'
  ];
  expect(
    meetingServiceToolScope(submission, [...discovery, 'office.use', 'workspace.files.read'])
  ).toEqual({ kind: 'restricted', tools: discovery });
  expect(meetingServiceToolScope({ ...submission, sessionId: 'other-session' }, discovery)).toEqual(
    { kind: 'refused', reason: 'meeting_organization_authorization_invalid' }
  );
  expect(
    meetingServiceToolScope(
      { ...submission, actor: { ...submission.actor, type: 'human', id: actor.userId } },
      discovery
    )
  ).toEqual({ kind: 'refused', reason: 'meeting_organization_authorization_invalid' });
  expect(submit.mock.calls[0]?.[2]).not.toHaveProperty('text');
  await expect(port.submit(actor, 'other-session', task)).rejects.toThrow(
    'meeting_operation_identity_mismatch'
  );
  await expect(
    port.submit({ ...actor, accountId: 'other-account' }, 'session', task)
  ).rejects.toThrow('meeting_operation_identity_mismatch');
  const legacyTask = { submissionToken: task.submissionToken, modelId: task.modelId };
  await expect(port.submit(actor, 'session', legacyTask)).rejects.toThrow();
  expect(submit).toHaveBeenCalledTimes(1);
  expect(await port.status(actor, 'session', task)).toEqual({
    state: 'active',
    runId: 'shared-run',
    inputId: 'accepted-input'
  });
  expect(getRunByIdempotency).toHaveBeenCalledWith(
    { tenantId: 'tenant', workspaceId: 'workspace' },
    'session-input:accepted-input'
  );
  expect(submissionStatus).toHaveBeenLastCalledWith('tenant', 'meeting-organizer', 'issued-token');
  // Existing accepted tasks retain their original provenance; never rewrite history.
  await port.status(actor, 'session', legacyTask);
  expect(submissionStatus).toHaveBeenLastCalledWith('tenant', 'user', 'issued-token');
  expect(
    await port.researchStatus!(actor, 'session', { ...task, basis: {} as never })
  ).toMatchObject({ state: 'running', inputId: 'accepted-input', runId: 'shared-run' });
  expect(submissionStatus).toHaveBeenLastCalledWith('tenant', 'meeting-research', 'issued-token');
  expect(await port.pendingInput!(actor, 'session', 'shared-run')).toBe(true);
  inputs.mockResolvedValue([{ deliveryBoundary: 'tool', sessionEventSeq: 42 }]);
  expect(await port.modelBoundary!('shared-run')).toBe(40);
  expect(await port.pendingInput!(actor, 'session', 'shared-run', 40)).toBe(true);
  expect(await port.pendingInput!(actor, 'session', 'shared-run', 43)).toBe(false);
  getRunByIdempotency.mockResolvedValue({ id: 'shared-run', status: 'canceled', failure: null });
  expect(await port.status(actor, 'session', task)).toMatchObject({ state: 'failed' });
  for (const code of ['budget_exhausted', 'recovery_unavailable', 'history_unavailable'] as const) {
    getRunByIdempotency.mockResolvedValue({
      id: 'shared-run',
      status: 'failed',
      failure: { code, message: 'private detail' }
    });
    const status = await port.status(actor, 'session', task);
    expect(status.error).toContain('原始转写');
    expect(status.error).not.toContain('private detail');
  }
  for (const failure of [
    {
      code: 'model_unavailable',
      message: 'provider_authentication_failed: private provider detail'
    },
    { code: 'internal_error', message: 'model provider HTTP 401' }
  ] as const) {
    const failed: Pick<RunRecord, 'id' | 'status' | 'failure'> = {
      id: 'shared-run',
      status: 'failed',
      failure
    };
    getRunByIdempotency.mockResolvedValue(failed);
    const status = await port.status(actor, 'session', task);
    expect(status.error).toContain('授权不可用');
    expect(status.error).not.toContain('private provider detail');
  }
});

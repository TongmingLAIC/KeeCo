/** Session wire boundaries; prepared for unified verification, not run here. */
import { describe, expect, it } from 'vitest';
import {
  sessionControlAckSchema,
  sessionControlRequestSchema,
  sessionDraftResponseSchema,
  sessionEventSchema,
  sessionItemKindSchema,
  sessionPreviewFrameSchema,
  sessionSnapshotMetaSchema,
  sessionStreamEnvelopeSchema,
  sessionSubmissionAcceptedSchema,
  sessionSubmissionRequestSchema,
  sessionSubmissionStatusSchema
} from '@keeco/contracts';

const sessionId = '01994e60-0000-7000-8000-000000000001';
const token = 'server-issued-submission-token';
const event = {
  eventId: 'event-1',
  sessionId,
  seq: '3',
  schemaVersion: 1,
  source: { kind: 'run', id: 'run-1', eventId: 'source-1' },
  actor: { type: 'agent', id: 'agent-1' },
  type: 'message.committed',
  itemId: 'message-1',
  itemRevision: 1,
  audience: 'members',
  payload: { text: '已完成整理' }
};

describe('Session submission contracts', () => {
  it('requires a server credential and defaults only empty capability selections', () => {
    const parsed = sessionSubmissionRequestSchema.parse({
      submissionToken: token,
      kind: 'advance',
      text: '整理纪要'
    });
    expect(parsed.attachmentVersionIds).toEqual([]);
    expect(parsed.plugins).toBeUndefined();
    expect(
      sessionSubmissionRequestSchema.parse({
        submissionToken: token,
        kind: 'queue',
        sessionId,
        targetRunId: 'run-1',
        text: '排队',
        plugins: []
      }).plugins
    ).toEqual([]);
    expect(
      sessionSubmissionRequestSchema.safeParse({
        submissionToken: token,
        kind: 'queue',
        targetRunId: 'run-1',
        text: '缺少会话'
      }).success
    ).toBe(false);
    expect(parsed.sessionId).toBeUndefined();
    expect(
      sessionSubmissionRequestSchema.safeParse({
        submissionToken: 'client',
        kind: 'advance',
        text: '内容'
      }).success
    ).toBe(false);
  });

  it('admits a fixed resource version and actual uploaded attachments', () => {
    const parsed = sessionSubmissionRequestSchema.parse({
      submissionToken: token,
      sessionId,
      kind: 'advance',
      text: '继续修改',
      modelId: 'model-1',
      attachmentVersionIds: ['uploaded-version-1'],
      resourceReferences: [{ resourceId: 'document-1', versionRef: 'v3' }]
    });
    expect(parsed.resourceReferences).toEqual([{ resourceId: 'document-1', versionRef: 'v3' }]);
    expect(
      sessionSubmissionRequestSchema.safeParse({
        ...parsed,
        resourceReferences: [{ name: '纪要.docx' }]
      }).success
    ).toBe(false);
  });

  it('accepts long text and rejects empty text, excess uploads and a caller-defined product mode', () => {
    const base = { submissionToken: token, kind: 'advance' };
    expect(
      sessionSubmissionRequestSchema.safeParse({ ...base, text: 'x'.repeat(20_001) }).success
    ).toBe(true);
    for (const body of [
      { ...base, text: '' },
      {
        ...base,
        text: '内容',
        attachmentVersionIds: Array.from({ length: 65 }, (_, index) => 'file-' + index)
      },
      { ...base, text: '内容', mode: 'assistant' }
    ])
      expect(sessionSubmissionRequestSchema.safeParse(body).success).toBe(false);
  });

  it('requires an explicit steer target and accepts typed interaction response credentials', () => {
    expect(
      sessionSubmissionRequestSchema.safeParse({
        submissionToken: token,
        kind: 'steer',
        text: '补充'
      }).success
    ).toBe(false);
    expect(
      sessionSubmissionRequestSchema.parse({
        submissionToken: token,
        sessionId,
        kind: 'steer',
        targetRunId: 'run-1',
        text: '补充'
      }).targetRunId
    ).toBe('run-1');
    expect(
      sessionSubmissionRequestSchema.parse({
        submissionToken: token,
        sessionId,
        kind: 'advance',
        content: [
          {
            type: 'interaction_response',
            interactionId: 'question-1',
            responseToken: 'server-issued-response-token'
          }
        ]
      }).content
    ).toHaveLength(1);
  });

  it('admits a multi-agent selection and enforces its G1 admission rules', () => {
    // A valid selection: distinct installed agents, optional per-agent
    // execution options riding each entry.
    const parsed = sessionSubmissionRequestSchema.parse({
      submissionToken: token,
      sessionId,
      kind: 'advance',
      text: '两位分别处理',
      agents: [
        { agentId: 'ag-writer' },
        { agentId: 'ag-reviewer', executionOptions: { approvalMode: 'full_access' } }
      ]
    });
    expect(parsed.agents).toEqual([
      { agentId: 'ag-writer' },
      { agentId: 'ag-reviewer', executionOptions: { approvalMode: 'full_access' } }
    ]);
    // The same agent twice never lands as two children.
    expect(
      sessionSubmissionRequestSchema.safeParse({
        submissionToken: token,
        kind: 'advance',
        text: '内容',
        agents: [{ agentId: 'ag-writer' }, { agentId: 'ag-writer' }]
      }).success
    ).toBe(false);
    // More than the delegation fan-out cap (8) is refused up front.
    expect(
      sessionSubmissionRequestSchema.safeParse({
        submissionToken: token,
        kind: 'advance',
        text: '内容',
        agents: Array.from({ length: 9 }, (_, index) => ({ agentId: `ag-${index}` }))
      }).success
    ).toBe(false);
    // agentId and agents are mutually exclusive: one agent is the direct
    // mainline binding, several are delegation children — never both.
    expect(
      sessionSubmissionRequestSchema.safeParse({
        submissionToken: token,
        kind: 'advance',
        text: '内容',
        agentId: 'ag-writer',
        agents: [{ agentId: 'ag-reviewer' }]
      }).success
    ).toBe(false);
    // A steer may not (re)pick agents — execution-shape changes are
    // next-turn inputs, exactly like the other execution options.
    expect(
      sessionSubmissionRequestSchema.safeParse({
        submissionToken: token,
        kind: 'steer',
        targetRunId: 'run-1',
        text: '补充',
        agents: [{ agentId: 'ag-writer' }]
      }).success
    ).toBe(false);
  });

  it('an accepted receipt identifies the same durable input, not a manufactured message', () => {
    const receipt = {
      status: 'accepted',
      sessionId,
      inputId: 'input-1',
      inputSeq: 1,
      disposition: 'queued',
      commandReceiptId: 'receipt-1',
      eventCursor: 'opaque-cursor'
    };
    expect(sessionSubmissionAcceptedSchema.parse(receipt).runId).toBeUndefined();
    expect(
      sessionSubmissionAcceptedSchema.safeParse({ ...receipt, status: 'duplicate' }).success
    ).toBe(false);
    expect(
      sessionSubmissionAcceptedSchema.safeParse({ ...receipt, commandReceiptId: '' }).success
    ).toBe(false);
  });

  it('recovery distinguishes pending, known refusal and an absent receipt', () => {
    for (const status of ['accepted', 'pending', 'not_accepted', 'not_found'])
      expect(sessionSubmissionStatusSchema.parse({ status }).status).toBe(status);
    expect(sessionSubmissionStatusSchema.safeParse({ status: 'maybe' }).success).toBe(false);
  });

  it('draft credentials require both the server token and real expiry', () => {
    expect(
      sessionDraftResponseSchema.parse({
        draftId: 'draft-1',
        submissionToken: token,
        expiresAt: '2026-09-30T10:00:00Z'
      }).submissionToken
    ).toBe(token);
    expect(sessionDraftResponseSchema.safeParse({ draftId: 'draft-1' }).success).toBe(false);
  });
});

describe('Session event and item contracts', () => {
  it('uses a bigint-safe sequence and causal authority references', () => {
    expect(
      sessionEventSchema.parse({
        ...event,
        seq: '9007199254740993',
        cause: { runId: 'run-1', callId: 'call-1' }
      }).seq
    ).toBe('9007199254740993');
    expect(sessionEventSchema.safeParse({ ...event, seq: -1 }).success).toBe(false);
    expect(sessionEventSchema.safeParse({ type: 'message.committed', payload: {} }).success).toBe(
      false
    );
    expect(sessionEventSchema.safeParse({ ...event, source: undefined }).success).toBe(false);
  });

  it('supports extension facts without inventing a new product mode or item identity', () => {
    for (const type of [
      'input.accepted',
      'call.updated',
      'skill.applied',
      'plugin.bound',
      'surface.published',
      'artifact.committed',
      'control.acknowledged',
      'goal.updated',
      'delivery.completed'
    ])
      expect(sessionEventSchema.parse({ ...event, type }).type).toBe(type);
    expect(sessionItemKindSchema.parse('agent_message')).toBe('agent_message');
    expect(sessionItemKindSchema.safeParse('assistant_message').success).toBe(false);
  });

  it('keeps transient previews separate and bounds identity, epochs and deltas', () => {
    const frame = {
      sessionId,
      runId: 'run-1',
      itemId: 'message-1',
      attemptId: 'attempt-1',
      streamEpoch: 'epoch-1',
      chunkIndex: 0,
      delta: '片段'
    };
    expect(sessionStreamEnvelopeSchema.parse({ kind: 'preview', frame }).kind).toBe('preview');
    const thinking = {
      ...frame,
      itemId: 'model-thinking:run-1:attempt-1',
      anchorItemId: 'call:model',
      modelThinking: true
    };
    expect(sessionPreviewFrameSchema.safeParse(thinking).success).toBe(false);
    expect(sessionPreviewFrameSchema.safeParse({ ...thinking, delta: '' }).success).toBe(true);
    expect(sessionPreviewFrameSchema.safeParse({ ...frame, streamEpoch: '' }).success).toBe(false);
    expect(sessionPreviewFrameSchema.safeParse({ ...frame, chunkIndex: -1 }).success).toBe(false);
    expect(sessionPreviewFrameSchema.safeParse({ ...frame, delta: 'x'.repeat(8193) }).success).toBe(
      false
    );
    expect(sessionStreamEnvelopeSchema.safeParse({ kind: 'mystery', frame }).success).toBe(false);
  });

  it('requires the visibility-bound stream cursor and preserves resync meaning', () => {
    expect(
      sessionStreamEnvelopeSchema.parse({
        kind: 'events',
        page: {
          events: [event],
          cursor: 'new',
          previousCursor: 'old',
          resyncRequired: false,
          policyRevision: 1
        }
      }).kind
    ).toBe('events');
    expect(
      sessionStreamEnvelopeSchema.parse({
        kind: 'resync_required',
        reason: 'policy_changed',
        policyRevision: 2
      }).kind
    ).toBe('resync_required');
    expect(
      sessionStreamEnvelopeSchema.safeParse({
        kind: 'events',
        page: { events: [event], cursor: '', resyncRequired: false, policyRevision: 1 }
      }).success
    ).toBe(false);
  });
});

describe('Session snapshot and control contracts', () => {
  it('snapshot metadata is a projection watermark, not another conversation store', () => {
    const snapshot = {
      sessionId,
      title: '纪要',
      lifecycle: 'open',
      revision: 2,
      policyRevision: 1,
      stopEpoch: 0,
      throughCursor: 'cursor-7'
    };
    expect(sessionSnapshotMetaSchema.parse(snapshot).throughCursor).toBe('cursor-7');
    expect(sessionSnapshotMetaSchema.safeParse({ ...snapshot, activities: [] }).success).toBe(
      false
    );
    expect(sessionSnapshotMetaSchema.safeParse({ ...snapshot, throughCursor: '' }).success).toBe(
      false
    );
  });

  it('controls require the precise control revision and refuse unknown actions', () => {
    const control = { controlToken: token, action: 'stop', expectedControlRevision: 2 };
    expect(sessionControlRequestSchema.parse(control).action).toBe('stop');
    expect(sessionControlRequestSchema.safeParse({ ...control, action: 'restart' }).success).toBe(
      false
    );
    expect(sessionControlRequestSchema.safeParse({ ...control, controlToken: '' }).success).toBe(
      false
    );
    expect(
      sessionControlRequestSchema.safeParse({
        controlToken: token,
        action: 'stop',
        expectedRevision: 2
      }).success
    ).toBe(false);
  });

  it('acknowledgement is acceptance, not proof of convergence', () => {
    expect(
      sessionControlAckSchema.parse({
        action: 'stop',
        outcome: 'accepted',
        stopEpoch: 2,
        commandReceiptId: 'receipt-1'
      }).outcome
    ).toBe('accepted');
    expect(
      sessionControlAckSchema.safeParse({ action: 'stop', outcome: 'converged' }).success
    ).toBe(false);
  });
});

it('refuses retired application selections and caller-supplied execution facts', () => {
  const selection = {
    installationId: '01994e60-0000-7000-8000-000000000002',
    revisionId: '01994e60-0000-7000-8000-000000000003',
    capabilityIds: ['01994e60-0000-7000-8000-000000000004']
  };
  const input = {
    submissionToken: token,
    kind: 'advance',
    text: 'Use my app',
    applications: [selection]
  };
  expect(sessionSubmissionRequestSchema.safeParse(input).success).toBe(false);
  expect(
    sessionSubmissionRequestSchema.safeParse({
      ...input,
      applications: [{ ...selection, controlRevision: 99, ownerId: 'foreign' }]
    }).success
  ).toBe(false);
});

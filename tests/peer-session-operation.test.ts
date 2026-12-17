import { peerSessionComposerSchema, PeerSessionScopeSchema } from '@keeco/contracts';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  peerSessionOperation,
  type PeerSessionRequest
} from '../packages/connections/src/peer-sessions.js';

const request = (callId: string, decision = 'approved'): PeerSessionRequest => ({
  version: 1,
  pairingId: newEntityId(),
  grantId: newEntityId(),
  targetDeviceId: newEntityId(),
  sessionId: newEntityId(),
  method: 'POST',
  path: `/api/v1/genui/runs/${newEntityId()}/permissions/${callId}`,
  query: {},
  body: { requestDigest: 'a'.repeat(64), decision }
});

it('accepts composer drafts only for the authorized remote conversation', () => {
  const draft = { ...request('unused'), path: '/api/v1/session-drafts' };
  for (const body of [undefined, {}, { sessionId: draft.sessionId }]) {
    expect(peerSessionOperation({ ...draft, body })).toBe('input.submit');
  }
  for (const body of [
    { sessionId: newEntityId() },
    { debugAgentId: newEntityId() },
    { sessionId: draft.sessionId, modelId: newEntityId() },
    'invalid'
  ]) {
    expect(() => peerSessionOperation({ ...draft, body })).toThrow();
  }
});

it('limits model and task choices to owner input without widening tool or approval access', () => {
  const grant = { ...request('unused'), path: '/api/v1/session-inputs' };
  const owner = { ...grant, grantId: grant.pairingId };
  const input = {
    sessionId: grant.sessionId,
    submissionToken: newEntityId(),
    kind: 'advance',
    text: 'Hello'
  };
  expect(peerSessionOperation({ ...grant, body: input })).toBe('input.submit');
  for (const taskMode of ['ask', 'plan', 'execute']) {
    for (const kind of ['advance', 'queue']) {
      const body = { ...input, kind, modelId: 'model', executionOptions: { taskMode } };
      expect(peerSessionOperation({ ...owner, body })).toBe('input.submit');
    }
  }
  for (const options of [{ modelId: 'model' }, { executionOptions: { taskMode: 'plan' } }]) {
    const body = { ...input, ...options };
    expect(() => peerSessionOperation({ ...grant, body })).toThrow();
    expect(() =>
      peerSessionOperation({
        ...owner,
        body: { ...body, kind: 'steer', targetRunId: newEntityId() }
      })
    ).toThrow();
  }
  for (const invalid of [
    { modelId: ' ' },
    { modelId: 'a'.repeat(201) },
    { executionOptions: { taskMode: 'unknown' } },
    { executionOptions: { taskMode: 'ask', approvalMode: 'never' } },
    { executionOptions: { initialTools: ['files.read'] } },
    { projectId: newEntityId() }
  ])
    expect(() => peerSessionOperation({ ...owner, body: { ...input, ...invalid } })).toThrow();
});

it('allows only bounded model summaries with an unambiguous catalog selection', () => {
  const first = { modelId: 'model', modelCatalogId: newEntityId(), contextLength: null };
  const second = { ...first, modelCatalogId: newEntityId() };
  const composer = { models: [first, second], defaultModelId: second.modelCatalogId };
  expect(peerSessionComposerSchema.parse(composer)).toEqual(composer);
  for (const body of [
    { ...composer, defaultModelId: first.modelId },
    { models: [first, first] },
    { models: [{ ...first, apiKey: 'must never cross' }] },
    { models: Array.from({ length: 65 }, () => ({ modelId: newEntityId() })) }
  ])
    expect(peerSessionComposerSchema.safeParse(body).success).toBe(false);
});

it('reads the shared conversation timeline without broadening remote query access', () => {
  const items = { ...request('unused'), method: 'GET' as const, body: undefined };
  items.path = `/api/v1/sessions/${items.sessionId}/items`;
  expect(peerSessionOperation({ ...items, query: { conversation: '1', limit: '100' } })).toBe(
    'read'
  );
  for (const query of [{ conversation: 'all' }, { conversation: '1', other: '1' }]) {
    expect(() => peerSessionOperation({ ...items, query })).toThrow();
  }
  expect(() =>
    peerSessionOperation({
      ...items,
      path: items.path.replace('/items', '/events'),
      query: { conversation: '1' }
    })
  ).toThrow();
});

it('accepts protocol tool-call IDs without treating them as KeeCo entity IDs', () => {
  for (const id of ['call_e1c5085a347d46a7b4d80d84', 'toolu_01ABC123', newEntityId()]) {
    expect(peerSessionOperation(request(id))).toBe('approval.respond');
  }
});

it('reads context statistics only for the granted remote session', () => {
  const input = { ...request('unused'), method: 'GET' as const, body: undefined };
  input.path = `/api/v1/sessions/${input.sessionId}/context-statistics`;
  expect(peerSessionOperation(input)).toBe('read');
  expect(() =>
    peerSessionOperation({
      ...input,
      path: `/api/v1/sessions/${newEntityId()}/context-statistics`
    })
  ).toThrow();
  expect(() => peerSessionOperation({ ...input, method: 'POST' })).toThrow();
});

it('keeps approval paths bounded and disallows persistent permission escalation', () => {
  for (const id of ['', '../other', 'call/a', '%2e%2e', 'call?a=b', 'x'.repeat(201)]) {
    expect(() => peerSessionOperation(request(id))).toThrow();
  }
  expect(() => peerSessionOperation(request('call_abc', 'remember'))).toThrow();
  const noDigest = request('call_abc');
  noDigest.body = { decision: 'approved' };
  expect(() => peerSessionOperation(noDigest)).toThrow();
});

it('requires input permission before adding attachment permission', () => {
  const sessionIds = [newEntityId()];
  expect(
    PeerSessionScopeSchema.safeParse({ sessionIds, actions: ['read', 'attachment.submit'] }).success
  ).toBe(false);
  expect(
    PeerSessionScopeSchema.safeParse({
      sessionIds,
      actions: ['read', 'input.submit', 'attachment.submit']
    }).success
  ).toBe(true);
});

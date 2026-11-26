import { PeerSessionScopeSchema } from '@keeco/contracts';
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

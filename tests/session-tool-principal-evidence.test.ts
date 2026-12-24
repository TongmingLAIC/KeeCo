import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  AgentRunService,
  InMemoryRunStore,
  buildExecutionBinding,
  type ExecutionPrincipal,
  type RunRecord
} from '@keeco/agent-runtime';
import { createAgentRunSessionExecutionPort } from '@keeco/execution-plane';
import { sessionToolContext } from '../packages/plugins/src/modules/tool-context.js';

it('preserves original authenticated Run evidence in the Session tool actor', () => {
  const principal: ExecutionPrincipal = {
    tenantId: newEntityId(),
    workspaceId: 'personal',
    subject: { kind: 'user', id: newEntityId() },
    source: 'trusted-local',
    delegatedBy: null,
    localOwnerAuthentication: {
      kind: 'local-owner',
      ownerId: newEntityId(),
      deviceId: newEntityId(),
      proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: new Date().toISOString() }
    }
  };
  const run = {
    id: newEntityId(),
    workspaceId: principal.workspaceId,
    input: {
      principal,
      sessionContext: { sessionId: newEntityId(), sourceInputSeq: 1 }
    },
    binding: null
  } as unknown as RunRecord;
  expect(
    sessionToolContext(run, { callId: 'original-call' }).actor.authorityCeiling
      .localOwnerAuthentication
  ).toBe(principal.localOwnerAuthentication);
});
it('does not invent authentication for a Run that does not carry it', () => {
  const run = {
    id: newEntityId(),
    workspaceId: 'personal',
    input: {
      principal: { tenantId: newEntityId(), subject: { kind: 'user', id: newEntityId() } },
      sessionContext: { sessionId: newEntityId(), sourceInputSeq: 1 }
    },
    binding: null
  } as unknown as RunRecord;
  const ceiling = sessionToolContext(run, { callId: 'original-call' }).actor.authorityCeiling;
  expect(ceiling).not.toHaveProperty('localOwnerAuthentication');
  expect(ceiling).not.toHaveProperty('accountAuthentication');
  expect(ceiling).not.toHaveProperty('peerAccess');
});
it.each(['account-session', 'device-resource', 'peer-device'] as const)(
  'preserves the original %s proof without replacing it with local identity',
  (kind) => {
    const accountId = newEntityId();
    const accountAuthentication: ExecutionPrincipal['accountAuthentication'] =
      kind === 'device-resource'
        ? { kind, accountId, deviceId: newEntityId(), generation: 1 }
        : { kind: 'account-session', accountId, sessionId: newEntityId() };
    const principal: ExecutionPrincipal = {
      tenantId: newEntityId(),
      workspaceId: 'personal',
      subject: { kind: 'user', id: accountId },
      source:
        kind === 'peer-device'
          ? 'peer-device'
          : kind === 'device-resource'
            ? 'http-device'
            : 'http-session',
      delegatedBy: null,
      accountAuthentication,
      ...(kind === 'peer-device'
        ? {
            peerAccess: {
              pairingId: newEntityId(),
              grantId: newEntityId(),
              deviceId: newEntityId(),
              sessionId: newEntityId(),
              revision: 1
            }
          }
        : {})
    };
    const run = {
      id: newEntityId(),
      workspaceId: principal.workspaceId,
      input: {
        principal,
        sessionContext: { sessionId: newEntityId(), sourceInputSeq: 1 }
      },
      binding: null
    } as unknown as RunRecord;
    const ceiling = sessionToolContext(run, { callId: 'original-call' }).actor.authorityCeiling;
    expect(ceiling).toMatchObject({
      accountAuthentication,
      ...(principal.peerAccess ? { peerAccess: principal.peerAccess } : {})
    });
    expect(ceiling.accountAuthentication).toBe(accountAuthentication);
    expect(ceiling.peerAccess).toBe(principal.peerAccess);
    expect(ceiling).not.toHaveProperty('localOwnerAuthentication');
  }
);

it('the original Session preflight preserves peer-device source and its exact evidence', async () => {
  const principal: ExecutionPrincipal = {
    tenantId: newEntityId(),
    workspaceId: 'personal',
    subject: { kind: 'user', id: newEntityId() },
    source: 'peer-device',
    delegatedBy: null,
    peerAccess: {
      pairingId: newEntityId(),
      grantId: newEntityId(),
      deviceId: newEntityId(),
      sessionId: newEntityId(),
      revision: 1
    }
  };
  const binding = buildExecutionBinding({
    principal,
    agent: null,
    model: null,
    tools: [],
    skills: [],
    budget: { maxCalls: 5, maxAttemptsPerCall: 1, runDeadlineMs: 60000 },
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
    compilerVersion: 'execution-binding-compiler/v1'
  });
  const run = {
    id: newEntityId(),
    workspaceId: principal.workspaceId,
    input: {
      principal,
      sessionContext: { sessionId: newEntityId(), sourceInputSeq: 1 }
    },
    binding
  } as unknown as RunRecord;
  const ledger = new InMemoryRunStore();
  let observed: ExecutionPrincipal | null | undefined;
  const runs = new AgentRunService({
    store: ledger,
    targets: [],
    authority: 'isolated',
    scope: principal,
    workerId: 'isolated',
    resolver: {
      async resolveForSubmission(input) {
        observed = input.principal;
        return { ok: true, binding };
      }
    }
  });
  const execution = createAgentRunSessionExecutionPort({
    recordedResults: recordedResultFacts,
    runs,
    runStore: ledger,
    workspaceId: principal.workspaceId,
    nativeTools: []
  });
  const result = await execution.preflight({
    idempotencyKey: 'proof-path',
    prompt: 'proof-path',
    actor: sessionToolContext(run, { callId: 'original-call' }).actor,
    plugins: []
  });
  expect(result.ok).toBe(true);
  expect(observed).toEqual(principal);
});

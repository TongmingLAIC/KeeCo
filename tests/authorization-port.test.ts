import { describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import type { AuthorizationRequest, Decision, Obligation, Principal } from '@keeco/contracts';
import {
  AuthorizationPortService,
  DELEGATION_RESOURCE_TYPE,
  type ResourceEvaluator
} from '@keeco/identity';

/**
 * 统一授权端口（2026-10-30 设计 §4.2）行为测试：固定判定顺序、缺失
 * 即拒绝、评估器注册/卸载/重复注册、agent-run 委托交集（义务合并与
 * 最早有效期）。审计只验证端口自带的有界缓冲语义——这里没有接持久
 * auditSink，也不声称有；持久审计属后续任务。
 */

const scope = { tenantId: 'tenant-1', userId: 'user-1' };

const accountPrincipal: Principal = {
  kind: 'account',
  accountId: 'account-1',
  scope,
  proof: { kind: 'session', sessionId: 'session-1' }
};

const initiatorPrincipal: Principal = {
  kind: 'account',
  accountId: 'account-initiator',
  scope,
  proof: { kind: 'session', sessionId: 'session-2' }
};

const runPrincipal: Principal = {
  kind: 'agent-run',
  runId: 'run-1',
  delegationId: 'delegation-1',
  initiator: initiatorPrincipal,
  scope
};

function allowDecision(
  extra: {
    policyVersion?: string;
    expiresAt?: string | null;
    obligations?: readonly Obligation[];
  } = {}
): Extract<Decision, { effect: 'allow' }> {
  return {
    effect: 'allow',
    decisionId: newEntityId(),
    policyVersion: extra.policyVersion ?? 'policy-a',
    expiresAt: extra.expiresAt ?? null,
    obligations: extra.obligations ? [...extra.obligations] : [{ kind: 'audit' }]
  };
}

function evaluatorOf(
  evaluate: (request: AuthorizationRequest) => Promise<Decision>,
  authority: 'account' | 'device' = 'account'
): ResourceEvaluator {
  return { authority, evaluate };
}

function portOf(authority: 'account' | 'device' = 'account'): AuthorizationPortService {
  return new AuthorizationPortService(new Context(), { hostAuthority: authority });
}

const requestOf = (extra: Partial<AuthorizationRequest> = {}): AuthorizationRequest => ({
  principal: accountPrincipal,
  action: 'connection.update',
  resource: { type: 'connections.connection', id: 'conn-1', scope },
  ...extra
});

describe('authorization evidence admission', () => {
  it('refuses a sensitive evaluator allow without evidence, including caller-injected evidence', async () => {
    const port = portOf();
    port.evaluator('connections.connection', {
      ...evaluatorOf(async () => allowDecision()),
      evidenceRequired: true
    } as ResourceEvaluator);
    const request = {
      ...requestOf(),
      evidence: { schemaVersion: 1, policyVersion: 'caller-controlled' }
    };
    expect((await port.authorize(request)).effect).not.toBe('allow');
  });

  it('does not accept evidence-backed allows without a durable audit writer', async () => {
    const port = portOf();
    port.evaluator('connections.connection', {
      ...evaluatorOf(async () => allowDecision()),
      evidenceRequired: true
    } as ResourceEvaluator);
    expect((await port.authorize(requestOf())).effect).not.toBe('allow');
  });
});

describe('unified authorization port (§4.2) — evaluator registry', () => {
  it('returns unavailable/no_evaluator when no evaluator covers the resource type', async () => {
    const port = portOf();
    const decision = await port.authorize(requestOf());
    expect(decision).toMatchObject({ effect: 'unavailable', reason: 'no_evaluator' });
    // 拒绝同样入审计缓冲：reason 保留。
    const [entry] = port.auditLog();
    expect(entry).toMatchObject({ effect: 'unavailable', reason: 'no_evaluator' });
  });

  it('refuses evaluators owned by another authority (remote_authority)', async () => {
    const port = portOf('account');
    port.evaluator(
      'connections.connection',
      evaluatorOf(async () => allowDecision(), 'device')
    );
    const decision = await port.authorize(requestOf());
    expect(decision).toMatchObject({ effect: 'unavailable', reason: 'remote_authority' });
  });

  it('re-numbers decisionIds and passes obligations through for direct principals', async () => {
    const port = portOf();
    const inner = allowDecision({
      obligations: [{ kind: 'audit' }, { kind: 'enterprise-cache', tenantId: 'tenant-1' }]
    });
    port.evaluator(
      'connections.connection',
      evaluatorOf(async () => inner)
    );
    const decision = await port.authorize(requestOf());
    expect(decision.effect).toBe('allow');
    if (decision.effect !== 'allow') return;
    expect(decision.decisionId).not.toBe(inner.decisionId);
    expect(decision.obligations).toEqual(inner.obligations);
    expect(decision.policyVersion).toBe('policy-a');
    // allow 的审计条目不携带 reason。
    const [entry] = port.auditLog();
    expect(entry).toMatchObject({ effect: 'allow', reason: null });
  });

  it('keeps the deny reason in the audit ring and the decision', async () => {
    const port = portOf();
    port.evaluator(
      'connections.connection',
      evaluatorOf(async () => ({
        effect: 'deny',
        decisionId: newEntityId(),
        reason: 'connection_not_owner'
      }))
    );
    const decision = await port.authorize(requestOf());
    expect(decision).toMatchObject({ effect: 'deny', reason: 'connection_not_owner' });
    const [entry] = port.auditLog();
    expect(entry).toMatchObject({ effect: 'deny', reason: 'connection_not_owner' });
  });

  it('reports authority_offline when the evaluator itself throws', async () => {
    const port = portOf();
    port.evaluator(
      'connections.connection',
      evaluatorOf(async () => {
        throw new Error('directory down');
      })
    );
    const decision = await port.authorize(requestOf());
    expect(decision).toMatchObject({ effect: 'unavailable', reason: 'authority_offline' });
  });

  it('rejects duplicate registration for the same resource type and keeps the original', async () => {
    const port = portOf();
    const first = evaluatorOf(async () => allowDecision());
    const dispose = port.evaluator('connections.connection', first);
    expect(() =>
      port.evaluator(
        'connections.connection',
        evaluatorOf(async () => allowDecision())
      )
    ).toThrow('授权评估器冲突');
    // 原评估器仍然生效。
    expect(await port.authorize(requestOf())).toMatchObject({ effect: 'allow' });
    dispose();
    expect(await port.authorize(requestOf())).toMatchObject({
      effect: 'unavailable',
      reason: 'no_evaluator'
    });
  });

  it('retracts the evaluator on dispose and allows a fresh registration afterwards', async () => {
    const port = portOf();
    const dispose = port.evaluator(
      'connections.connection',
      evaluatorOf(async () => allowDecision())
    );
    expect(port.evaluatorTypes()).toContain('connections.connection');
    dispose();
    expect(port.evaluatorTypes()).not.toContain('connections.connection');
    expect(await port.authorize(requestOf())).toMatchObject({
      effect: 'unavailable',
      reason: 'no_evaluator'
    });
    // 卸载后重新注册可用（Fiber 重载等价路径）。
    port.evaluator(
      'connections.connection',
      evaluatorOf(async () => allowDecision())
    );
    expect(await port.authorize(requestOf())).toMatchObject({ effect: 'allow' });
  });

  it('ignores a stale disposer after another evaluator took the slot', async () => {
    const port = portOf();
    const stale = port.evaluator(
      'connections.connection',
      evaluatorOf(async () => allowDecision())
    );
    stale();
    port.evaluator(
      'connections.connection',
      evaluatorOf(async () => allowDecision())
    );
    // 迟到的旧 disposer 不应撤掉新评估器。
    stale();
    expect(await port.authorize(requestOf())).toMatchObject({ effect: 'allow' });
  });
});

describe('unified authorization port (§4.2) — agent-run delegation intersection', () => {
  const runRequest = requestOf({ principal: runPrincipal });

  function delegationEvaluator(decision: Decision, authority: 'account' | 'device' = 'account') {
    return evaluatorOf(
      vi.fn(async () => decision),
      authority
    );
  }

  it('refuses agent-run without a delegation evaluator, without calling the resource evaluator', async () => {
    const port = portOf();
    const resource = evaluatorOf(vi.fn(async () => allowDecision()));
    port.evaluator('connections.connection', resource);
    const decision = await port.authorize(runRequest);
    expect(decision).toMatchObject({ effect: 'unavailable', reason: 'no_evaluator' });
    expect(resource.evaluate).not.toHaveBeenCalled();
  });

  it('refuses agent-run when the delegation evaluator belongs to another authority', async () => {
    const port = portOf();
    const resource = evaluatorOf(vi.fn(async () => allowDecision()));
    port.evaluator('connections.connection', resource);
    port.evaluator(DELEGATION_RESOURCE_TYPE, delegationEvaluator(allowDecision(), 'device'));
    const decision = await port.authorize(runRequest);
    expect(decision).toMatchObject({ effect: 'unavailable', reason: 'remote_authority' });
    expect(resource.evaluate).not.toHaveBeenCalled();
  });

  it('passes the delegation denial through and leaves the resource evaluator untouched', async () => {
    const port = portOf();
    const resource = evaluatorOf(vi.fn(async () => allowDecision()));
    port.evaluator('connections.connection', resource);
    const delegated = delegationEvaluator({
      effect: 'deny',
      decisionId: newEntityId(),
      reason: 'delegation_revoked'
    });
    port.evaluator(DELEGATION_RESOURCE_TYPE, delegated);
    const decision = await port.authorize(runRequest);
    expect(decision).toMatchObject({ effect: 'deny', reason: 'delegation_revoked' });
    expect(delegated.evaluate).toHaveBeenCalledTimes(1);
    expect(resource.evaluate).not.toHaveBeenCalled();
  });

  it('denies when the initiator itself is not allowed on the resource', async () => {
    const port = portOf();
    const resource = evaluatorOf(
      vi.fn(async (request: AuthorizationRequest): Promise<Decision> => {
        // 发起人以自身身份判定，不是以 run 身份。
        expect(request.principal.kind).toBe('account');
        return { effect: 'deny', decisionId: newEntityId(), reason: 'connection_not_owner' };
      })
    );
    port.evaluator('connections.connection', resource);
    port.evaluator(DELEGATION_RESOURCE_TYPE, delegationEvaluator(allowDecision()));
    const decision = await port.authorize(runRequest);
    expect(decision).toMatchObject({ effect: 'deny', reason: 'connection_not_owner' });
  });

  it('intersects two allows: obligations merged and deduped, earliest expiry wins', async () => {
    const port = portOf();
    const soon = new Date(Date.now() + 60_000).toISOString();
    const later = new Date(Date.now() + 600_000).toISOString();
    port.evaluator(
      'connections.connection',
      evaluatorOf(async () =>
        allowDecision({
          policyVersion: 'resource-v2',
          expiresAt: later,
          obligations: [{ kind: 'audit' }, { kind: 'egress-check', dataClasses: ['personal-read'] }]
        })
      )
    );
    port.evaluator(
      DELEGATION_RESOURCE_TYPE,
      delegationEvaluator(
        allowDecision({
          policyVersion: 'delegation-v1',
          expiresAt: soon,
          obligations: [{ kind: 'audit' }, { kind: 'budget', fundingSourceId: 'fs-1' }]
        })
      )
    );
    const decision = await port.authorize(runRequest);
    expect(decision.effect).toBe('allow');
    if (decision.effect !== 'allow') return;
    // 义务并集去重（audit 只出现一次），最早有效期生效。
    expect(decision.obligations).toHaveLength(3);
    expect(decision.obligations).toEqual(
      expect.arrayContaining([
        { kind: 'audit' },
        { kind: 'egress-check', dataClasses: ['personal-read'] },
        { kind: 'budget', fundingSourceId: 'fs-1' }
      ])
    );
    expect(decision.expiresAt).toBe(soon);
    // 策略版本不同：拼接表达两份策略共同生效。
    expect(decision.policyVersion).toBe('delegation-v1+resource-v2');
  });

  it('keeps a single policyVersion when both sides agree', async () => {
    const port = portOf();
    port.evaluator(
      'connections.connection',
      evaluatorOf(async () => allowDecision({ policyVersion: 'same-v1' }))
    );
    port.evaluator(
      DELEGATION_RESOURCE_TYPE,
      delegationEvaluator(allowDecision({ policyVersion: 'same-v1' }))
    );
    const decision = await port.authorize(runRequest);
    expect(decision).toMatchObject({ effect: 'allow', policyVersion: 'same-v1' });
  });

  it('reports authority_offline when the resource evaluator throws mid-intersection', async () => {
    const port = portOf();
    port.evaluator(
      'connections.connection',
      evaluatorOf(async () => {
        throw new Error('directory down');
      })
    );
    port.evaluator(DELEGATION_RESOURCE_TYPE, delegationEvaluator(allowDecision()));
    const decision = await port.authorize(runRequest);
    expect(decision).toMatchObject({ effect: 'unavailable', reason: 'authority_offline' });
  });
});

it.each(['resource', 'delegation'] as const)(
  'refuses an in-flight %s evaluation after its registration is replaced',
  async (kind) => {
    const port = portOf();
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const resource = port.evaluator(
      'connections.connection',
      evaluatorOf(async () => {
        if (kind === 'resource') {
          started();
          await gate;
        }
        return allowDecision();
      })
    );
    const delegation = port.evaluator(
      DELEGATION_RESOURCE_TYPE,
      evaluatorOf(async () => {
        if (kind === 'delegation') {
          started();
          await gate;
        }
        return allowDecision();
      })
    );
    const pending = port.authorize({ ...requestOf(), principal: runPrincipal });
    await entered;
    (kind === 'resource' ? resource : delegation)();
    port.evaluator(
      kind === 'resource' ? 'connections.connection' : DELEGATION_RESOURCE_TYPE,
      evaluatorOf(async () => allowDecision())
    );
    release();
    expect(await pending).toMatchObject({ effect: 'unavailable', reason: 'no_evaluator' });
  }
);

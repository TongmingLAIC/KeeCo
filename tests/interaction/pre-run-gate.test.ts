import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { RunRecord, RunStore, ExecutionBinding } from '@keeco/agent-runtime';
import type { BrowserPreRunFacts, PreRunCheckResult } from '@keeco/browser-use';
import { preRunOpenError, verifyBrowserPreRun } from '@keeco/browser-use';
import type { ToolInvoke } from '@keeco/plugins/browser';
import {
  ActiveBrowserResources,
  createBrowserToolInvoker,
  createLedgerPreRunFacts,
  type InteractionIdentityDirectory
} from '../../apps/api/src/interaction-compose.js';

/**
 * WP13 step 2 运行前校验 — the pre-TASK gate at browser.open: node
 * liveness, run authority (a dead login requests takeover, never silent
 * continuation) and budget/deadline headroom, over the same ledger faces the
 * authority source reads. A failed check is a synchronous, model-visible
 * refusal: the tool is never invoked, no resource row exists, nothing is
 * quarantined — 不越权续跑，不伪报后台执行.
 */

/** In-memory account directory with DISTINCT account/user id spaces. */
function fakeAccountDirectory(world: {
  accounts?: Record<string, { userId: string; tenantId: string }>;
  users?: Record<string, string>;
  proofs?: Array<{ accountId: string; sessionId: string }>;
}): InteractionIdentityDirectory {
  const accounts = world.accounts ?? {};
  const users = world.users ?? {};
  const proofs = new Set(
    (world.proofs ?? []).map((proof) => `${proof.accountId}:${proof.sessionId}`)
  );
  return {
    kind: 'account',
    async subjectOfAuthentication(auth) {
      return proofs.has(`${auth.accountId}:${auth.sessionId}`) && accounts[auth.accountId]
        ? auth.accountId
        : null;
    },
    async subjectOfUser(userId) {
      const accountId = users[userId];
      return accountId && accounts[accountId] ? accountId : null;
    },
    async ownerContextOfSubject(accountId) {
      return accounts[accountId] ?? null;
    }
  };
}

const principalOf = (userId: string) => ({
  tenantId: 'tenant-a',
  workspaceId: 'workspace-a',
  subject: { kind: 'user' as const, id: userId },
  source: 'http-session' as const,
  delegatedBy: null
});

const sessionContext = {
  sessionId: 's1',
  policyRevision: 1,
  digest: 'd',
  sourceInputSeq: 1,
  sections: []
} as NonNullable<RunRecord['input']['sessionContext']>;

/** Minimal RunRecord fixture — only the fields the adapters read are varied. */
function runRecord(overrides: {
  status?: RunRecord['status'];
  principal?: RunRecord['input']['principal'];
  sessionContext?: RunRecord['input']['sessionContext'];
  budget?: RunRecord['budget'];
  usage?: RunRecord['usage'];
}): RunRecord {
  return {
    id: newEntityId(),
    tenantId: 'tenant-a',
    workspaceId: 'workspace-a',
    idempotencyKey: 'key',
    idempotencyDigest: 'digest',
    binding: { bindingId: 'binding-1' } as ExecutionBinding,
    authority: 'harness',
    status: overrides.status ?? 'running',
    input: {
      ...(overrides.principal === undefined ? {} : { principal: overrides.principal }),
      ...(overrides.sessionContext === undefined
        ? {}
        : { sessionContext: overrides.sessionContext }),
      prompt: 'browse',
      tools: []
    },
    output: null,
    failure: null,
    budget: overrides.budget ?? { maxCalls: 10, maxAttemptsPerCall: null, runDeadlineMs: null },
    usage: overrides.usage ?? { callsCreated: 0, attemptsCreated: 0 },
    leaseGeneration: 1,
    barrier: { active: false, reason: null, targetCheckpointId: null },
    driverState: null,
    driverVersion: 0,
    createdAt: new Date(Date.now() - 60_000),
    updatedAt: new Date()
  } as unknown as RunRecord;
}

function storeWith(
  runs: RunRecord[],
  sessionOk = true,
  sessionDenyReason = 'session_authorization_revoked'
) {
  const byId = new Map(runs.map((run) => [run.id, run]));
  const store: Pick<RunStore, 'getRun' | 'revalidateSessionRun'> = {
    getRun: async (runId) => byId.get(runId) ?? null,
    revalidateSessionRun: async () =>
      sessionOk
        ? { ok: true }
        : { ok: false, reason: sessionDenyReason, message: '会话执行授权已失效' }
  };
  return store;
}

/** Directory where legacy user-N resolves to the DISTINCT account acct-N. */
const directoryOf = (userIds: string[]) => {
  const users: Record<string, string> = {};
  const accounts: Record<string, { userId: string; tenantId: string }> = {};
  for (const userId of userIds) {
    const accountId = `acct-${userId}`;
    users[userId] = accountId;
    accounts[accountId] = { userId, tenantId: 'tenant-a' };
  }
  return fakeAccountDirectory({ accounts, users });
};

const LOCAL_NODE = 'node-local';

function ledgerFacts(
  store: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>,
  directory: InteractionIdentityDirectory,
  extra: {
    providerOnline?: () => boolean;
    nodeOnlineRemote?: (nodeId: string) => Promise<boolean>;
  } = {}
) {
  return createLedgerPreRunFacts({
    runStore: store,
    directory,
    localNodeId: LOCAL_NODE,
    providerOnline: extra.providerOnline ?? (() => true),
    ...(extra.nodeOnlineRemote ? { nodeOnlineRemote: extra.nodeOnlineRemote } : {})
  });
}

describe('verifyBrowserPreRun (neutral verifier)', () => {
  const ok: PreRunCheckResult = { ok: true };
  const factsOf = (results: {
    node?: PreRunCheckResult;
    authority?: PreRunCheckResult;
    budget?: PreRunCheckResult;
  }): BrowserPreRunFacts => ({
    nodeOnline: async () => results.node ?? ok,
    runAuthority: async () => results.authority ?? ok,
    runBudget: async () => results.budget ?? ok
  });

  it('all checks green → ok', async () => {
    expect(await verifyBrowserPreRun(factsOf({}), { nodeId: 'n', runId: 'r' })).toEqual({
      ok: true
    });
  });

  it('reports EVERY failed check at once, tagged with its check name', async () => {
    const verdict = await verifyBrowserPreRun(
      factsOf({
        node: {
          ok: false,
          code: 'precondition_node_offline',
          message: 'offline',
          recovery: 'retry'
        },
        budget: {
          ok: false,
          code: 'precondition_budget_exhausted',
          message: 'no calls left',
          recovery: 'reconfigure'
        }
      }),
      { nodeId: 'n', runId: 'r' }
    );
    if (verdict.ok) throw new Error('expected failures');
    expect(verdict.failures.map((failure) => failure.check)).toEqual(['node_online', 'run_budget']);
    expect(verdict.failures[0]?.code).toBe('precondition_node_offline');
  });

  it('a facts method that throws fails closed with the check-specific default', async () => {
    const verdict = await verifyBrowserPreRun(
      {
        nodeOnline: async () => {
          throw new Error('registry down');
        },
        runAuthority: async () => ok,
        runBudget: async () => ok
      },
      { nodeId: 'n', runId: 'r' }
    );
    if (verdict.ok) throw new Error('expected failures');
    expect(verdict.failures).toEqual([
      {
        check: 'node_online',
        ok: false,
        code: 'precondition_node_offline',
        message: 'node liveness check failed',
        recovery: 'retry'
      }
    ]);
  });
});

describe('preRunOpenError', () => {
  it('shapes the refusal like a service open error: first failure leads, the rest ride the message', () => {
    const error = preRunOpenError({
      ok: false,
      failures: [
        {
          check: 'run_authority',
          code: 'precondition_login_expired',
          message: 'login no longer valid',
          recovery: 'takeover'
        },
        {
          check: 'run_budget',
          code: 'precondition_budget_exhausted',
          message: 'no calls left',
          recovery: 'reconfigure'
        }
      ]
    });
    expect(error.opened).toBe(false);
    expect(error.error.code).toBe('precondition_login_expired');
    expect(error.error.recovery).toBe('takeover');
    expect(error.error.message).toContain('login no longer valid');
    expect(error.error.message).toContain('no calls left');
  });
});

describe('createLedgerPreRunFacts (ledger adapter)', () => {
  // -- nodeOnline -------------------------------------------------------------
  it('local node: online with a provider, offline with a precise reconfigure reason', async () => {
    const facts = ledgerFacts(storeWith([]), directoryOf([]), { providerOnline: () => false });
    const offline = await facts.nodeOnline(LOCAL_NODE);
    expect(offline).toEqual({
      ok: false,
      code: 'precondition_node_offline',
      message: '当前进程未组合本机交互提供方。',
      recovery: 'reconfigure'
    });
  });

  it('a remote node without a registry is unknown → reconfigure; with one, offline → retry', async () => {
    const bare = ledgerFacts(storeWith([]), directoryOf([]));
    expect(await bare.nodeOnline('node-remote')).toEqual({
      ok: false,
      code: 'precondition_node_offline',
      message: '未知节点 node-remote：当前未组合本机提供方和远端节点注册表。',
      recovery: 'reconfigure'
    });
    const withRegistry = ledgerFacts(storeWith([]), directoryOf([]), {
      nodeOnlineRemote: async (nodeId) => nodeId === 'node-up'
    });
    expect((await withRegistry.nodeOnline('node-up')).ok).toBe(true);
    const down = await withRegistry.nodeOnline('node-down');
    expect(down).toEqual({
      ok: false,
      code: 'precondition_node_offline',
      message: '节点 node-down 没有活跃的控制会话。',
      recovery: 'retry'
    });
    // A registry that itself throws fails closed (offline), never guesses.
    const flaky = ledgerFacts(storeWith([]), directoryOf([]), {
      nodeOnlineRemote: async () => {
        throw new Error('control plane down');
      }
    });
    expect((await flaky.nodeOnline('node-x')).ok).toBe(false);
  });

  // -- runAuthority ------------------------------------------------------------
  it('a dead, unbound or missing run is precondition_run_dead', async () => {
    const dead = runRecord({ status: 'succeeded', principal: principalOf('u') });
    const unbound = { ...runRecord({ principal: principalOf('u') }), binding: null } as RunRecord;
    const store = storeWith([dead, unbound]);
    const facts = ledgerFacts(store, directoryOf(['u']));
    const expected = {
      ok: false,
      code: 'precondition_run_dead',
      message: '所属任务当前未在运行。',
      recovery: 'reconfigure'
    };
    expect(await facts.runAuthority(dead.id)).toEqual(expected);
    expect(await facts.runAuthority(unbound.id)).toEqual(expected);
    expect(await facts.runAuthority(newEntityId())).toEqual(expected);
  });

  it('a login proof that no longer rechecks IS login expiry → takeover (临时登录失效请求接管)', async () => {
    const accountId = 'acct-live';
    const run = runRecord({
      principal: {
        ...principalOf('user-live'),
        accountAuthentication: { kind: 'account-session', accountId, sessionId: 'sess-1' }
      } as RunRecord['input']['principal']
    });
    // Directory without the proof registered: recheck fails → takeover.
    const stale = ledgerFacts(storeWith([run]), directoryOf(['user-live']));
    expect(await stale.runAuthority(run.id)).toEqual({
      ok: false,
      code: 'precondition_login_expired',
      message: '当前登录已失效，请申请人工接管。',
      recovery: 'takeover'
    });
    // With the proof live the same run passes authority.
    const fresh = ledgerFacts(
      storeWith([run]),
      fakeAccountDirectory({
        accounts: { [accountId]: { userId: 'user-live', tenantId: 'tenant-a' } },
        users: { 'user-live': accountId },
        proofs: [{ accountId, sessionId: 'sess-1' }]
      })
    );
    expect(await fresh.runAuthority(run.id)).toEqual({ ok: true });
  });

  it('an unresolvable legacy principal is authorization_revoked, and a revoked session carries its reason', async () => {
    const orphan = runRecord({ principal: principalOf('user-orphan') });
    const revoked = runRecord({ principal: principalOf('u'), sessionContext });
    const store = storeWith([orphan, revoked], false);
    const facts = ledgerFacts(store, directoryOf(['u']));
    expect(await facts.runAuthority(orphan.id)).toEqual({
      ok: false,
      code: 'precondition_authorization_revoked',
      message: '无法将任务主体解析为权威账号。',
      recovery: 'reconfigure'
    });
    const verdict = await facts.runAuthority(revoked.id);
    expect(verdict).toMatchObject({
      ok: false,
      code: 'precondition_authorization_revoked',
      recovery: 'reconfigure'
    });
    expect(verdict.ok === false && verdict.message).toContain('session_authorization_revoked');

    // 过期委托 (WP13 验收条款): an expired delegation is the same honest
    // refusal, with the ledger's reason riding the message.
    const delegated = runRecord({ principal: principalOf('u'), sessionContext });
    const delegationFacts = ledgerFacts(
      storeWith([delegated], false, 'delegation_authorization_revoked'),
      directoryOf(['u'])
    );
    const delegationVerdict = await delegationFacts.runAuthority(delegated.id);
    expect(delegationVerdict).toMatchObject({
      ok: false,
      code: 'precondition_authorization_revoked',
      recovery: 'reconfigure'
    });
    expect(delegationVerdict.ok === false && delegationVerdict.message).toContain(
      'delegation_authorization_revoked'
    );
  });

  // -- runBudget ---------------------------------------------------------------
  it('budget exhaustion counts created + reserved child calls against maxCalls', async () => {
    const exhausted = runRecord({
      principal: principalOf('u'),
      budget: { maxCalls: 10, maxAttemptsPerCall: null, runDeadlineMs: null },
      usage: { callsCreated: 7, attemptsCreated: 7, childCallsReserved: 3 }
    });
    const oneLeft = runRecord({
      principal: principalOf('u'),
      budget: { maxCalls: 10, maxAttemptsPerCall: null, runDeadlineMs: null },
      usage: { callsCreated: 7, attemptsCreated: 7, childCallsReserved: 2 }
    });
    const unlimited = runRecord({
      principal: principalOf('u'),
      budget: { maxCalls: null, maxAttemptsPerCall: null, runDeadlineMs: null },
      usage: { callsCreated: 999, attemptsCreated: 999, childCallsReserved: 0 }
    });
    const facts = ledgerFacts(storeWith([exhausted, oneLeft, unlimited]), directoryOf(['u']));
    expect(await facts.runBudget(exhausted.id)).toEqual({
      ok: false,
      code: 'precondition_budget_exhausted',
      message: '任务调用次数已用尽（10/10 次）。',
      recovery: 'reconfigure'
    });
    expect(await facts.runBudget(oneLeft.id)).toEqual({ ok: true });
    expect(await facts.runBudget(unlimited.id)).toEqual({ ok: true });
  });

  it('a passed run deadline refuses even with call headroom; the effective deadline is the earlier of run and session budgets', async () => {
    const pastDeadline = runRecord({
      principal: principalOf('u'),
      budget: { maxCalls: null, maxAttemptsPerCall: null, runDeadlineMs: 1_000 },
      usage: { callsCreated: 0, attemptsCreated: 0 }
    });
    const facts = ledgerFacts(storeWith([pastDeadline]), directoryOf(['u']));
    expect(await facts.runBudget(pastDeadline.id)).toEqual({
      ok: false,
      code: 'precondition_deadline_passed',
      message: '任务已超过截止时间。',
      recovery: 'reconfigure'
    });
  });

  it('a missing or non-running run has NO budget verdict — authority owns that failure', async () => {
    const facts = ledgerFacts(storeWith([]), directoryOf([]));
    expect(await facts.runBudget(newEntityId())).toEqual({ ok: true });
    const dead = runRecord({ status: 'failed', principal: principalOf('u') });
    const factsWithDead = ledgerFacts(storeWith([dead]), directoryOf(['u']));
    expect(await factsWithDead.runBudget(dead.id)).toEqual({ ok: true });
  });
});

describe('createBrowserToolInvoker pre-run gate (A24)', () => {
  function invokerWith(facts: BrowserPreRunFacts) {
    const calls: string[] = [];
    const invoke: ToolInvoke = async (id) => {
      calls.push(id);
      if (id === 'browser.open')
        return { opened: true, resourceId: 'res-1', navigation: null, observation: null };
      return { ok: true };
    };
    const active = new ActiveBrowserResources();
    const invoker = createBrowserToolInvoker({
      invoke,
      activeResources: active,
      directory: directoryOf(['user-9']),
      preRun: { facts, nodeId: LOCAL_NODE }
    });
    return { invoker, calls, active };
  }
  const run = runRecord({ principal: principalOf('user-9') });

  it('a failed pre-run refuses browser.open synchronously — tool never invoked, no pointer set', async () => {
    const { invoker, calls, active } = invokerWith({
      nodeOnline: async () => ({
        ok: false,
        code: 'precondition_node_offline',
        message: 'node down',
        recovery: 'retry'
      }),
      runAuthority: async () => ({
        ok: false,
        code: 'precondition_login_expired',
        message: 'login expired',
        recovery: 'takeover'
      }),
      runBudget: async () => ({ ok: true })
    });
    await expect(
      invoker('browser.open', { url: 'https://example.test/' }, run)
    ).rejects.toMatchObject({
      code: 'DISPATCH_REFUSED',
      message: expect.stringContaining('node down (同时: login expired)')
    });
    // The tool layer never ran: no resource, no pointer (不伪报后台执行).
    expect(calls).toEqual([]);
    expect(active.resourceIdFor(run.id)).toBeUndefined();
  });

  it('a green pre-run passes through to the real open', async () => {
    const { invoker, calls, active } = invokerWith({
      nodeOnline: async () => ({ ok: true }),
      runAuthority: async () => ({ ok: true }),
      runBudget: async () => ({ ok: true })
    });
    const result = await invoker('browser.open', {}, run);
    expect((result as { opened: boolean }).opened).toBe(true);
    expect(calls).toEqual(['browser.open']);
    expect(active.resourceIdFor(run.id)).toBe('res-1');
  });

  it('the gate is pre-TASK only: later tool calls do not re-run it (per-call authority owns dispatch)', async () => {
    let gateRuns = 0;
    const { invoker } = invokerWith({
      nodeOnline: async () => {
        gateRuns += 1;
        return { ok: true };
      },
      runAuthority: async () => ({ ok: true }),
      runBudget: async () => ({ ok: true })
    });
    await invoker('browser.open', {}, run);
    await invoker('browser.observe', {}, run);
    await invoker('browser.close', {}, run);
    expect(gateRuns).toBe(1);
  });

  it('without preRun the invoker behaves exactly as before (composition stays optional)', async () => {
    const calls: string[] = [];
    const invoke: ToolInvoke = async (id) => {
      calls.push(id);
      return { opened: true, resourceId: 'res-1', navigation: null, observation: null };
    };
    const invoker = createBrowserToolInvoker({
      invoke,
      activeResources: new ActiveBrowserResources(),
      directory: directoryOf(['user-9'])
    });
    const result = await invoker('browser.open', {}, run);
    expect((result as { opened: boolean }).opened).toBe(true);
    expect(calls).toEqual(['browser.open']);
  });
});

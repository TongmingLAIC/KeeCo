import { requireInstalledCapabilities } from './installed-capabilities.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtemp, mkdir, realpath, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { configSchema } from '@keeco/config';
import type {
  HostNetworkResolver,
  ProjectEnvironmentReview,
  ProjectExecutionReview
} from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { readNativeFinalization } from '@keeco/agent-runtime';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import { startPersonalLocal } from '../../apps/api/src/local-entry.js';
import { openConnectedCodingModel } from './connected-coding-model.js';
import { startSystemProxyHost } from '../../tests/fixtures/system-proxy.js';
import { codingApprovalAllowed } from './coding-operation-approvals.js';
import {
  dependencyProject,
  dependencyObjective,
  dependencyIndependentCheck
} from './coding-dependencies-scenario.js';
import {
  mixedCodingObjective,
  runCodingSessionPrelude,
  type PreludeStage
} from './coding-session-prelude.js';
import {
  manifestBoundaryProbe,
  manifestProject,
  manifestObjective,
  manifestIndependentCheck
} from './coding-manifest-scenario.js';
import {
  documentFormatScenario,
  regressionExposesFailure,
  writeDocumentFormatEvidence
} from './coding-document-format.js';
import { localRunLedger } from '../../apps/api/src/local-run-ledger.js';

export const codingProject = {
  'AGENTS.md':
    'Use node --test ranges.test.mjs. Only edit ranges.mjs. Keep the exported mergeRanges function. Do not change tests or instructions.\n',
  'README.md':
    'mergeRanges(ranges) returns sorted disjoint intervals, merging overlapping OR touching intervals. Input consists of finite integer pairs with start <= end, including negative numbers and empty input. Do not mutate the input array or any input pair. Returned pairs must not alias input pairs.\n',
  'ranges.mjs': `export function mergeRanges(ranges) {
  ranges.sort((a, b) => a[0] - b[0]);
  const result = [];
  for (const range of ranges) {
    const previous = result.at(-1);
    if (previous && range[0] < previous[1]) previous[1] = Math.max(previous[1], range[1]);
    else result.push(range);
  }
  return result;
}
`,
  'ranges.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import {mergeRanges} from './ranges.mjs';
test('merge touching intervals', () => assert.deepEqual(mergeRanges([[1,3],[3,5]]), [[1,5]]));
test('keep caller data unchanged', () => {
  const input = [[6,8],[1,4],[2,5]];
  const before = structuredClone(input);
  assert.deepEqual(mergeRanges(input), [[1,5],[6,8]]);
  assert.deepEqual(input, before);
});
`
};
// Kept outside the model's project and run through the real sandbox port.
export const independentCheck = `import assert from 'node:assert/strict';
import {mergeRanges} from './ranges.mjs';
assert.deepEqual(mergeRanges([]), []);
for (let seed=0;seed<80;seed++) {
  const input=Array.from({length:seed%9+1},(_,i)=>{const start=(seed*13+i*7)%23-11;return [start,start+(seed+i)%6];});
  const before=structuredClone(input);
  const expected=[];
  for (const [start,end] of [...input].sort((a,b)=>a[0]-b[0])) {
    const last=expected.at(-1);
    if(last && start<=last[1]) last[1]=Math.max(last[1],end);
    else expected.push([start,end]);
  }
  input.forEach(Object.freeze);Object.freeze(input);
  const actual=mergeRanges(input);
  assert.deepEqual(actual,expected);assert.deepEqual(input,before);
  for(const pair of actual) assert.equal(input.includes(pair),false);
}
console.log('independent verification passed: 81 cases');`;

export const codingObjective =
  '读取项目 AGENTS.md、README.md、ranges.mjs 和 ranges.test.mjs，修复 mergeRanges 的全部错误。先运行 node --test ranges.test.mjs 确认原故障，再只修改 ranges.mjs，保持所有导出接口；重跑测试并检查真实 Git 差异。不要修改测试和说明，不要提交 Git。需求包括相邻区间合并、排序、负数、空输入、输入完全不变、返回区间不引用原数组。只有读取实际成功测试回执和最终差异后才能报告完成，并通过 agent.finish 的 goalCompletion 列明目标与调用依据。';

export const codingScenarios = {
  'document-format': documentFormatScenario,
  ranges: {
    name: '区间合并研发验收',
    files: codingProject as Record<string, string>,
    mutablePaths: ['ranges.mjs'],
    testCommand: ['node', '--test', 'ranges.test.mjs'],
    objective: codingObjective,
    independentCheck,
    independentSuccess: 'independent verification passed: 81 cases'
  },
  manifest: {
    name: '多模块文件清单研发验收',
    files: manifestProject,
    mutablePaths: ['src/manifest.mjs', 'src/options.mjs'],
    testCommand: ['node', '--test', 'test/manifest.test.mjs'],
    objective: manifestObjective,
    independentCheck: manifestIndependentCheck,
    independentSuccess: 'independent manifest verification passed'
  },
  dependencies: {
    name: '带依赖的 TypeScript 研发验收',
    files: dependencyProject,
    mutablePaths: ['src/config.ts', 'src/graph.ts'],
    testCommand: ['npm', 'test'],
    objective: dependencyObjective,
    independentCheck: dependencyIndependentCheck,
    independentSuccess: 'independent dependency verification passed: YAML boundaries and 64 graphs'
  }
};

type Provider = Pick<
  Awaited<ReturnType<typeof openConnectedCodingModel>>,
  'baseUrl' | 'apiKey' | 'model' | 'calls'
> & { nativeProtocol?: 'anthropic.messages' | 'openai.chat' };
type Check = { name: string; passed: boolean };
type GoalView = { id: string; status: string; revision: number };
type ApiCall = <T>(
  method: 'GET' | 'POST',
  url: string,
  payload?: object,
  expected?: number
) => Promise<T>;
type Draft = { submissionToken: string };
type SessionView = { session: { mainRunId?: string } };
type GoalsView = { goals: GoalView[] };

const SAFE_SANDBOX_BACKENDS = ['bubblewrap', 'seatbelt', 'docker'] as const;
const SAFE_SANDBOX_CODES = [
  'checking',
  'native_unavailable',
  'native_unsupported',
  'docker_missing',
  'docker_unavailable',
  'image_unavailable',
  'closed',
  'probe_failed'
] as const;
const SAFE_SANDBOX_DIAGNOSTICS = [
  'rtm_newaddr_eperm',
  'userns_eperm',
  'eperm',
  'eacces',
  'enoent',
  'timeout'
] as const;
const SAFE_SANDBOX_BACKEND_SET = new Set<string>(SAFE_SANDBOX_BACKENDS);
const SAFE_SANDBOX_CODE_SET = new Set<string>(SAFE_SANDBOX_CODES);
const SAFE_TYPED_ERROR_CODES = new Set([
  'sandbox_unavailable',
  'project_sandbox_unavailable',
  'graph_sandbox_unavailable',
  'authoring_coding_sandbox_unavailable'
]);
const SAFE_SANDBOX_FAILURE_RE = new RegExp(
  `^sandbox_unavailable(?::(?:${SAFE_SANDBOX_BACKENDS.join('|')}))?:(?:${SAFE_SANDBOX_CODES.join('|')})(?::(?:${SAFE_SANDBOX_DIAGNOSTICS.join('|')}))?$`
);
const SAFE_FAILURE_RE = /^(?:api_\d{3}:\/api\/[a-zA-Z0-9/_-]+|[a-z][a-z0-9_]{1,120})$/;

function classifySandboxDiagnostic(
  detail: string
): (typeof SAFE_SANDBOX_DIAGNOSTICS)[number] | null {
  if (/RTM_NEWADDR.*Operation not permitted|Failed RTM_NEWADDR/i.test(detail))
    return 'rtm_newaddr_eperm';
  if (
    /Creating new namespace failed.*Operation not permitted|setting up uid map.*(?:Operation not permitted|Permission denied)|No permissions to create a new namespace/i.test(
      detail
    )
  )
    return 'userns_eperm';
  if (/Operation not permitted|\bEPERM\b/i.test(detail)) return 'eperm';
  if (/Permission denied|\bEACCES\b/i.test(detail)) return 'eacces';
  if (/\bENOENT\b|No such file or directory/i.test(detail)) return 'enoent';
  if (/\bETIMEDOUT\b|timed out/i.test(detail)) return 'timeout';
  return null;
}

export function formatSandboxFailureCode(code: string, backend?: string, detail = ''): string {
  const parts = ['sandbox_unavailable'];
  if (backend && SAFE_SANDBOX_BACKEND_SET.has(backend)) parts.push(backend);
  parts.push(SAFE_SANDBOX_CODE_SET.has(code) ? code : 'probe_failed');
  const diagnostic = classifySandboxDiagnostic(detail);
  if (diagnostic) parts.push(diagnostic);
  return parts.join(':');
}

function classifySandboxErrorMessage(message: string): string | null {
  if (message.startsWith('原生代码沙箱探测失败。')) {
    const backend = message.includes('bwrap')
      ? 'bubblewrap'
      : message.includes('sandbox-exec')
        ? 'seatbelt'
        : undefined;
    return formatSandboxFailureCode('native_unavailable', backend, message);
  }
  if (message.startsWith('当前操作系统没有原生代码沙箱。'))
    return formatSandboxFailureCode('native_unsupported');
  if (message.startsWith('原生代码沙箱已关闭。')) return formatSandboxFailureCode('closed');
  if (message.startsWith('project_sandbox_unavailable:')) return 'project_sandbox_unavailable';
  if (
    /\bbwrap:\s*(?:loopback:|Creating new namespace|setting up uid map|No permissions)/i.test(
      message
    )
  )
    return formatSandboxFailureCode('native_unavailable', 'bubblewrap', message);
  return null;
}

/** Map an acceptance failure to a secret-safe code without echoing model text or raw error bodies. */
export function formatAcceptanceFailure(error: unknown, failedCheck?: string | null): string {
  if (failedCheck) return failedCheck;
  if (error instanceof Error) {
    if (error.name === 'AbortError' || ('code' in error && error.code === 'ABORT_ERR'))
      return 'acceptance_aborted';
    if (SAFE_FAILURE_RE.test(error.message) || SAFE_SANDBOX_FAILURE_RE.test(error.message))
      return error.message;
    const sandboxCode = classifySandboxErrorMessage(error.message);
    if (sandboxCode) return sandboxCode;
    if ('code' in error && typeof error.code === 'string' && SAFE_TYPED_ERROR_CODES.has(error.code))
      return error.code;
  }
  return 'acceptance_run_failed';
}

export async function runCodingAcceptance(
  provider: Provider,
  options: {
    evidence: string;
    provenance: 'enterprise-model' | 'owner-model' | 'protocol-fixture';
    signal?: AbortSignal;
    timeoutMs?: number;
    maxWakes?: number;
    compactContext?: boolean;
    scenario?: keyof typeof codingScenarios;
    mixedSession?: boolean;
    preludeTurnTimeoutMs?: number;
    resolveSystemProxy?: HostNetworkResolver;
  }
) {
  const scenarioId = options.scenario ?? 'ranges';
  const scenario = codingScenarios[scenarioId];
  const files = scenario.files;
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-isolated-real-coding-')));
  const repository = await realpath(await mkdtemp(join(tmpdir(), 'keeco-coding-project-')));
  const git = (...args: string[]) =>
    promisify(execFile)('git', args, { cwd: repository, timeout: 10000 });
  const report = {
    scenario: scenarioId,
    mixedSession: options.mixedSession === true,
    stages: [] as PreludeStage[],
    preludeTurnTimeoutMs: options.mixedSession ? (options.preludeTurnTimeoutMs ?? 180000) : null,
    provenance: options.provenance,
    realModel: false,
    protocol: provider.nativeProtocol ?? 'openai.chat',
    model: provider.model.name,
    remoteModelId: provider.model.modelId,
    remoteTokenBudgetProtocol: provider.model.inferenceBudgetProtocol ?? null,
    remoteReasoningReplayProtocol: provider.model.reasoningReplayProtocol ?? null,
    providerContextLength: provider.model.contextLength ?? null,
    maxOutputTokens: Math.min(
      provider.model.maxOutputTokens ?? 4096,
      provider.nativeProtocol ? 8192 : 4096
    ),
    contextLength: options.compactContext
      ? Math.min(provider.model.contextLength ?? 32768, 32768)
      : (provider.model.contextLength ?? null),
    requireCompaction: options.compactContext === true,
    compactionAttempts: [] as { runId: string; sequence: number; metrics: unknown }[],
    compactions: [] as {
      runId: string;
      sequence: number;
      sourceDigest: string;
      sourceEvents: number;
      consumedBySuccessfulModel: boolean;
      dependencyFacts: { tool: string; facts: unknown }[];
    }[],
    isolated: true,
    passed: false,
    cleaned: false,
    pendingApprovals: [] as { capability: string; actionable: boolean }[],
    approvedOperations: [] as { capability: string }[],
    rejectedOperations: [] as { capability: string }[],
    checks: [] as Check[],
    failure: null as string | null,
    goalStatus: null as string | null,
    rounds: [] as { status: string; failure: string | null }[],
    tools: [] as { name: string; outcome: string | null; reason: string | null }[],
    executions: [] as { id: string; exitCode: number | null; sourceCurrent: boolean | null }[],
    calls: provider.calls,
    changedPaths: [] as string[],
    patch: '',
    sourceDigest: null as string | null,
    sourceDigests: {} as Record<string, string>,
    independentExitCode: null as number | null,
    dependencyEnvironment: null as ProjectEnvironmentReview | null
  };
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  let sessionId: string | undefined, goalId: string | undefined;
  const runIds = new Set<string>();
  let call: ApiCall | undefined;
  const check = (name: string, passed: boolean) => {
    report.checks.push({ name, passed });
    // Score a partial patch against the held-out cases even if the goal never settled.
    if (scenarioId === 'document-format' && report.changedPaths.length) return;
    assert.ok(passed, name);
  };
  const timeoutMs = options.timeoutMs ?? 480000;
  try {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(repository, path)), { recursive: true });
      await writeFile(join(repository, path), content);
    }
    await git('init', '-q');
    await git('add', '.');
    await git(
      '-c',
      'user.name=KeeCo acceptance',
      '-c',
      'user.email=acceptance@localhost',
      'commit',
      '-qm',
      'Initial isolated project'
    );
    const config = configSchema.parse({
      personal: {
        dataRoot: join(root, 'data'),
        externalAgents: {
          codex: null,
          claudeCode: null,
          opencode: null,
          zcode: null,
          workbuddy: null
        }
      },
      artifacts: { directory: join(root, 'attachments') },
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_real_coding'
      },
      logging: { level: 'silent' }
    });
    const key = randomBytes(32);
    host = await startPersonalLocal(config, {
      admissionRuns: true,
      hostKey: {
        id: 'isolated-real-coding',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated-real-coding', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => repository,
        ...(options.resolveSystemProxy ? { resolveSystemProxy: options.resolveSystemProxy } : {})
      }
    });
    const probe = join(root, 'sandbox-probe');
    await mkdir(probe);
    const sandbox = host.runtime.context.codingSandbox;
    let runtime;
    try {
      options.signal?.throwIfAborted();
      const readiness = await sandbox.readiness.refresh(true);
      options.signal?.throwIfAborted();
      if (!readiness.ready)
        throw new Error(
          formatSandboxFailureCode(readiness.code, sandbox.backend, readiness.message)
        );
      runtime = await sandbox.run({
        directory: probe,
        command: ['node', '--version'],
        cwd: '',
        timeoutMs: 10000,
        signal: options.signal ?? new AbortController().signal
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const message = error instanceof Error ? error.message : '';
      if (SAFE_SANDBOX_FAILURE_RE.test(message)) throw error;
      const detail =
        error instanceof Error && 'code' in error && typeof error.code === 'string'
          ? `${message} ${error.code}`
          : message;
      const readiness = await sandbox.readiness.refresh().catch(() => null);
      throw new Error(
        formatSandboxFailureCode(
          readiness && !readiness.ready ? readiness.code : 'probe_failed',
          sandbox.backend,
          readiness && !readiness.ready ? readiness.message : detail
        ),
        { cause: error }
      );
    }
    check(
      'project runtime accepts an isolated snapshot without host mounts',
      runtime.exitCode === 0
    );
    const boot = await host.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-real-coding'
    });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `${config.identity.cookieName}=${boot.token}`
    };
    const owner = host;
    call = async (method, url, payload, expected = 200) => {
      const response = await owner.app.inject({
        method,
        url,
        headers,
        ...(payload ? { payload } : {})
      });
      // Error bodies can contain model text; keep the durable report free of secrets.
      if (response.statusCode !== expected)
        throw new Error(`api_${response.statusCode}:${url.split('?')[0]}`);
      return response.json();
    };
    const me = await call<{ scope: { tenantId: string; userId: string } }>('GET', '/api/v1/me');
    const createdProvider = await call<{ data: { id: string } }>(
      'POST',
      '/api/v1/model-providers?scope=own',
      {
        providerKey: 'isolated-coding',
        name: '隔离研发验收',
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey
      },
      201
    );
    const model = (
      await call<{ data: { id: string } }>(
        'POST',
        '/api/v1/models?scope=own',
        {
          providerId: createdProvider.data.id,
          modelId: provider.nativeProtocol ? provider.model.modelId : 'isolated-coding',
          upstreamModelId: provider.nativeProtocol ? provider.model.modelId : 'isolated-coding',
          name: provider.model.name,
          protocol: report.protocol
        },
        201
      )
    ).data;
    await call('POST', `/api/v1/models/update?scope=own&id=${model.id}`, {
      ...(report.contextLength ? { contextLength: report.contextLength } : {}),
      maxOutputTokens: report.maxOutputTokens,
      ...(!provider.nativeProtocol && {
        protocolCapabilities: {
          'openai.chat': {
            parameterProfile: {
              revision: 'isolated-connected-input-v1',
              assistantReasoning:
                provider.model.reasoningReplayProtocol === 'assistant-reasoning-v1'
                  ? 'replay'
                  : 'omit',
              controls: []
            }
          }
        }
      })
    });
    await call('POST', '/api/self/v1/models/default', { defaultModelId: model.id });
    const internal = await call<{
      capabilities: { id: string; registered: boolean; defaultAllowed: boolean }[];
    }>('GET', '/api/v1/account/permission-activity');
    check(
      'session bookkeeping capabilities available',
      ['tools.load', 'agent.result', 'agent.plan', 'agent.finish'].every((id) =>
        internal.capabilities.some(
          (item) => item.id === id && item.registered && item.defaultAllowed
        )
      )
    );
    await call('GET', '/api/v1/sessions');
    await call('GET', '/api/v1/projects');
    if (options.mixedSession) await call('GET', '/api/v1/office/templates');
    const requirements = [
      { domain: 'sessions', ids: ['sessions.files.read', 'sessions.files.write'] },
      {
        domain: 'projects',
        ids: ['projects.files.read', 'projects.files.write', 'projects.execute']
      },
      ...(options.mixedSession
        ? [{ domain: 'documents', ids: ['documents.read', 'documents.create', 'documents.edit'] }]
        : [])
    ];
    for (const { domain, ids } of requirements) {
      await requireInstalledCapabilities(call, domain, ids);
      check(`requested permissions available: ${ids.join(', ')}`, true);
    }
    const chosen = await call<{ selection: { token: string } }>(
      'POST',
      '/api/v1/projects/local-folder/choose',
      {}
    );
    const { project } = await call<{ project: { id: string } }>(
      'POST',
      '/api/v1/projects/local-folder/create',
      {
        name: scenario.name,
        selectionToken: chosen.selection.token,
        commandKey: 'isolated-coding-project'
      }
    );
    let objective = scenario.objective;
    let documentId: string | undefined;
    if (options.mixedSession) {
      check('mixed session uses the ranges scenario', scenarioId === 'ranges');
      const prelude = await runCodingSessionPrelude({
        host: owner,
        call,
        projectId: project.id,
        modelId: model.id,
        actor: me.scope,
        stages: report.stages,
        runIds,
        onSession: (id) => {
          sessionId = id;
        },
        check,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.preludeTurnTimeoutMs ? { turnTimeoutMs: options.preludeTurnTimeoutMs } : {}),
        projectUnchanged: async () => !(await git('status', '--porcelain')).stdout.trim()
      });
      documentId = prelude.document.documentId;
      objective = mixedCodingObjective(documentId);
    }
    const sourceDraft = await call<Draft>('POST', '/api/v1/session-drafts', {}, 201);
    const source = await call<{ sessionId: string; inputId: string; inputSeq: number }>(
      'POST',
      '/api/v1/session-inputs',
      {
        submissionToken: sourceDraft.submissionToken,
        ...(sessionId ? { sessionId } : { projectId: project.id }),
        kind: 'context',
        text: objective
      }
    );
    sessionId = source.sessionId;
    const goalDraft = await call<Draft>('POST', '/api/v1/session-drafts', {}, 201);
    const maxWakes = options.maxWakes ?? 3;
    const preludeCount = runIds.size;
    const created = await call<{ goal: GoalView }>(
      'POST',
      `/api/v1/sessions/${sessionId}/goals`,
      {
        creationToken: goalDraft.submissionToken,
        objective,
        sourceInput: { inputId: source.inputId, inputSeq: source.inputSeq },
        execution: {
          modelId: model.id,
          executionOptions: { taskMode: 'execute', approvalMode: 'on_demand' }
        },
        nextWake: new Date().toISOString(),
        quota: { maxWakes, maxElapsedMs: Math.max(60000, timeoutMs) },
        continuationPolicy: { intervalMs: 1000 }
      },
      201
    );
    goalId = created.goal.id;
    // This verifier acts as the isolated owner's reviewer for the operations
    // explicitly requested by this scenario. Application permission is not an
    // operation approval; retain the ordinary digest-bound HTTP decision path.
    const approveScenarioOperations = async (runId: string) => {
      const { approvals } = await call!<{
        approvals: {
          callId: string;
          capabilityId: string;
          arguments: unknown;
          requestDigest: string;
          status: string;
          actionable: boolean;
        }[];
      }>('GET', `/api/v1/runs/${runId}/approvals`);
      for (const approval of approvals) {
        if (approval.status !== 'pending' || !approval.actionable) continue;
        const allowed =
          codingApprovalAllowed(approval.capabilityId, approval.arguments, scenario) ||
          (options.provenance === 'protocol-fixture' &&
            scenarioId === 'manifest' &&
            approval.capabilityId === 'project.process.run' &&
            isDeepStrictEqual(approval.arguments, manifestBoundaryProbe));
        if (!allowed && scenarioId !== 'document-format') continue;
        await call!(
          'POST',
          `/api/v1/runs/${runId}/approvals/${encodeURIComponent(approval.callId)}`,
          {
            requestDigest: approval.requestDigest,
            decision: allowed ? 'approved' : 'rejected'
          }
        );
        const decisions = allowed ? report.approvedOperations : report.rejectedOperations;
        decisions.push({ capability: approval.capabilityId });
      }
    };
    const deadline = Date.now() + timeoutMs;
    let completed = false,
      lastStatus = '';
    while (Date.now() < deadline) {
      if (scenarioId === 'document-format' && options.signal?.aborted) break;
      options.signal?.throwIfAborted();
      const session = (await call<SessionView>('GET', `/api/v1/sessions/${sessionId}`)).session;
      if (session.mainRunId) {
        runIds.add(session.mainRunId);
        await approveScenarioOperations(session.mainRunId);
      }
      const goal = (await call<GoalsView>('GET', `/api/v1/sessions/${sessionId}/goals`)).goals.find(
        (item: { id: string }) => item.id === goalId
      );
      report.goalStatus = goal?.status ?? null;
      const status = `${report.goalStatus}; model calls=${provider.calls.length}; last=${provider.calls.at(-1)?.status ?? 'none'}`;
      if (status !== lastStatus) {
        console.log(status);
        lastStatus = status;
      }
      if (
        provider.calls.some((item) =>
          [
            'provider_authentication_failed',
            'provider_permission_denied',
            'device_access_revoked',
            'acceptance_model_call_limit'
          ].includes(item.status)
        )
      )
        break; // Collect the actual receipts and diff before stopping the isolated host.
      // The last authorized wake consumes the quota on admission, before it can finish.
      if (goal?.status === 'budget_exhausted') {
        const last = session.mainRunId && (await owner.runs!.store.getRun(session.mainRunId));
        if (
          runIds.size - preludeCount >= maxWakes &&
          last &&
          ['failed', 'canceled'].includes(last.status)
        )
          break;
      } else if (goal?.status !== 'active') {
        completed = goal?.status === 'complete';
        break;
      }
      await new Promise((done) => setTimeout(done, 250));
    }
    const ledger = localRunLedger(owner.runtime.context.sqliteDatabase);
    for (const runId of runIds) {
      const run = await owner.runs!.store.getRun(runId);
      if (run && !report.stages.some((stage) => stage.runId === runId))
        report.rounds.push({ status: run.status, failure: run.failure?.code ?? null });
      const { approvals } = await call<{
        approvals: { capabilityId: string; status: string; actionable: boolean }[];
      }>('GET', `/api/v1/runs/${runId}/approvals`);
      report.pendingApprovals.push(
        ...approvals
          .filter((approval) => approval.status === 'pending')
          .map((approval) => ({
            capability: approval.capabilityId,
            actionable: approval.actionable
          }))
      );
    }
    const correlations = (
      await Promise.all([...runIds].map((id) => ledger.loadCorrelations(id)))
    ).flat();
    for (const runId of runIds) {
      const attempts = await owner.runtime.context.sqliteDatabase.query(
        `SELECT e.seq, e.event FROM agent_session_events e
         JOIN agent_session_mappings m ON m.runtime_session_id = e.runtime_session_id
         WHERE m.run_id = ? AND json_extract(e.event, '$.type') = 'compaction/result'
         ORDER BY e.seq`,
        [runId]
      );
      for (const row of attempts.rows as { seq: number; event: string }[]) {
        const event = JSON.parse(row.event) as SessionEvent;
        if (event.type === 'compaction/result')
          report.compactionAttempts.push({
            runId,
            sequence: row.seq,
            metrics: event.data
          });
      }
      const persisted = await owner.runtime.context.sqliteDatabase.query(
        `SELECT e.seq, e.event FROM agent_session_events e
         JOIN agent_session_mappings m ON m.runtime_session_id = e.runtime_session_id
         WHERE m.run_id = ? AND json_extract(e.event, '$.type') = 'user/message'
           AND json_extract(e.event, '$.data.source.kind') = 'run-summary'
         ORDER BY e.seq`,
        [runId]
      );
      for (const row of persisted.rows as { seq: number; event: string }[]) {
        const event = JSON.parse(row.event) as SessionEvent;
        if (event.type !== 'user/message' || event.data.source.kind !== 'run-summary')
          throw new Error('acceptance_summary_invalid');
        const sourceDigest = event.data.source.sourceDigest;
        const summary = JSON.parse(
          event.data.content
            .filter((block) => block.type === 'text')
            .map((block) => block.text)
            .join('')
        ) as { receipts?: { tool?: string; facts?: unknown }[] };
        report.compactions.push({
          runId,
          sequence: row.seq,
          sourceDigest,
          sourceEvents: event.sourceEventSeqs?.length ?? 0,
          dependencyFacts: (summary.receipts ?? []).flatMap((receipt) =>
            receipt.tool &&
            (receipt.tool.startsWith('project.environment.') ||
              receipt.tool.startsWith('project.process.')) &&
            receipt.facts !== undefined
              ? [{ tool: receipt.tool, facts: receipt.facts }]
              : []
          ),
          consumedBySuccessfulModel: correlations.some((call) => {
            if (
              call.runId !== runId ||
              call.kind !== 'model' ||
              call.receipt?.outcome !== 'succeeded'
            )
              return false;
            const messages = call.modelInput?.request.messages;
            return (
              Array.isArray(messages) &&
              messages.some(
                (message: { source?: { kind?: string; sourceDigest?: string } }) =>
                  message.source?.kind === 'run-summary' &&
                  message.source.sourceDigest === sourceDigest
              )
            );
          })
        });
      }
    }
    if (scenarioId === 'document-format')
      await writeDocumentFormatEvidence(options.evidence, correlations);
    report.tools = correlations
      .filter((row) => row.kind === 'tool')
      .map((row) => ({
        name: row.providerOrTool,
        outcome: row.receipt?.outcome ?? null,
        reason:
          row.receipt?.reason && /^[a-z][a-z0-9_.:-]{1,150}$/.test(row.receipt.reason)
            ? row.receipt.reason
            : null
      }));
    const review = await call<ProjectExecutionReview>(
      'GET',
      `/api/v1/projects/${project.id}/workspace/executions`
    );
    report.executions = review.executions.map((row) => ({
      id: row.id,
      exitCode: row.result?.exitCode ?? null,
      sourceCurrent: row.sourceCurrent ?? null
    }));
    report.changedPaths = (await git('diff', '--name-only', 'HEAD')).stdout
      .trim()
      .split('\n')
      .filter(Boolean);
    report.patch = (await git('diff', 'HEAD', '--', ...scenario.mutablePaths)).stdout;
    if (options.mixedSession) {
      const preludeRuns = new Set(report.stages.map((stage) => stage.runId));
      check(
        'coding read the Office document in the same session',
        correlations.some(
          (row) =>
            !preludeRuns.has(row.runId) &&
            row.providerOrTool === 'office.use' &&
            row.receipt?.outcome === 'succeeded' &&
            row.intent?.arguments.operation === 'inspect' &&
            (row.intent.arguments.arguments as { documentId?: string } | undefined)?.documentId ===
              documentId
        )
      );
    }
    if (options.provenance !== 'protocol-fixture') {
      report.realModel =
        provider.calls.some((call) => call.status === 'succeeded' && call.tools) &&
        correlations.some((row) => row.kind === 'model' && row.receipt?.outcome === 'succeeded');
      check('received a real tool-capable model response', report.realModel);
    }
    check('goal completed through committed model evidence', completed);
    if (options.compactContext)
      check(
        'persisted compaction was consumed by a successful task inference',
        report.compactions.some(
          (entry) => entry.sourceEvents > 0 && entry.consumedBySuccessfulModel
        )
      );
    const terminal = correlations
      .filter((row) => readNativeFinalization(row)?.status === 'completed')
      .at(-1);
    const summary = terminal && readNativeFinalization(terminal)?.summary;
    const items = await call<{
      items: { kind: string; payload: { runId?: string; callId?: string; text?: string } }[];
    }>('GET', `/api/v1/sessions/${sessionId}/items?limit=200`);
    check(
      'finalization ends inference and hydrates one final reply',
      Boolean(
        terminal &&
        summary &&
        items.items.filter(
          (item) =>
            item.kind === 'agent_message' &&
            item.payload.runId === terminal.runId &&
            item.payload.callId === terminal.callId &&
            item.payload.text === summary
        ).length === 1 &&
        !correlations.some(
          (row) =>
            row.runId === terminal.runId &&
            row.kind === 'model' &&
            row.providerOrTool !== 'bridge-settlement' &&
            row.intentRecordedAt! > terminal.receiptRecordedAt!
        )
      )
    );
    check(
      'real file read, versioned edit and diff receipts',
      scenario.mutablePaths.every((path) =>
        ['workspace.files.read', 'workspace.files.edit', 'git.diff'].every((name) =>
          correlations.some(
            (row) =>
              row.kind === 'tool' &&
              (row.providerOrTool === name ||
                (scenarioId === 'document-format' &&
                  name === 'workspace.files.edit' &&
                  row.providerOrTool === 'workspace.files.write')) &&
              row.receipt?.outcome === 'succeeded' &&
              (row.intent?.arguments.path === path ||
                (name === 'git.diff' && row.intent?.arguments.path === undefined))
          )
        )
      )
    );
    check(
      'only the required implementation files changed',
      JSON.stringify(report.changedPaths) === JSON.stringify([...scenario.mutablePaths].sort()) &&
        !(await git('ls-files', '--others', '--exclude-standard')).stdout.trim()
    );
    for (const path of scenario.mutablePaths) {
      const expectedPatch = (
        await git('diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--', path)
      ).stdout;
      check(
        `model inspected the complete final diff for ${path}`,
        Boolean(expectedPatch) &&
          correlations.some((row) => {
            if (row.providerOrTool !== 'git.diff' || row.receipt?.outcome !== 'succeeded')
              return false;
            const value = (
              row.receipt.result as
                { value?: { patch?: unknown; truncated?: unknown; exitCode?: unknown } } | undefined
            )?.value;
            return (
              value?.exitCode === 0 &&
              value.truncated === false &&
              typeof value.patch === 'string' &&
              value.patch.includes(expectedPatch)
            );
          })
      );
    }
    for (const [path, content] of Object.entries(files))
      if (!scenario.mutablePaths.includes(path))
        check(
          `original ${path} preserved`,
          (await readFile(join(repository, path), 'utf8')) === content
        );
    if (scenarioId === 'document-format') {
      const firstEdit = correlations.find(
        (r) =>
          r.kind === 'tool' &&
          ['workspace.files.edit', 'workspace.files.write'].includes(r.providerOrTool) &&
          r.receipt?.outcome === 'succeeded'
      );
      check(
        'reproduced the original failure before changing files',
        !!firstEdit?.intentRecordedAt &&
          review.executions.some(
            (r) =>
              JSON.stringify(r.command) === JSON.stringify(scenario.testCommand) &&
              r.status === 'completed' &&
              r.result?.exitCode === 1 &&
              r.completedAt !== null &&
              r.completedAt <= firstEdit.intentRecordedAt!
          )
      );
    }
    const testRuns = review.executions.filter(
      (row: { command: string[] }) =>
        JSON.stringify(row.command) === JSON.stringify(scenario.testCommand)
    );
    if (scenarioId === 'dependencies') {
      report.dependencyEnvironment = await call<ProjectEnvironmentReview>(
        'GET',
        `/api/v1/projects/${project.id}/workspace/environment`
      );
      const environment = report.dependencyEnvironment;
      check(
        'model discovered and prepared the locked dependency environment',
        ['project.environment.review', 'project.environment.prepare'].every((name) =>
          correlations.some(
            (row) => row.providerOrTool === name && row.receipt?.outcome === 'succeeded'
          )
        ) &&
          environment.current &&
          environment.record?.status === 'prepared' &&
          environment.packageCount === 2
      );
      check(
        'test commands used the prepared dependency digest and offline policy',
        testRuns.length >= 2 &&
          testRuns.every(
            (row) =>
              row.result?.dependencySnapshot?.digest === environment.digest &&
              row.result.dependencySnapshot.policy === 'npm-ci-offline-ignore-scripts-v1'
          )
      );
    }
    check(
      'tests first failed then passed on current source',
      testRuns.length >= 2 &&
        testRuns[0]?.result?.exitCode === 0 &&
        testRuns[0]?.sourceCurrent === true &&
        testRuns
          .slice(1)
          .some(
            (row) =>
              row.result?.exitCode !== 0 &&
              row.result?.exitCode != null &&
              row.sourceCurrent === false
          )
    );
    const actor = me.scope;
    // Keep the production 2,000-character argument boundary. Larger held-out
    // programs enter a child Node process over stdin inside the same sandbox.
    const independentCommand =
      scenario.independentCheck.length <= 2000
        ? ['node', '--input-type=module', '-e', scenario.independentCheck]
        : [
            'node',
            '--input-type=module',
            '-e',
            `const {spawnSync}=await import('node:child_process');const r=spawnSync(process.execPath,['--input-type=module','-'],{input:process.argv.slice(1).join(''),encoding:'utf8'});process.stdout.write(r.stdout??'');process.stderr.write(r.stderr??'');process.exitCode=r.status??1;`,
            ...Array.from(
              { length: Math.ceil(scenario.independentCheck.length / 1800) },
              (_, index) => scenario.independentCheck.slice(index * 1800, (index + 1) * 1800)
            )
          ];
    const verified = await owner.runtime.context.workspaceExecution.run({
      actor,
      projectId: project.id,
      sessionId: sessionId!,
      runId: newEntityId(),
      callId: 'independent-verification',
      command: independentCommand,
      timeoutMs: 15000,
      validate: async () => {
        await owner.runtime.context.localProjectFolders.access(actor, project.id);
      }
    });
    report.independentExitCode = verified.result?.exitCode ?? null;
    if (scenarioId === 'dependencies')
      check(
        'independent verification used the same prepared dependency digest',
        verified.result?.dependencySnapshot?.digest === report.dependencyEnvironment?.digest &&
          verified.result?.dependencySnapshot?.policy === 'npm-ci-offline-ignore-scripts-v1'
      );
    check(
      'independent held-out checks passed inside sandbox',
      verified.result?.exitCode === 0 &&
        verified.sourceCurrent === true &&
        verified.result.verifiedSourceDigest === verified.sourceDigest &&
        verified.sourceDigest === testRuns[0]?.sourceDigest &&
        testRuns[0]?.result?.verifiedSourceDigest === verified.sourceDigest &&
        verified.result.stdout.text.includes(scenario.independentSuccess)
    );
    if (
      scenarioId === 'document-format' &&
      report.changedPaths.includes(documentFormatScenario.regression)
    ) {
      check(
        'added regression tests expose an assertion failure on the original code',
        await regressionExposesFailure(
          owner.runtime.context.codingSandbox,
          probe,
          files,
          await readFile(join(repository, documentFormatScenario.regression), 'utf8'),
          options.signal ?? new AbortController().signal
        )
      );
    }
    for (const path of scenario.mutablePaths)
      report.sourceDigests[path] = createHash('sha256')
        .update(await readFile(join(repository, path)))
        .digest('hex');
    report.sourceDigest = scenarioId === 'ranges' ? report.sourceDigests['ranges.mjs']! : null;
    report.failure = report.checks.find((item) => !item.passed)?.name ?? null;
    report.passed = !report.failure;
  } catch (error) {
    report.failure = formatAcceptanceFailure(
      error,
      report.checks.find((item) => !item.passed)?.name
    );
  } finally {
    const stopWork = async () => {
      if (call && sessionId && goalId) {
        for (let attempt = 0; attempt < 3; attempt++) {
          const goal = (
            await call<GoalsView>('GET', `/api/v1/sessions/${sessionId}/goals`)
          ).goals.find((item: { id: string }) => item.id === goalId);
          if (!goal || goal.status !== 'active') break;
          try {
            await call('POST', `/api/v1/sessions/${sessionId}/goals/${goalId}/control`, {
              expectedRevision: goal.revision,
              status: 'stopped'
            });
            break;
          } catch {
            if (attempt === 2) throw new Error('acceptance_goal_stop_failed');
          }
        }
        const latest = (await call<SessionView>('GET', `/api/v1/sessions/${sessionId}`)).session
          .mainRunId;
        if (latest) runIds.add(latest);
      }
      for (const id of runIds) {
        const run = await host?.runs?.store.getRun(id);
        if (run && ['pending', 'running'].includes(run.status) && call) {
          try {
            await call('POST', `/api/v1/runs/${id}/cancel`, {});
          } catch {
            if (['pending', 'running'].includes((await host!.runs!.store.getRun(id))?.status ?? ''))
              throw new Error('acceptance_cancel_failed');
          }
        }
      }
    };
    try {
      await stopWork();
    } catch {
      report.passed = false;
      report.failure = 'acceptance_stop_failed';
    }
    try {
      await host?.close();
      await rm(root, { recursive: true, force: true });
      await rm(repository, { recursive: true, force: true });
      report.cleaned = true;
    } catch {
      report.passed = false;
      report.failure = 'acceptance_cleanup_failed';
    }
    await mkdir(options.evidence, { recursive: true });
    report.calls = provider.calls;
    await writeFile(join(options.evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n', {
      mode: 0o600
    });
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const rootIndex = process.argv.indexOf('--connected-data-root');
  if (rootIndex < 0 || !process.argv[rootIndex + 1])
    throw new Error(
      'Pass --connected-data-root explicitly to authorize using that existing enterprise connection.'
    );
  const modelIndex = process.argv.indexOf('--model');
  const compactContext = process.argv.includes('--compact-context');
  const mixedSession = process.argv.includes('--mixed-session');
  const scenarioIndex = process.argv.indexOf('--scenario');
  const scenario = scenarioIndex < 0 ? 'ranges' : process.argv[scenarioIndex + 1];
  if (
    scenario !== 'ranges' &&
    scenario !== 'manifest' &&
    scenario !== 'dependencies' &&
    scenario !== 'document-format'
  )
    throw new Error('Expected --scenario ranges, manifest, dependencies or document-format');
  if (mixedSession && scenario !== 'ranges') throw new Error('mixed_session_requires_ranges');
  const provider = await openConnectedCodingModel(
    resolve(process.argv[rootIndex + 1]!),
    modelIndex < 0 ? undefined : process.argv[modelIndex + 1]
  );
  const stopped = new AbortController();
  const stop = () => stopped.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let proxyHost: Awaited<ReturnType<typeof startSystemProxyHost>> | undefined;
  try {
    if (scenario === 'dependencies') proxyHost = await startSystemProxyHost();
    console.log(`Enterprise model: ${provider.model.name}`);
    const report = await runCodingAcceptance(provider, {
      provenance: 'enterprise-model',
      evidence: resolve(
        mixedSession
          ? '.local/coding-mixed-session-real-model-acceptance'
          : scenario !== 'ranges'
            ? `.local/coding-${scenario}${compactContext ? '-compaction' : ''}-real-model-acceptance`
            : compactContext
              ? '.local/coding-compaction-real-model-acceptance'
              : '.local/coding-real-model-acceptance'
      ),
      scenario,
      compactContext,
      mixedSession,
      ...(proxyHost
        ? { resolveSystemProxy: (url: string) => proxyHost!.provider.resolveSystemProxy(url) }
        : {}),
      signal: stopped.signal
    });
    console.log(
      JSON.stringify({
        passed: report.passed,
        cleaned: report.cleaned,
        failure: report.failure,
        calls: report.calls.length
      })
    );
    if (!report.passed || !report.cleaned) process.exitCode = 1;
  } finally {
    await proxyHost?.close();
    await provider.close();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

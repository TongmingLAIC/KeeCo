import type { HostRoute } from '@keeco/contracts/host-route';
import { sha256Hex } from '@keeco/contracts/sha256';

/**
 * First-party orchestration mode registry. Source of truth:
 * `plugins/builtin/orchestrator/*\/package/plugin.json` in the legacy tree —
 * 10 product modes, contract `harness.orchestrator.v2`, operations
 * admit/advance. `supervisor-router-go` (harness.orchestrator.v1, no
 * runtimeModes entry) is an example asset and is deliberately absent; see
 * docs/migration/orchestration-patterns.md §0 for the "13 vs 11" note.
 *
 * Descriptors are code-registered first-party data; the catalog projection
 * reproduces the legacy `GET /api/runtime/v1/runtime-modes` shape
 * (RuntimeModeCatalog) so the imported frontend reader keeps parsing.
 */

export const ORCHESTRATOR_CONTRACT = 'harness.orchestrator.v2';
export const ORCHESTRATOR_OPERATIONS = ['admit', 'advance'] as const;

export interface OrchestrationModeDescriptor {
  /** runtimeModes entry key, e.g. 'adaptive'. */
  readonly key: string;
  /** Owning package key, e.g. 'orchestrator.adaptive'. */
  readonly packageKey: string;
  /** Package display name (metadata.name). */
  readonly packageName: string;
  /** Mode display name (runtimeModes[].displayName). */
  readonly name: string;
  readonly summary: string;
  readonly mechanism: { readonly name: string; readonly idea: string };
  readonly order: number;
  readonly isDefault: boolean;
  /** Legacy shortcut, surfaced as legacyKey in the catalog (only 3 modes). */
  readonly legacyKey?: string;
  readonly requiredContracts: readonly string[];
  readonly contract: typeof ORCHESTRATOR_CONTRACT;
  readonly operations: readonly (typeof ORCHESTRATOR_OPERATIONS)[number][];
}

const MODE = (
  key: string,
  name: string,
  summary: string,
  order: number,
  requiredContracts: readonly string[],
  extra: { isDefault?: boolean; legacyKey?: string } = {}
): OrchestrationModeDescriptor => ({
  key,
  packageKey: `orchestrator.${key}`,
  packageName: name,
  name,
  summary,
  mechanism: { name, idea: summary },
  order,
  isDefault: extra.isDefault ?? false,
  ...(extra.legacyKey !== undefined ? { legacyKey: extra.legacyKey } : {}),
  requiredContracts,
  contract: ORCHESTRATOR_CONTRACT,
  operations: [...ORCHESTRATOR_OPERATIONS]
});

export const FIRST_PARTY_ORCHESTRATION_MODES: readonly OrchestrationModeDescriptor[] = [
  MODE(
    'adaptive',
    'ReAct',
    '执行一个动作，读取实际结果后再决定下一步。',
    1,
    ['harness.model.v1', 'harness.planner.v1'],
    { isDefault: true, legacyKey: 'adaptive' }
  ),
  MODE(
    'focused',
    '顺序执行',
    '同时只运行一项任务，结束后再启动下一项。',
    2,
    ['harness.planner.v1'],
    { legacyKey: 'focused' }
  ),
  MODE('planned', '计划执行', '先拆解步骤，再逐项执行和检查；未达标时修订剩余计划。', 3, [
    'harness.model.v1'
  ]),
  MODE(
    'parallel',
    '依赖并行',
    '先建立调用依赖图，同时执行已就绪的调用，完成后汇总。',
    4,
    ['harness.model.v1', 'harness.tool.v1'],
    { legacyKey: 'parallel' }
  ),
  MODE('review', '并行评审', '分别检查证据和反例，再综合两份独立意见与未解决的分歧。', 5, [
    'harness.model.v1'
  ]),
  MODE('rewoo', 'ReWOO', '预先列出工具调用及结果引用，依次执行后统一生成答案。', 6, [
    'harness.model.v1',
    'harness.tool.v1'
  ]),
  MODE('tot', 'ToT', '生成多个候选方案，评分和剪枝后只执行选定路径。', 7, ['harness.model.v1']),
  MODE('verified', '评估与修订', '执行后交由已绑定的评估服务验收，依据失败反馈修订。', 8, [
    'harness.model.v1',
    'harness.evaluation.v1'
  ]),
  MODE('reflexion', 'Reflexion', '依据评估反馈总结本次失败原因，再调整下一次尝试。', 9, [
    'harness.model.v1',
    'harness.evaluation.v1'
  ]),
  MODE('workflow', '状态机执行', '启动已绑定的工作流，按实际状态等待或完成。', 10, [
    'harness.workflow.v1'
  ])
];

// Portable SHA-256 (audited @noble/hashes via @keeco/contracts — byte-identical
// to node:crypto, pinned by the contracts parity tests) so this registry has
// no Node builtin in its module graph (phase 5d, mobile trusted bundle).
const digest = (value: string): string => sha256Hex(value);

/** Per-descriptor revision: digest of the registration payload (legacy: manifest digest). */
export function modeRevision(mode: OrchestrationModeDescriptor): string {
  return `sha256:${digest(
    JSON.stringify([
      'orchestration-mode/v1',
      mode.packageKey,
      mode.key,
      mode.name,
      mode.summary,
      mode.requiredContracts,
      mode.contract
    ])
  )}`;
}

export interface RuntimeModeCatalogItem {
  readonly id: string;
  readonly revision: string;
  readonly name: string;
  readonly summary: string;
  readonly mechanism: { readonly name: string; readonly idea: string };
  readonly packageKey: string;
  readonly packageName: string;
  readonly providerVersion: string;
  readonly group: string;
  readonly available: boolean;
  readonly reasonCode: string;
  readonly reason: string;
  readonly legacyKey?: string;
}

export interface RuntimeModeCatalog {
  readonly revision: string;
  readonly defaultId: string;
  readonly items: readonly RuntimeModeCatalogItem[];
}

export interface RuntimeModeReadiness {
  /** Mode keys whose actual admit/advance implementation is composed and usable. */
  readonly executableModes?: ReadonlySet<string>;
  /** Harness contracts the platform can currently satisfy (e.g. harness.model.v1). */
  readonly satisfiedContracts: ReadonlySet<string>;
  /** Per-mode availability overrides keyed by mode key (e.g. workflow binding). */
  readonly unavailableReasons?: Readonly<Record<string, { code: string; reason: string }>>;
}

/**
 * The native driver is a real ReAct loop: model → admitted tools → model
 * (phase 5d extraction from apps/api/src/runtime-modes.ts, byte-identical
 * semantics). Shared so the desktop route and the mobile trusted realm
 * derive readiness from the SAME rule: the native chat driver is ready
 * exactly when a model is actually resolvable for dispatch — never from a
 * saved preference or a provider credential alone.
 */
export function nativeRuntimeModeReadiness(modelAvailable: boolean): RuntimeModeReadiness {
  return {
    satisfiedContracts: new Set(modelAvailable ? ['harness.model.v1', 'harness.planner.v1'] : []),
    executableModes: new Set(modelAvailable ? ['adaptive'] : [])
  };
}

/**
 * Legacy catalog identity: mode-<sha256[0:32]> of the selection identity
 * tuple (tenant, user, package, entry, plugin). Builtin providerVersion is v1.
 */
export function runtimeModeSelectionId(
  tenantId: string,
  userId: string,
  mode: OrchestrationModeDescriptor
): string {
  const entryPlugin = 'main';
  const pluginId = `${mode.packageKey}.${entryPlugin}`;
  return `mode-${digest(
    JSON.stringify([
      'runtime-mode/v1',
      tenantId,
      userId,
      mode.packageKey,
      mode.key,
      entryPlugin,
      pluginId
    ])
  ).slice(0, 32)}`;
}

/**
 * Project the legacy RuntimeModeCatalog. Ordering follows the legacy catalog
 * (packageKey/entryKey lexicographic); availability is honest — a mode whose
 * required contracts are not yet satisfied is listed unavailable with a
 * reason, and a default that is not ready yields an empty defaultId (the
 * legacy reader treats '' as "no default").
 */
export function buildRuntimeModeCatalog(
  tenantId: string,
  userId: string,
  readiness: RuntimeModeReadiness,
  modes: readonly OrchestrationModeDescriptor[] = FIRST_PARTY_ORCHESTRATION_MODES
): RuntimeModeCatalog {
  const sorted = [...modes].sort((a, b) =>
    `${a.packageKey}/${a.key}` < `${b.packageKey}/${b.key}` ? -1 : 1
  );
  const items: RuntimeModeCatalogItem[] = sorted.map((mode) => {
    const missing = mode.requiredContracts.filter(
      (contract) => !readiness.satisfiedContracts.has(contract)
    );
    const override = readiness.unavailableReasons?.[mode.key];
    const executable = readiness.executableModes?.has(mode.key) ?? false;
    const available = missing.length === 0 && executable && override === undefined;
    const reasonCode = available
      ? ''
      : (override?.code ??
        (missing.length ? 'mode_contract_unsatisfied' : 'mode_executor_unavailable'));
    const reason = available
      ? ''
      : (override?.reason ??
        (missing.length ? `缺少所需契约：${missing.join('、')}` : '该运行模式尚无可用的执行器'));
    return {
      id: runtimeModeSelectionId(tenantId, userId, mode),
      revision: modeRevision(mode),
      name: mode.name,
      summary: mode.summary,
      mechanism: mode.mechanism,
      packageKey: mode.packageKey,
      packageName: mode.packageName,
      providerVersion: 'v1',
      group: 'orchestrator',
      available,
      reasonCode,
      reason,
      ...(mode.legacyKey !== undefined ? { legacyKey: mode.legacyKey } : {})
    };
  });
  const defaultMode = sorted.find((mode) => mode.isDefault);
  const defaultItem = defaultMode
    ? items.find((item) => item.packageKey === defaultMode.packageKey)
    : undefined;
  const defaultId = defaultItem?.available ? defaultItem.id : '';
  const revision = `sha256:${digest(
    JSON.stringify([
      'runtime-mode-catalog/v1',
      tenantId,
      items.map((item) => item.id + item.revision)
    ])
  )}`;
  return { revision, defaultId, items };
}

export interface RuntimeModeRouteContext {
  /** The caller the host authenticated; the catalog identity is per tenant and user. */
  readonly tenantId: string;
  readonly userId: string;
  /** What this host can execute for the caller now. */
  readiness(): Promise<RuntimeModeReadiness> | RuntimeModeReadiness;
}

const runtimeModeCatalog = async (ctx: RuntimeModeRouteContext) =>
  buildRuntimeModeCatalog(ctx.tenantId, ctx.userId, await ctx.readiness());

export const runtimeModesRoute = {
  method: 'GET',
  path: '/api/v1/runtime-modes',
  operation: 'runtime.modes' as const,
  handler: runtimeModeCatalog
} satisfies HostRoute<RuntimeModeRouteContext>;

export const legacyRuntimeModesRoute = {
  method: 'GET',
  path: '/api/runtime/v1/runtime-modes',
  operation: 'runtime.modes' as const,
  handler: runtimeModeCatalog
} satisfies HostRoute<RuntimeModeRouteContext>;

export const runtimeModeRoutes = [runtimeModesRoute, legacyRuntimeModesRoute];

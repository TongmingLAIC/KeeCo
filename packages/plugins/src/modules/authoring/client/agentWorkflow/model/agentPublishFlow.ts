import { createClientIdempotencyKey, type TenantSkillView } from '@keeco/shared/api';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  type AgentAdmissionResult,
  type AgentPersonalUseActivation,
  type AgentRelease,
  type AgentRevisionSummary,
  type AgentPluginView,
  type PluginProviderSelection,
  type PluginResolution,
  type ConstructionRun,
  type CreateAgentReleaseRequest,
  type StartAgentConstructionRequest,
  type ValidationEvidence
} from '@keeco/shared/api/types/agentLifecycle';
import type { AgentSpec } from '@keeco/contracts/graph-definition';

export type AgentPublishStage = 'saving' | 'preparing' | 'validating' | 'publishing' | 'activating';

export interface AgentPublishProgress {
  stage: AgentPublishStage;
  title: string;
}

export interface AgentPublishFlowClient {
  listRevisions: (agentId: string) => Promise<AgentRevisionSummary[]>;
  startConstruction: (
    agentId: string,
    body: StartAgentConstructionRequest
  ) => Promise<ConstructionRun>;
  getConstruction: (agentId: string, runId: string) => Promise<ConstructionRun>;
  resolveCandidatePlugins: (
    agentId: string,
    candidateId: string,
    selections: PluginProviderSelection[]
  ) => Promise<PluginResolution[]>;
  startValidation: (agentId: string, candidateId: string) => Promise<ValidationEvidence[]>;
  requestAdmission: (agentId: string, candidateId: string) => Promise<AgentAdmissionResult>;
  createRelease: (agentId: string, body: CreateAgentReleaseRequest) => Promise<AgentRelease>;
  /** T7 用于会话 terminal: private release + installation pin in one action.
   * Optional — only executeAgentPersonalUseFlow requires it. */
  activatePersonalUse?: (
    agentId: string,
    revisionId: string
  ) => Promise<AgentPersonalUseActivation>;
}

interface ExecuteAgentPublishFlowOptions {
  client: AgentPublishFlowClient;
  agentId: string;
  draftVersion: number;
  digest: string;
  releaseNotes: string;
  i18n?: import('@keeco/contracts').AssetI18n | undefined;
  channel?: CreateAgentReleaseRequest['channel'];
  publicationTarget?: CreateAgentReleaseRequest['publicationTarget'];
  rolloutConstraints?: string[];
  source?: StartAgentConstructionRequest['source'];
  pluginProviderSelections?: PluginProviderSelection[];
  idempotencyKey?: () => string;
  wait?: (delayMs: number) => Promise<void>;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  onProgress?: (progress: AgentPublishProgress) => void;
  onConstructionRun?: (run: ConstructionRun) => void;
}

type AgentPublishErrorCode =
  | 'construction_timeout'
  | 'construction_needs_resolution'
  | 'construction_blocked'
  | 'construction_failed'
  | 'candidate_missing'
  | 'plugin_catalog_unavailable'
  | 'plugin_provider_missing'
  | 'plugin_provider_ambiguous'
  | 'admission_denied';

export class AgentPublishFlowError extends Error {
  constructor(
    public readonly code: AgentPublishErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'AgentPublishFlowError';
  }
}

export async function executeAgentPublishFlow({
  client,
  agentId,
  draftVersion,
  releaseNotes,
  i18n,
  channel = 'stable',
  publicationTarget,
  rolloutConstraints = [],
  source = { kind: 'native', version: 'native/v1', native: {} },
  pluginProviderSelections = [],
  idempotencyKey = () => createClientIdempotencyKey('agent-publish'),
  wait = defaultWait,
  pollIntervalMs = 1_500,
  maxPollAttempts = 80,
  onProgress,
  onConstructionRun
}: ExecuteAgentPublishFlowOptions): Promise<AgentRelease> {
  const { admission } = await admitDraftRevision({
    client,
    agentId,
    draftVersion,
    source,
    pluginProviderSelections,
    idempotencyKey,
    wait,
    pollIntervalMs,
    maxPollAttempts,
    onProgress,
    onConstructionRun
  });

  onProgress?.({ stage: 'publishing', title: '正在发布正式版本' });
  return client.createRelease(agentId, {
    revisionId: admission.revision!.id,
    channel,
    ...(publicationTarget ? { publicationTarget } : {}),
    releaseNotes: releaseNotes.trim(),
    i18n,
    rolloutConstraints,
    idempotencyKey: idempotencyKey()
  });
}

/**
 * T7 用于会话 / 更新使用配置: the same admission pipeline (construction →
 * plugin resolution → validation → admission) but the terminal is the PRIVATE
 * personal-use activation — a stable `audience:'personal'` release plus the
 * installation pin — never a store listing, never the current draft. New
 * submissions use the new configuration; in-flight runs keep their sealed
 * bindings.
 */
export async function executeAgentPersonalUseFlow({
  client,
  agentId,
  draftVersion,
  source = { kind: 'native', version: 'native/v1', native: {} },
  pluginProviderSelections = [],
  idempotencyKey = () => createClientIdempotencyKey('agent-personal-use'),
  wait = defaultWait,
  pollIntervalMs = 1_500,
  maxPollAttempts = 80,
  onProgress,
  onConstructionRun
}: Omit<
  ExecuteAgentPublishFlowOptions,
  'releaseNotes' | 'channel' | 'rolloutConstraints' | 'publicationTarget'
>): Promise<AgentPersonalUseActivation> {
  if (!client.activatePersonalUse)
    throw new Error('用于会话流程需要提供 activatePersonalUse 客户端方法。');
  const { admission } = await admitDraftRevision({
    client,
    agentId,
    draftVersion,
    source,
    pluginProviderSelections,
    idempotencyKey,
    wait,
    pollIntervalMs,
    maxPollAttempts,
    onProgress,
    onConstructionRun
  });

  onProgress?.({ stage: 'activating', title: '正在设置自己的正式使用配置' });
  return client.activatePersonalUse!(agentId, admission.revision.id);
}

/**
 * Shared pipeline tail both flows need: run construction to a candidate, then
 * resolve plugins, validate, and obtain an APPROVED admission with a minted
 * revision id. The caller owns the terminal act (store release or personal
 * activation) — this helper never publishes anything.
 */
async function admitDraftRevision({
  client,
  agentId,
  draftVersion,
  source,
  pluginProviderSelections,
  idempotencyKey,
  wait,
  pollIntervalMs,
  maxPollAttempts,
  onProgress,
  onConstructionRun
}: Required<
  Pick<
    ExecuteAgentPublishFlowOptions,
    | 'client'
    | 'agentId'
    | 'draftVersion'
    | 'source'
    | 'pluginProviderSelections'
    | 'idempotencyKey'
    | 'wait'
    | 'pollIntervalMs'
    | 'maxPollAttempts'
  >
> & {
  onProgress: ExecuteAgentPublishFlowOptions['onProgress'];
  onConstructionRun: ExecuteAgentPublishFlowOptions['onConstructionRun'];
}): Promise<{
  admission: AgentAdmissionResult & { revision: { id: string } };
}> {
  // AgentSpec does not include the current Workflow release or plugin pins.
  // Let the platform snapshot and deduplicate the complete dependency identity
  // on every publish, including when the visible draft did not change.
  onProgress?.({ stage: 'preparing', title: '正在准备当前配置' });
  const started = await client.startConstruction(agentId, {
    expectedDraftVersion: draftVersion,
    idempotencyKey: idempotencyKey(),
    source
  });
  onConstructionRun?.(started);
  const completed = await waitForConstruction({
    client,
    agentId,
    run: started,
    wait,
    pollIntervalMs,
    maxPollAttempts,
    onConstructionRun
  });
  const candidateId = completed.candidateId?.trim();
  if (!candidateId) {
    throw new AgentPublishFlowError('candidate_missing', '平台没有生成可发布版本，请稍后重试。');
  }

  onProgress?.({ stage: 'validating', title: '正在检查发布条件' });
  await client.resolveCandidatePlugins(agentId, candidateId, pluginProviderSelections);
  const evidence = await client.startValidation(agentId, candidateId);
  const admission = await client.requestAdmission(agentId, candidateId);
  if (admission.decision.outcome !== 'approved' || !admission.revision?.id) {
    const finding = evidence
      .filter(({ result }) => result !== 'passed')
      .flatMap(({ findings }) => findings)
      .find(({ message }) => message.trim());
    const findingMessage = finding?.message.trim();
    throw new AgentPublishFlowError(
      'admission_denied',
      findingMessage && /[\u4e00-\u9fff]/u.test(findingMessage)
        ? findingMessage
        : interfaceCopy('当前配置未通过发布检查，请根据检查结果调整后重试。')
    );
  }
  return { admission: admission as AgentAdmissionResult & { revision: { id: string } } };
}

export function buildPublishPluginProviderSelections(
  spec: Pick<AgentSpec, 'pluginBindings'>,
  catalogs: {
    plugins: readonly AgentPluginView[];
    skills: readonly TenantSkillView[];
  }
): PluginProviderSelection[] {
  return spec.pluginBindings.map((binding) => {
    if (
      binding.packageSource ||
      binding.id.startsWith('plugin-') ||
      binding.id.startsWith('mcp-')
    ) {
      const matches = catalogs.plugins.filter(
        (item) =>
          normalizePluginIdentity(item.pluginKey) ===
            normalizePluginIdentity(binding.pluginDependencyId) &&
          (!binding.packageSource ||
            (item.installationHandle === binding.packageSource.installationHandle &&
              item.componentKey === binding.packageSource.componentKey))
      );
      const unique = [
        ...new Map(
          matches.map((item) => [
            JSON.stringify([item.installationHandle, item.componentKey]),
            item
          ])
        ).values()
      ];
      if (unique.length > 1)
        throw new AgentPublishFlowError(
          'plugin_provider_ambiguous',
          '该插件有多个安装，请选择要使用的安装后重试。'
        );
      const plugin = unique[0];
      if (!plugin) {
        throw new AgentPublishFlowError(
          'plugin_provider_missing',
          `${binding.pluginDependencyId}还没有可用于发布的插件组件，请重新选择后重试。`
        );
      }
      return {
        bindingId: binding.id,
        package: {
          installationHandle: plugin.installationHandle,
          projectionDigest: plugin.projectionDigest,
          componentKey: plugin.componentKey,
          definitionRevisionDigest: plugin.definitionRevisionDigest
        }
      };
    }
    const project = catalogs.skills.find((item) =>
      [item.key, item.id].some(
        (identity) =>
          normalizePluginIdentity(identity) === normalizePluginIdentity(binding.pluginDependencyId)
      )
    );
    const providerRevisionId = project?.providerRevisionId?.trim();
    if (!providerRevisionId || project?.latestRevisionRevoked) {
      throw new AgentPublishFlowError(
        'plugin_provider_missing',
        `${project?.name || binding.pluginDependencyId}还没有可用于发布的插件版本，请在插件配置中重新选择后重试。`
      );
    }
    return {
      bindingId: binding.id,
      providerRevisionId
    };
  });
}

function normalizePluginIdentity(value?: string) {
  return (value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

async function waitForConstruction({
  client,
  agentId,
  run: initialRun,
  wait,
  pollIntervalMs,
  maxPollAttempts,
  onConstructionRun
}: {
  client: AgentPublishFlowClient;
  agentId: string;
  run: ConstructionRun;
  wait: (delayMs: number) => Promise<void>;
  pollIntervalMs: number;
  maxPollAttempts: number;
  onConstructionRun?: (run: ConstructionRun) => void;
}) {
  let run = initialRun;
  for (let attempt = 0; !isConstructionTerminal(run); attempt += 1) {
    if (attempt >= maxPollAttempts) {
      throw new AgentPublishFlowError('construction_timeout', '发布准备时间较长，请稍后重新查看。');
    }
    await wait(pollIntervalMs);
    run = await client.getConstruction(agentId, run.id);
    onConstructionRun?.(run);
  }

  switch (run.status) {
    case 'succeeded':
      return run;
    case 'needs_resolution':
      throw new AgentPublishFlowError(
        'construction_needs_resolution',
        '当前配置还有待确认内容，请处理后重试。'
      );
    case 'blocked':
      throw new AgentPublishFlowError(
        'construction_blocked',
        '当前配置未通过平台安全检查，请根据检查结果调整后重试。'
      );
    case 'cancelled':
    case 'failed_permanent':
      throw new AgentPublishFlowError(
        'construction_failed',
        '发布准备失败，请检查当前配置后重试。'
      );
    default:
      throw new AgentPublishFlowError('construction_failed', '发布准备没有正常完成，请稍后重试。');
  }
}

function isConstructionTerminal(run: ConstructionRun) {
  return ['succeeded', 'needs_resolution', 'blocked', 'cancelled', 'failed_permanent'].includes(
    run.status
  );
}

function defaultWait(delayMs: number) {
  return new Promise<void>((resolve) => globalThis.setTimeout(resolve, delayMs));
}

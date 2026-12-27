import { newEntityId } from '@keeco/ids';
import { requireDefaultAgentRuntimeHash } from '../platform-facilities.js';
import type { RunSubmit } from '@keeco/contracts';
import type { RunRecord } from '../domain/state.js';
import { isBindingIntact, type BoundTool, type ExecutionBinding } from './binding.js';
import type { SubmissionResolver } from './resolver.js';

/**
 * Execution publications — the Cordis-native replacement for the legacy
 * in-flight plugin hot-revision (docs/plans/2026-09-24-plugin-revision-cordis-design.md).
 *
 * A revision derives the NEXT publication from a running execution's approved
 * closure: the change set is re-resolved against current authority, sealed as
 * a new immutable binding, and recorded with the E01 approval summary. The
 * in-flight execution keeps its own sealed publication and runs it to
 * completion — nothing is hot-swapped. New triggers bind the latest approved
 * publication; reproduce/rollback derives again from any historical point.
 *
 * Chains are append-only: stored bindings are never rewritten; `superseded`
 * rows stay readable for audit; status moves forward only.
 */

export type PublicationStatus = 'draft' | 'approved' | 'superseded';

/** Same shape as call approvals (0089): approval is part of the authority record. */
export interface PublicationApproval {
  requestDigest: string;
  status: 'pending' | 'approved' | 'rejected';
  requestedAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
}

export interface ExecutionPublication {
  readonly publicationId: string;
  readonly tenantId: string;
  readonly agentId: string;
  readonly installationId: string;
  /** agent_executions row the chain is rooted at (provenance only). */
  readonly baseExecutionId: string;
  readonly parentPublicationId: string | null;
  /** One publication = one generation; root generation is 1. */
  readonly generation: number;
  /** Sealed immutable binding; rows are never rewritten. */
  readonly binding: ExecutionBinding;
  readonly closureDigest: string;
  readonly status: PublicationStatus;
  readonly approval: PublicationApproval | null;
  readonly createdBy: string;
  readonly createdAt: string;
}

export interface PublicationToolChange {
  /** 'modified' covers operation whitelist widen/narrow AND package re-pins. */
  readonly kind: 'added' | 'removed' | 'modified';
  readonly installationId: string;
  readonly packageKey: string;
  readonly packageVersion: string;
  readonly addedOperations: readonly string[];
  readonly removedOperations: readonly string[];
}

export interface PublicationChangeSet {
  readonly tools: readonly PublicationToolChange[];
  /** True when the derived binding sealed an identical plugin surface. */
  readonly empty: boolean;
}

const toolKey = (tool: BoundTool) =>
  tool.plugin ? `${tool.plugin.installationId}` : `builtin:${tool.capability}`;

/**
 * The change set a derivation commits to, computed between the parent (or the
 * base run's) sealed surface and the freshly resolved surface. Installations
 * are compared by exact pin (version + digest via the sealed binding content);
 * an operation whitelist widen/narrow is reported per installation.
 */
export function diffPublicationTools(
  base: readonly BoundTool[],
  next: readonly BoundTool[]
): PublicationChangeSet {
  const baseByKey = new Map(base.filter((t) => t.plugin).map((t) => [toolKey(t), t]));
  const nextByKey = new Map(next.filter((t) => t.plugin).map((t) => [toolKey(t), t]));
  const changes: PublicationToolChange[] = [];
  for (const [key, tool] of nextByKey) {
    const prior = baseByKey.get(key);
    if (!prior) {
      changes.push({
        kind: 'added',
        installationId: tool.plugin!.installationId,
        packageKey: tool.plugin!.packageKey,
        packageVersion: tool.plugin!.packageVersion,
        addedOperations: [...tool.operations],
        removedOperations: []
      });
      continue;
    }
    const added = tool.operations.filter((op) => !prior.operations.includes(op));
    const removed = prior.operations.filter((op) => !tool.operations.includes(op));
    const pinMoved =
      prior.plugin!.packageVersion !== tool.plugin!.packageVersion ||
      prior.plugin!.packageDigest !== tool.plugin!.packageDigest;
    if (added.length || removed.length || pinMoved) {
      changes.push({
        kind: 'modified',
        installationId: tool.plugin!.installationId,
        packageKey: tool.plugin!.packageKey,
        packageVersion: tool.plugin!.packageVersion,
        addedOperations: added,
        removedOperations: removed
      });
    }
  }
  for (const [key, tool] of baseByKey) {
    if (nextByKey.has(key)) continue;
    changes.push({
      kind: 'removed',
      installationId: tool.plugin!.installationId,
      packageKey: tool.plugin!.packageKey,
      packageVersion: tool.plugin!.packageVersion,
      addedOperations: [],
      removedOperations: [...tool.operations]
    });
  }
  return { tools: changes, empty: changes.length === 0 };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * The E01 approval summary for one publication: binds tenant, workspace,
 * submitting subject, execution closure, capability versions, the plugin pins
 * and operation whitelists (side-effect declarations live inside the sealed
 * closure), and the run generation — the same summary the call-approval
 * ledger (0089) uses per call, here per publication generation.
 */
export function publicationApprovalDigest(input: {
  tenantId: string;
  workspaceId: string;
  subject: { kind: string; id: string };
  baseExecutionId: string;
  parentPublicationId: string | null;
  generation: number;
  closureDigest: string;
}): string {
  return requireDefaultAgentRuntimeHash().sha256Hex(
    canonical({
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      subject: input.subject,
      baseExecutionId: input.baseExecutionId,
      parentPublicationId: input.parentPublicationId,
      generation: input.generation,
      closureDigest: input.closureDigest
    })
  );
}

/** Storage port. Rows are immutable except the forward-only status transition. */
export interface ExecutionPublicationStore {
  /**
   * Persists an approved publication and, in the SAME transaction, supersedes
   * the previously approved publications for the same tenant + agent +
   * installation (they stay readable for audit/reproduce).
   */
  createApproved(publication: ExecutionPublication): Promise<void>;
  get(tenantId: string, publicationId: string): Promise<ExecutionPublication | null>;
  latestApproved(
    tenantId: string,
    agentId: string,
    installationId: string
  ): Promise<ExecutionPublication | null>;
}

export type PublicationDeriveResult =
  | {
      ok: true;
      publication: ExecutionPublication;
      parent: ExecutionPublication | null;
      changes: PublicationChangeSet;
    }
  | { ok: false; reason: string; message: string };

export type PublicationTriggerSelection =
  | { ok: true; publication: ExecutionPublication | null }
  | { ok: false; status: number; code: string; message: string };

/**
 * Derivation authority: re-resolves the sealed surface against CURRENT
 * authority, seals the next generation, and records the approval summary.
 * The submission resolver is the same port the run service uses — production
 * composes it from the identity/agent-platform/plugin-platform/model-gateway
 * read services; this service adds no second resolution path.
 */
export class ExecutionPublicationService {
  constructor(
    private readonly options: {
      store: ExecutionPublicationStore;
      resolver: SubmissionResolver;
      now?: () => Date;
    }
  ) {}

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /**
   * Derives the next publication for the agent installation a run executes.
   * The deriving actor MUST be the run's owning user principal; the resolution
   * RE-RESOLVES (existing: null) so the change set reflects current authority
   * instead of inheriting stale pins silently.
   */
  async deriveFromExecution(input: {
    run: RunRecord;
    baseExecutionId: string;
    actor: { tenantId: string; userId: string };
  }): Promise<PublicationDeriveResult> {
    const { run, actor } = input;
    const binding = run.binding;
    const agent = binding?.agent ?? null;
    if (!binding || !agent || !isBindingIntact(binding)) {
      return {
        ok: false,
        reason: 'execution_configuration_immutable',
        message: '运行中的执行保留其已批准的发布版本；不会封存任何可派生内容。'
      };
    }
    const principal = run.input.principal ?? null;
    if (
      !principal ||
      principal.subject.kind !== 'user' ||
      principal.subject.id !== actor.userId ||
      principal.tenantId !== actor.tenantId
    ) {
      return {
        ok: false,
        reason: 'forbidden',
        message: '只有执行所有者可以派生下一个发布版本。'
      };
    }
    const submission: RunSubmit = {
      idempotencyKey: `derive:${run.id}`.slice(0, 200),
      prompt: run.input.prompt,
      tools: run.input.tools,
      ...(run.input.approvalMode ? { approvalMode: run.input.approvalMode } : {})
    };
    let resolution;
    try {
      resolution = await this.options.resolver.resolveForSubmission({
        submission,
        principal,
        scope: { tenantId: run.tenantId, workspaceId: run.workspaceId },
        agent: { agentId: agent.agentId, installationId: agent.installationId },
        existing: null
      });
    } catch {
      return {
        ok: false,
        reason: 'missing_service',
        message: '提交解析器失败，已拒绝派生（fail closed）。'
      };
    }
    if (!resolution.ok)
      return { ok: false, reason: resolution.reason, message: resolution.message };
    if (!isBindingIntact(resolution.binding)) {
      return {
        ok: false,
        reason: 'binding_digest_drift',
        message: '重新解析出的绑定未通过自身的完整性校验。'
      };
    }
    const nextBinding = resolution.binding;
    const parent = await this.options.store.latestApproved(
      run.tenantId,
      agent.agentId,
      agent.installationId
    );
    const base = parent?.binding ?? binding;
    const changes = diffPublicationTools(base.tools, nextBinding.tools);
    const generation = parent ? parent.generation + 1 : 1;
    const now = this.now();
    const publication: ExecutionPublication = {
      publicationId: newEntityId(),
      tenantId: run.tenantId,
      agentId: agent.agentId,
      installationId: agent.installationId,
      baseExecutionId: input.baseExecutionId,
      parentPublicationId: parent?.publicationId ?? null,
      generation,
      binding: nextBinding,
      closureDigest: nextBinding.closureDigest,
      status: 'approved',
      approval: {
        requestDigest: publicationApprovalDigest({
          tenantId: run.tenantId,
          workspaceId: run.workspaceId,
          subject: { kind: principal.subject.kind, id: principal.subject.id },
          baseExecutionId: input.baseExecutionId,
          parentPublicationId: parent?.publicationId ?? null,
          generation,
          closureDigest: nextBinding.closureDigest
        }),
        status: 'approved',
        requestedAt: now.toISOString(),
        decidedAt: now.toISOString(),
        decidedBy: actor.userId
      },
      createdBy: actor.userId,
      createdAt: now.toISOString()
    };
    await this.options.store.createApproved(publication);
    return { ok: true, publication, parent, changes };
  }

  /**
   * Trigger-side selection: a caller-pinned publication (reproduce/rollback —
   * approved or superseded rows both stay executable facts) or the latest
   * approved publication; null when the installation has no derived
   * publication and the trigger resolves fresh as before.
   */
  async resolveForTrigger(input: {
    tenantId: string;
    agentId: string;
    installationId: string;
    publicationId?: string | undefined;
  }): Promise<PublicationTriggerSelection> {
    if (input.publicationId) {
      const publication = await this.options.store.get(input.tenantId, input.publicationId);
      if (
        !publication ||
        publication.agentId !== input.agentId ||
        publication.installationId !== input.installationId
      ) {
        return {
          ok: false,
          status: 404,
          code: 'publication_not_found',
          message: '未找到该 Agent 安装对应的发布版本。'
        };
      }
      if (publication.status === 'draft') {
        return {
          ok: false,
          status: 409,
          code: 'publication_not_approved',
          message: '草稿发布版本不能被触发器绑定。'
        };
      }
      return { ok: true, publication };
    }
    const latest = await this.options.store.latestApproved(
      input.tenantId,
      input.agentId,
      input.installationId
    );
    return { ok: true, publication: latest };
  }
}

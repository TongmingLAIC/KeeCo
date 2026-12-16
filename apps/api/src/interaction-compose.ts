import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { HarnessError } from '@keeco/harness/runtime/types';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { CapabilityPermissions } from '@keeco/execution-plane';
/**
 * Interaction production composition adapters (WP07 slice A) — the glue the
 * composition root uses to mount the real browser-use capability:
 *
 * - OwnedAttachmentPort over the P13 artifact plane (tenant resolved through
 *   the identity directory, ownership checked on every open);
 * - AuthoritySource over the run ledger (run liveness + session revalidation,
 *   the same checks createLedgerNativeRunResolver performs);
 * - the per-run active-resource pointer the tool bridge needs because the
 *   browser.* tool schemas deliberately carry no resourceId input (§8: the
 *   model submits business arguments only — resource addressing is server
 *   state);
 * - the native tool spec/invoke projection for runtime.harness.
 *
 * Every adapter here is fail-closed: unknown owner, dead run or revoked
 * session refuses; nothing is inferred from absence.
 */

import type { ExecutionCommand, ExecutionReceipt } from '@keeco/contracts';
import type {
  ExecutionRuntimeContext,
  ExecutionTarget,
  InvocationContext,
  RunRecord,
  RunStore,
  ToolCapability
} from '@keeco/agent-runtime';
import { runDeadlineExceeded, toolUserArguments } from '@keeco/agent-runtime';
import type { ArtifactService } from '@keeco/artifacts';
import { interactionError } from '@keeco/interaction-contracts';
import type {
  AuthoritySource,
  InteractionKind,
  InteractionScope,
  InteractionStore,
  OwnedAttachmentPort
} from '@keeco/interaction-runtime';
import { RESOURCE_ACTIVE_SET } from '@keeco/interaction-runtime';
import type { NativeToolInvoker, NativeToolSpec } from '@keeco/execution-plane';
import { computerGrantRefusal, type KeeCoComputerGrant } from './interaction-availability.js';
import {
  preRunOpenError,
  verifyBrowserPreRun,
  type BrowserPreRunFacts
} from '@keeco/plugins/browser';
import {
  BROWSER_TOOL_WHITELIST,
  type BrowserToolContext,
  type ToolInvoke
} from '@keeco/plugins/browser';
import {
  COMPUTER_TOOL_WHITELIST,
  type ComputerToolContext,
  type ToolInvoke as ComputerToolInvoke
} from '@keeco/plugins/computer-use';

/** Trusted composition chooses the identity authority. Local hosts resolve
 * host owners; Web resolves cloud accounts. Neither accepts a caller's ID as
 * proof. The attachment boundary maps the verified subject to tenant/user. */
export interface InteractionIdentityDirectory {
  readonly kind: 'account' | 'local-owner';
  /** Server-side recheck of an account-session proof → authoritative account. */
  subjectOfAuthentication(auth: {
    kind: 'account-session';
    accountId: string;
    sessionId: string;
  }): Promise<string | null>;
  /** Compat resolution: legacy user subject → authoritative account. */
  subjectOfUser(userId: string): Promise<string | null>;
  /**
   * The account's canonical owner context {userId, tenantId} — the explicit
   * conversion the legacy USER-scoped artifact plane requires.
   */
  ownerContextOfSubject(subjectId: string): Promise<{ userId: string; tenantId: string } | null>;
}

/**
 * Owner-scoped attachment sink over the artifact plane. The interaction
 * domain addresses owners by authoritative ACCOUNT id; the artifact plane is
 * user-scoped (created_by attribution, per-tenant storage), so this port is
 * the one explicit compat boundary: each call converts account → owner
 * context through the directory (server-side, re-read every time) and
 * attributes the artifact to the account's owner user. A11 cross-account
 * refusal compares in the account space (two accounts never share an owner
 * user), reads re-resolve the reader before any byte moves, and the
 * idempotency key binds content to one account and execution/preview lifetime.
 * Concurrent captures coalesce; retired frames receive fresh identities.
 */
export function createArtifactOwnedAttachmentPort(input: {
  artifacts: ArtifactService;
  identity: InteractionIdentityDirectory;
}): OwnedAttachmentPort {
  const { artifacts, identity } = input;
  // Coalesce concurrent captures within one execution/preview lifetime.
  // Retired artifacts never resurrect; reappearing pixels receive a fresh
  // artifact id while the blob store still deduplicates their bytes.
  const writes = new Map<
    string,
    {
      key: string;
      pending: Promise<Awaited<ReturnType<ArtifactService['put']>>>;
      attachmentId?: string;
    }
  >();
  return {
    async write(write) {
      const owner = await identity.ownerContextOfSubject(write.ownerSubjectId);
      if (!owner) throw new Error('interaction_attachment_owner_unknown');
      const digest = write.digest.replace(/^sha256:/, '');
      const name = `browser-${digest.slice(0, 12)}`;
      if (
        write.bytes.byteLength !== write.byteSize ||
        createHash('sha256').update(write.bytes).digest('hex') !== digest
      )
        throw new Error('interaction_attachment_integrity_mismatch');
      const cacheKey = `${write.ownerSubjectId}:${write.runId}:${digest}`;
      let entry = writes.get(cacheKey);
      if (!entry) {
        const key = newEntityId();
        const pending = artifacts.put({
          tenantId: owner.tenantId,
          name,
          mediaType: write.mimeType,
          content: (async function* () {
            yield write.bytes;
          })(),
          createdBy: owner.userId,
          idempotencyKey: `interaction:${write.ownerSubjectId}:${write.runId}:${key}:sha256:${digest}`,
          expectedDigest: `sha256:${digest}`
        });
        entry = { key, pending };
        writes.set(cacheKey, entry);
        void pending.catch(() => {
          if (writes.get(cacheKey)?.key === key) writes.delete(cacheKey);
        });
      }
      const { record } = await entry.pending;
      const live = await artifacts.get(owner.tenantId, record.id);
      if (live.status !== 'available') {
        if (writes.get(cacheKey) === entry) writes.delete(cacheKey);
        return this.write(write);
      }
      entry.attachmentId = record.id;
      if (writes.size > 4096) {
        const oldest = [...writes].find(([key, value]) => key !== cacheKey && value.attachmentId);
        if (oldest) writes.delete(oldest[0]);
      }
      // A replayed key must be the same bytes AND the same declared metadata —
      // attachment identity is immutable content (same rule as document host).
      if (
        record.tenantId !== owner.tenantId ||
        record.createdBy !== owner.userId ||
        record.sizeBytes !== write.byteSize ||
        record.mediaType !== write.mimeType ||
        record.name !== name
      ) {
        throw new Error('interaction_attachment_idempotency_conflict');
      }
      return { attachmentId: record.id };
    },
    async open(open) {
      const reader = await identity.ownerContextOfSubject(open.asSubjectId);
      if (!reader) return { refused: 'not-found' as const };
      let opened: Awaited<ReturnType<ArtifactService['open']>>;
      try {
        opened = await artifacts.open(reader.tenantId, open.attachmentId);
      } catch {
        return { refused: 'not-found' as const };
      }
      if (opened.record.createdBy !== reader.userId || opened.record.status !== 'available') {
        return { refused: 'not-owner' as const };
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of opened.stream) {
        total += chunk.length;
        if (total > 128 * 1024 * 1024) throw new Error('interaction_attachment_oversize');
        chunks.push(chunk);
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      return {
        bytes,
        mimeType: opened.record.mediaType,
        digest: `sha256:${(opened.record.digest ?? '').replace(/^sha256:/, '')}`
      };
    },
    async remove(input) {
      const owner = await identity.ownerContextOfSubject(input.ownerSubjectId);
      if (!owner) throw new Error('interaction_attachment_owner_unknown');
      const record = await artifacts.get(owner.tenantId, input.attachmentId);
      if (record.createdBy !== owner.userId) throw new Error('interaction_attachment_not_owner');
      await artifacts.remove(owner.tenantId, input.attachmentId);
      for (const [key, entry] of writes)
        if (entry.attachmentId === input.attachmentId) writes.delete(key);
    }
  };
}

/** Authority facts derived from one ledger run — shared by the source below
 *  and the tool bridge so envelopes and admissions never drift apart. */
export interface LedgerAuthorityFacts {
  readonly subjectId: string;
  readonly policyRevision: string;
  readonly grantRef: string;
}

/** Resolve authority from a live run through its configured identity owner.
 * Local runs cannot substitute a cloud account proof; Web proofs are rechecked
 * by AccountParticipation. Legacy user IDs are only lookup inputs. */
export async function ledgerAuthorityFacts(
  run: RunRecord,
  directory: InteractionIdentityDirectory
): Promise<LedgerAuthorityFacts | null> {
  const principal = run.input.principal;
  if (!principal) return null;
  if (directory.kind === 'local-owner' && principal.accountAuthentication) return null;
  // Device resource use does not authorize remote browser/computer control.
  if (principal.accountAuthentication?.kind === 'device-resource') return null;
  let subjectId: string | null = null;
  if (principal.accountAuthentication) {
    subjectId = await directory.subjectOfAuthentication(principal.accountAuthentication);
  } else if (principal.subject.kind === 'user') {
    subjectId = await directory.subjectOfUser(principal.subject.id);
  }
  if (!subjectId) return null;
  const policyRevision = run.input.sessionContext
    ? `session-policy:${run.input.sessionContext.policyRevision}`
    : `run-authority:${run.authority}`;
  // P1 personal use: the run's sealed ledger binding IS the grant. A future
  // grant plane replaces this string, never the derivation path.
  return { subjectId, policyRevision, grantRef: `run:${run.id}` };
}

async function liveLedgerRun(
  runStore: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>,
  directory: InteractionIdentityDirectory,
  runId: string
): Promise<{ run: RunRecord; facts: LedgerAuthorityFacts; epoch: string } | null> {
  const run = await runStore.getRun(runId);
  if (!run?.binding || run.status !== 'running') return null;
  // Principal-less runs prove nothing; neither does a principal
  // whose authoritative account cannot be resolved (AGENTS.md subjectId
  // boundary — refuse, never fall back to another id space).
  const facts = await ledgerAuthorityFacts(run, directory);
  if (!facts) return null;
  let revalidated = true;
  if (run.input.sessionContext) {
    const verdict = await runStore.revalidateSessionRun?.(run.id);
    revalidated = verdict?.ok === true;
  }
  if (!revalidated) return null;
  return { run, facts, epoch: `running:${Number(run.updatedAt)}` };
}

/** Use the same live ledger and principal checks as browser input when restoring a run lease. */
export async function canResumeInteractionRun(
  runStore: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>,
  directory: InteractionIdentityDirectory,
  runId: string,
  subjectId: string,
  activeBrowsers: ActiveBrowserResources,
  activeComputers?: ActiveBrowserResources
) {
  const live = await liveLedgerRun(runStore, directory, runId);
  if (!live || live.facts.subjectId !== subjectId) return false;
  const key = activeResourceKey(live.run);
  return {
    onGranted(resource: { kind: string; id: string }) {
      if (resource.kind === 'browser') activeBrowsers.set(key, resource.id);
      if (resource.kind === 'computer') activeComputers?.set(key, resource.id);
    }
  };
}

/**
 * The production AuthoritySource: every boundary re-reads run
 * liveness and session authorization from the ledger — the same checks the
 * native run resolver performs, so an agent tool call and its authority
 * admission can never disagree about which run is live.
 */
export function createLedgerAuthoritySource(input: {
  runStore: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>;
  /** Authoritative account resolution (trusted identity boundary). */
  directory: InteractionIdentityDirectory;
}): AuthoritySource {
  return {
    async resolve({ runId }) {
      const live = await liveLedgerRun(input.runStore, input.directory, runId);
      if (!live) {
        return {
          refused: {
            kind: 'revoked',
            error: interactionError(
              'authorization_revoked',
              'the owning run is not live or its session authorization was revoked',
              false
            )
          }
        };
      }
      return {
        facts: { ...live.facts, selection: {} },
        epoch: live.epoch
      };
    },
    async currentEpoch(runId: string) {
      const live = await liveLedgerRun(input.runStore, input.directory, runId);
      // 'revoked' can never collide with a live epoch (those start with
      // 'running:'), so any cached fact from before the movement dies now.
      return live ? live.epoch : 'revoked';
    }
  };
}

/**
 * WP13 step 2 — the production BrowserPreRunFacts over the SAME ledger
 * faces the authority source reads: run liveness, the authoritative-account
 * proof recheck (a failed account-session recheck IS the login-expiry fact —
 * temporary expiry maps to a takeover request, never silent continuation) and
 * session revalidation, plus the run's own budget headroom and deadline. Every
 * branch fails closed; nothing is inferred from absence.
 */
export function createLedgerPreRunFacts(input: {
  runStore: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>;
  /** Authoritative account resolution (trusted identity boundary). */
  directory: InteractionIdentityDirectory;
  /** The node this process serves; liveness is re-checked per call. */
  localNodeId: string;
  /** True while this process holds a live interaction provider. */
  providerOnline: () => boolean;
  /**
   * Remote node liveness (WP08/WP11 control sessions). Absent until a node
   * registry is composed — then unknown nodes fail closed as offline.
   */
  nodeOnlineRemote?: (nodeId: string) => Promise<boolean>;
}): BrowserPreRunFacts {
  const { runStore, directory, localNodeId, providerOnline, nodeOnlineRemote } = input;
  return {
    async nodeOnline(nodeId) {
      if (nodeId === localNodeId) {
        return providerOnline()
          ? { ok: true }
          : {
              ok: false,
              code: 'precondition_node_offline',
              message: 'the local interaction provider is not composed in this process',
              recovery: 'reconfigure'
            };
      }
      if (!nodeOnlineRemote) {
        return {
          ok: false,
          code: 'precondition_node_offline',
          message: `unknown node ${nodeId}: no local provider and no remote node registry composed`,
          recovery: 'reconfigure'
        };
      }
      const online = await nodeOnlineRemote(nodeId).catch(() => false);
      return online
        ? { ok: true }
        : {
            ok: false,
            code: 'precondition_node_offline',
            message: `node ${nodeId} has no live control session`,
            recovery: 'retry'
          };
    },
    async runAuthority(runId) {
      const run = await runStore.getRun(runId);
      if (!run?.binding || run.status !== 'running') {
        return {
          ok: false,
          code: 'precondition_run_dead',
          message: 'the owning run is not live',
          recovery: 'reconfigure'
        };
      }
      const facts = await ledgerAuthorityFacts(run, directory);
      if (!facts) {
        // A presented account-session proof that no longer rechecks IS the
        // login-expiry fact (the directory re-reads the live account/session
        // rows); anything else unresolvable is an authorization fact.
        if (run.input.principal?.accountAuthentication) {
          return {
            ok: false,
            code: 'precondition_login_expired',
            message: 'the driving login is no longer valid — request a human takeover',
            recovery: 'takeover'
          };
        }
        return {
          ok: false,
          code: 'precondition_authorization_revoked',
          message: 'the run principal cannot be resolved to an authoritative account',
          recovery: 'reconfigure'
        };
      }
      if (run.input.sessionContext) {
        const verdict = await runStore.revalidateSessionRun?.(run.id);
        if (verdict && !verdict.ok) {
          return {
            ok: false,
            code: 'precondition_authorization_revoked',
            message: `${verdict.message} (reason: ${verdict.reason})`,
            recovery: 'reconfigure'
          };
        }
      }
      return { ok: true };
    },
    async runBudget(runId) {
      const run = await runStore.getRun(runId);
      // A missing/dead run is the authority check's failure to report —
      // budget never invents a second verdict for it.
      if (!run || run.status !== 'running') return { ok: true };
      if (runDeadlineExceeded(run, new Date())) {
        return {
          ok: false,
          code: 'precondition_deadline_passed',
          message: 'the run deadline has passed',
          recovery: 'reconfigure'
        };
      }
      const used = run.usage.callsCreated + (run.usage.childCallsReserved ?? 0);
      if (run.budget.maxCalls !== null && used >= run.budget.maxCalls) {
        return {
          ok: false,
          code: 'precondition_budget_exhausted',
          message: `the run call budget is exhausted (${used}/${run.budget.maxCalls} calls)`,
          recovery: 'reconfigure'
        };
      }
      return { ok: true };
    }
  };
}

/** Hard ceiling on tracked pointers; a run re-opening evicts its old entry. */
const ACTIVE_RESOURCES_MAX = 1024;

/**
 * Pointer scope (ADR-03: resource lifecycle is separate from the call's).
 * Runs inside one session share the active resource — turn 2 observes the
 * browser turn 1 opened (A03 cross-turn continuity); a session-less run
 * keeps per-run identity. The pointer only ROUTES; the interaction store
 * stays authoritative over resource lifetime, and every action still
 * re-admits its own run at the authority boundary.
 */
export function activeResourceKey(run: RunRecord): string {
  return run.input.sessionContext?.sessionId ?? run.id;
}

/**
 * The active browser resource per pointer key (§8 resource addressing). The
 * store stays authoritative — this pointer only routes tool calls that
 * arrive without a resourceId argument to the resource their scope opened
 * last. Restart-safe without guessing: a lost pointer first rehydrates from
 * the durable session ↔ resource association (the invoker's
 * `rehydrateResource`), and only a session with no association is told to
 * `browser.open` again — never a guessed resourceId.
 */
export class ActiveBrowserResources {
  private readonly byRun = new Map<string, string>();

  set(runId: string, resourceId: string): void {
    if (runId !== this.byRun.get(runId)) this.byRun.delete(runId);
    this.byRun.set(runId, resourceId);
    while (this.byRun.size > ACTIVE_RESOURCES_MAX) {
      const oldest = this.byRun.keys().next().value;
      if (oldest === undefined) break;
      this.byRun.delete(oldest);
    }
  }

  resourceIdFor(runId: string): string | undefined {
    return this.byRun.get(runId);
  }

  clear(runId: string): void {
    this.byRun.delete(runId);
  }
}

/**
 * The ④-2 association's read face turned into the invokers' rehydration
 * lookup (run-11 lesson): the session's newest LIVE resource of one family.
 * Kind-filtered so a browser pointer can never rehydrate to a computer
 * resource and vice versa; status-filtered to the active set so a closed or
 * quarantined resource is not resurrected into routing — the run is told to
 * open again instead. Newest association wins; null means "no association,
 * refuse honestly".
 */
export function createSessionResourceRehydrator(input: {
  /** Narrow read face only — the session pane's discovery query. */
  store: Pick<InteractionStore, 'listSessionResources'>;
  kind: InteractionKind;
}): (input: { sessionId: string; ownerSubjectId: string }) => Promise<string | null> {
  return async ({ sessionId, ownerSubjectId }) => {
    const records = await input.store.listSessionResources({
      ownerSubjectId,
      sessionId,
      limit: 8
    });
    const newest = records.find(
      (record) => record.kind === input.kind && RESOURCE_ACTIVE_SET.includes(record.status)
    );
    return newest?.id ?? null;
  };
}

const browserPresentation: Record<string, { operation: string; summary: string }> = {
  'browser.open': { operation: '打开网页', summary: '为任务打开浏览器，访问指定网页。' },
  'browser.observe': { operation: '查看页面', summary: '查看当前页面的内容、可操作元素及截图。' },
  'browser.read': { operation: '读取网页', summary: '读取当前网页的正文和页面信息。' },
  'browser.act': {
    operation: '操作网页',
    summary: '点击、填写、选择或滚动页面。提交表单等操作可能改变外部系统的数据。'
  },
  'browser.tabs': { operation: '管理标签页', summary: '查看、切换和管理任务使用的浏览器标签页。' },
  'browser.wait': { operation: '等待页面', summary: '等待页面加载或指定内容出现。' },
  'browser.files': { operation: '接收下载', summary: '将浏览器完成的下载保存为你可访问的附件。' },
  'browser.upload': { operation: '上传附件', summary: '把你有权使用的附件上传到当前网页。' },
  'browser.diagnostics': {
    operation: '诊断页面',
    summary: '读取页面错误和网络请求概况，帮助排查访问问题。'
  },
  'browser.close': { operation: '关闭浏览器', summary: '结束任务的浏览器使用并释放相关资源。' }
};

/** Invocation identity is assigned by sealed dispatch, never by the model. */
function browserModelSchema(
  tool: (typeof BROWSER_TOOL_WHITELIST)[number]
): Record<string, unknown> {
  if (tool.id !== 'browser.act') return tool.schema;
  const { invocationId: _trusted, ...properties } = tool.schema.properties as Record<
    string,
    unknown
  >;
  return {
    ...tool.schema,
    properties,
    required: (tool.schema.required as string[]).filter((key) => key !== 'invocationId')
  };
}

/** browser.* whitelist → native tool specs (sideEffect vocabulary mapping). */
export function browserNativeToolSpecs(): readonly NativeToolSpec[] {
  return BROWSER_TOOL_WHITELIST.map((tool) => ({
    id: tool.id,
    display: { provider: '浏览器', ...browserPresentation[tool.id]! },
    ...(tool.activity ? { activity: tool.activity } : {}),
    description: tool.description,
    schema: browserModelSchema(tool),
    sideEffect: tool.sideEffect === 'read' ? 'none' : 'external-unknown'
  }));
}

/**
 * The native invoke path: ledger run → tool context (scope from the run's
 * tenant/workspace, authority facts from the same derivation the authority
 * source uses) → whitelist invoke, maintaining the active-resource pointer on
 * open/close. The pointer is composition state keyed by session (falls back
 * to the run for session-less runs); the interaction store remains the only
 * authority over resource lifetime.
 *
 * browser.files additionally records its delivered files into the interaction
 * store keyed by the dispatch call id (the client-facing deliveryId for
 * receiveFiles). Recording is best-effort AFTER the primary result: the files
 * are already owner artifacts in the tool result and receipt attachmentIds,
 * so an index write failure must not turn a delivered download into a
 * reported tool failure.
 */
export function createBrowserToolInvoker(input: {
  /** Native Harness call IDs are external protocol tokens. The host resolves
   * them to a durable UUIDv7 invocation; legacy ledger dispatch already has one. */
  invocationIdFor?: (input: {
    runId: string;
    callId: string;
    capability: string;
    args: Record<string, unknown>;
  }) => Promise<string>;
  permissions?: Pick<CapabilityPermissions, 'assertCall'>;
  recordPage?: (resourceId: string, runId: string, url: unknown) => Promise<void>;
  discardPage?: (resourceId: string) => Promise<void>;
  invoke: ToolInvoke;
  activeResources: ActiveBrowserResources;
  /** Authoritative account resolution (trusted identity boundary). */
  directory: InteractionIdentityDirectory;
  /** WP09 文件接收: persists per-file delivery rows for the owner surfaces. */
  recordDeliveries?: (input: {
    callId: string;
    resourceId: string;
    ownerSubjectId: string;
    files: Array<{ attachmentId: string; filename: string; byteSize: number }>;
  }) => Promise<void>;
  /**
   * Browser Use ④-2: persists the explicit session ↔ resource association at
   * browser.open. Only session-scoped runs associate (session-less runs keep
   * per-run identity, like the routing pointer above). Best-effort AFTER the
   * primary result, same discipline as recordDeliveries — the browser is
   * already open for the run; an index write failure must not fail the call.
   */
  recordSessionResource?: (input: {
    sessionId: string;
    resourceId: string;
    ownerSubjectId: string;
  }) => Promise<void>;
  /**
   * Pointer rehydration from the DURABLE ④-2 association (run-11 lesson): the
   * in-process routing pointer dies with the process, but the session's
   * explicitly associated resource survives in the store. On a pointer miss
   * for a session-scoped run, this returns the session's newest live
   * resource id (rehydrating the pointer), or null (the run must open one).
   * This is NOT a guessed resourceId — it is the exact association open
   * recorded; a stale hit still fails honestly at the authority boundary.
   */
  rehydrateResource?: (input: {
    sessionId: string;
    ownerSubjectId: string;
  }) => Promise<string | null>;
  /**
   * WP13 step 2: pre-TASK gate at browser.open — node online, run
   * authority (login expiry → takeover), budget/deadline headroom. A failed
   * check raises the service's refusal WITHOUT invoking the tool:
   * no resource row is created, nothing is quarantined, and the refusal is
   * the synchronous, model-visible truth (不伪报后台执行). Subsequent calls in
   * an already-open task stay under the per-call authority boundaries.
   */
  preRun?: { facts: BrowserPreRunFacts; nodeId: string };
}): NativeToolInvoker {
  const {
    invoke,
    activeResources,
    directory,
    recordDeliveries,
    recordSessionResource,
    rehydrateResource,
    preRun
  } = input;
  return async (id, args, run, _signal, dispatch) => {
    _signal?.throwIfAborted();
    await input.permissions?.assertCall(run, id, args, dispatch?.callId);
    const facts = await ledgerAuthorityFacts(run, directory);
    if (!facts) throw new Error('browser_run_principal_required');
    const pointerKey = activeResourceKey(run);
    let resourceId: string | undefined;
    if (id !== 'browser.open') {
      resourceId = activeResources.resourceIdFor(pointerKey);
      if (!resourceId) {
        // A CP restart clears the in-process pointer while the session's
        // resource lives on — rehydrate from the durable association before
        // refusing (run-11 C: the association table exists exactly so "an
        // API restart does not lose the relationship", yet nothing read it
        // back on the tool path). Session-less runs keep per-run identity.
        const sessionId = run.input.sessionContext?.sessionId;
        if (rehydrateResource && sessionId) {
          try {
            const rehydrated = await rehydrateResource({
              sessionId,
              ownerSubjectId: facts.subjectId
            });
            if (rehydrated) {
              activeResources.set(pointerKey, rehydrated);
              resourceId = rehydrated;
            }
          } catch {
            // Lookup failure only — fall through to the honest refusal.
          }
        }
        if (!resourceId)
          throw new HarnessError(
            'browser_resource_required: connect the current tab, or call browser.open if a fresh tab is suitable. Repeating a tab operation will not establish a connection.',
            'browser_resource_required'
          );
      }
    }
    if (id === 'browser.open' && preRun) {
      const verdict = await verifyBrowserPreRun(preRun.facts, {
        nodeId: preRun.nodeId,
        runId: run.id
      });
      if (!verdict.ok) throw browserToolError(preRunOpenError(verdict).error, true);
    }
    const context: BrowserToolContext = {
      scope: { tenantId: run.tenantId, workspaceId: run.workspaceId } satisfies InteractionScope,
      run: { runId: run.id, ...facts },
      ...(id === 'browser.open' && args.temporary === true && _signal ? { signal: _signal } : {}),
      ...(resourceId === undefined ? {} : { resourceId })
    };
    const invocationArgs =
      (id === 'browser.act' || id === 'computer.act') && dispatch
        ? {
            ...args,
            invocationId: input.invocationIdFor
              ? await input.invocationIdFor({
                  runId: run.id,
                  callId: dispatch.callId,
                  capability: id,
                  args
                })
              : dispatch.callId
          }
        : args;
    const result = await invoke(id, invocationArgs, context);
    try {
      await input.permissions?.assertCall(run, id, args, dispatch?.callId);
      _signal?.throwIfAborted();
      if (id === 'browser.open' && result.opened === true && typeof result.resourceId === 'string')
        await input.recordPage?.(
          result.resourceId,
          run.id,
          (result.navigation as { url?: string } | null)?.url
        );
    } catch (cause) {
      if (id === 'browser.open' && result.opened === true && typeof result.resourceId === 'string')
        await input.discardPage?.(result.resourceId);
      throw cause;
    }
    if (result.error) throw browserToolError(result.error, result.dispatchRefused);
    if (id === 'browser.open' && result['opened'] === true) {
      const resourceId = result['resourceId'];
      if (typeof resourceId === 'string') {
        activeResources.set(pointerKey, resourceId);
        const sessionId = run.input.sessionContext?.sessionId;
        if (recordSessionResource && sessionId) {
          try {
            await recordSessionResource({
              sessionId,
              resourceId,
              ownerSubjectId: facts.subjectId
            });
          } catch {
            // Association write only — see the doc comment above.
          }
        }
      }
    }
    if (id === 'browser.close') activeResources.clear(pointerKey);
    if (recordDeliveries && dispatch && id === 'browser.files' && resourceId) {
      const files = deliveredFilesOf(result);
      if (files.length) {
        try {
          await recordDeliveries({
            callId: dispatch.callId,
            resourceId,
            ownerSubjectId: facts.subjectId,
            files
          });
        } catch {
          // Index write failure only — see the doc comment above.
        }
      }
    }
    return id === 'browser.observe' && resourceId ? { ...result, resourceId } : result;
  };
}

function browserToolError(
  error: { code: string; message: string; recovery: string },
  dispatchRefused = false
): HarnessError {
  // The ledger treats failed writes conservatively. Only a refusal before
  // provisioning proves no browser or external request was started.
  const code =
    error.code === 'resource_busy' && error.recovery === 'restore_browser_connection'
      ? 'browser_lease_unavailable'
      : error.code === 'resource_busy' && error.recovery === 'wait_for_browser_handback'
        ? 'browser_control_held'
        : error.code;
  return new HarnessError(JSON.stringify(error), dispatchRefused ? 'DISPATCH_REFUSED' : code);
}

/** Delivered entries of a browser.files result, defensively typed. */
function deliveredFilesOf(
  result: Record<string, unknown>
): Array<{ attachmentId: string; filename: string; byteSize: number }> {
  const deliveries = Array.isArray(result['deliveries']) ? result['deliveries'] : [];
  const files: Array<{ attachmentId: string; filename: string; byteSize: number }> = [];
  for (const entry of deliveries) {
    if (!entry || typeof entry !== 'object') continue;
    const candidate = entry as {
      outcome?: unknown;
      attachmentId?: unknown;
      filename?: unknown;
      byteSize?: unknown;
    };
    if (candidate.outcome !== 'delivered') continue;
    if (
      typeof candidate.attachmentId !== 'string' ||
      typeof candidate.filename !== 'string' ||
      typeof candidate.byteSize !== 'number'
    )
      continue;
    files.push({
      attachmentId: candidate.attachmentId,
      filename: candidate.filename,
      byteSize: candidate.byteSize
    });
  }
  return files;
}

/**
 * The browser.* capability ids in whitelist order — the session default tool
 * list (and any explicit selection) names exactly these; admission resolves
 * them through the target below, execution through the native tool bridge.
 */
export const browserCapabilityIds: readonly string[] = BROWSER_TOOL_WHITELIST.map(
  (tool) => tool.id
);

/**
 * The ledger-dispatch ExecutionTarget for the browser.* capabilities — the
 * same two roles NativeAgentTools plays for its own ids:
 *
 * - ADMISSION: the binding authority's toolFacts requires a hub target that
 *   DECLARES every sealed capability (describeCapability below);
 * - EXECUTION: session runs with legacy-ledger coverage dispatch their tool
 *   calls through target.execute, so the command contract here mirrors
 *   NativeAgentTools.executeCommand exactly (invocation envelope validation,
 *   run liveness/binding/session revalidation, committed-call arguments).
 *
 * The invoker is bound lazily (the provider composes after the target joins
 * the hub) and shares the SAME active-resource pointer as the harness
 * ToolRuntime bridge, so both dispatch paths address one resource set.
 */
export interface BrowserToolTargetDeps {
  readonly store: RunStore;
  /** Lazy because composition order differs; fail closed until bound. */
  readonly invoke: () => NativeToolInvoker | null;
}

export class BrowserToolTarget implements ExecutionTarget {
  readonly id = 'browser-tools';
  readonly kind = 'local-trusted' as const;
  readonly trusted = true;

  constructor(private readonly deps: BrowserToolTargetDeps) {}

  canExecute(capabilityId: string): boolean {
    return BROWSER_TOOL_WHITELIST.some((tool) => tool.id === capabilityId);
  }

  describeCapability(capabilityId: string): ToolCapability | null {
    const tool = BROWSER_TOOL_WHITELIST.find((candidate) => candidate.id === capabilityId);
    if (!tool) return null;
    return {
      id: tool.id,
      version: '1.0.0',
      sideEffect: tool.sideEffect === 'read' ? 'none' : 'external-unknown',
      description: tool.description,
      inputSchema: browserModelSchema(tool),
      ...(tool.activity ? { activity: tool.activity } : {}),
      async run() {
        throw new Error('Browser tools require sealed dispatch');
      }
    };
  }

  async execute(
    command: ExecutionCommand,
    runtime?: ExecutionRuntimeContext
  ): Promise<ExecutionReceipt> {
    const base = { attemptId: command.attemptId, leaseGeneration: command.leaseGeneration };
    try {
      runtime?.signal?.throwIfAborted();
      const spec = BROWSER_TOOL_WHITELIST.find((tool) => tool.id === command.capabilityId);
      const invoke = this.deps.invoke();
      if (!spec || !invoke || command.capabilityVersion !== '1.0.0')
        throw new Error('browser_tool_unavailable');
      const invocation = command.input['invocation'] as InvocationContext | undefined;
      if (
        !invocation ||
        invocation.callId !== command.callId ||
        invocation.attemptId !== command.attemptId ||
        invocation.generation !== command.leaseGeneration
      )
        throw new Error('browser_tool_invocation_invalid');
      const run = await this.deps.store.getRun(invocation.runId);
      if (
        !run?.binding ||
        run.status !== 'running' ||
        run.leaseGeneration !== command.leaseGeneration ||
        run.binding.closureDigest !== invocation.bindingDigest ||
        run.tenantId !== invocation.principal.tenantId ||
        run.workspaceId !== invocation.principal.workspaceId ||
        run.input.principal?.subject.id !== invocation.principal.subjectId ||
        run.input.principal?.subject.kind !== invocation.principal.subjectKind ||
        !run.binding.tools.some(
          (entry) =>
            entry.capability === command.capabilityId &&
            entry.capabilityVersion === command.capabilityVersion
        )
      )
        throw new Error('browser_tool_binding_invalid');
      if (run.input.sessionContext && !(await this.deps.store.revalidateSessionRun?.(run.id))?.ok)
        throw new Error('session_authorization_revoked');
      const call = (await this.deps.store.listCalls(run.id, ['dispatched'])).find(
        (entry) =>
          entry.id === command.callId &&
          entry.capabilityId === command.capabilityId &&
          entry.generation === command.leaseGeneration
      );
      if (!call) throw new Error('browser_tool_call_invalid');
      // Arguments come from the committed call, not a caller-supplied envelope;
      // schema admission stays with the service-side whitelist invoke.
      const output = await invoke(spec.id, toolUserArguments(call.input), run, runtime?.signal, {
        callId: command.callId
      });
      runtime?.signal?.throwIfAborted();
      return {
        ...base,
        outcome: 'succeeded',
        output,
        effectReport: {
          sideEffect: spec.sideEffect === 'read' ? 'none' : 'external-unknown',
          completed: true
        }
      };
    } catch (error) {
      return {
        ...base,
        outcome: 'failed',
        error: {
          code:
            error instanceof HarnessError
              ? error.code
              : error instanceof Error
                ? error.message.slice(0, 60)
                : 'browser_tool_failed',
          message: error instanceof Error ? error.message : 'Browser tool failed'
        },
        effectReport: { sideEffect: 'none', completed: false }
      };
    }
  }
}

// ---------------------------------------------------------------------------
// WP08 computer-use composition adapters — one business slice down from the
// browser family, same discipline: whitelist projection, ledger-dispatch
// target, native invoke path over the SAME account directory and authority
// facts. The two omissions versus the browser invoker are deliberate and
// honest: no per-call file-delivery recording (the computer family has no
// download surface) and no A24 pre-run gate yet (that facts port is WP13's
// browser slice; the computer one lands with its own node/liveness facts —
// until then computer.open relies on the service's own capacity/authority
// checks only, recorded as an open scope gap, not silently equivalent).
// The pointer map class above is family-agnostic behavior (a bounded
// run→resourceId LRU); computer keeps its OWN instance so a run may hold
// one browser AND one computer resource without the pointers clobbering
// each other.
// ---------------------------------------------------------------------------

/** computer.* whitelist → native tool specs (sideEffect vocabulary mapping). */
export function computerNativeToolSpecs(): readonly NativeToolSpec[] {
  return COMPUTER_TOOL_WHITELIST.map((tool) => ({
    id: tool.id,
    description: tool.description,
    schema: tool.schema as Record<string, unknown>,
    sideEffect: tool.sideEffect === 'read' ? 'none' : 'external-unknown'
  }));
}

/**
 * The computer.* capability ids in whitelist order — they join the default
 * session face exactly when the composition root verified the pinned driver
 * AND the planes exist (see app.ts: one boolean gates target, face and
 * plugin together, so the face never seals tools no invoker can serve).
 */
export const computerCapabilityIds: readonly string[] = COMPUTER_TOOL_WHITELIST.map(
  (tool) => tool.id
);

/**
 * The native invoke path for computer.* — the browser invoker's shape over
 * the computer whitelist: ledger facts (authoritative subjectId, §account
 * boundary), pointer routing for resourceId-less calls, durable
 * session↔resource association at computer.open. No delivery recording (no
 * file surface), no pre-run gate yet (see the block comment above).
 */
export function createComputerToolInvoker(input: {
  invocationIdFor?: Parameters<typeof createBrowserToolInvoker>[0]['invocationIdFor'];
  discardResource?: (resourceId: string) => Promise<void>;
  permissions?: Pick<CapabilityPermissions, 'assertCall'>;
  invoke: ComputerToolInvoke;
  activeResources: ActiveBrowserResources;
  /** Authoritative account resolution (trusted identity boundary). */
  directory: InteractionIdentityDirectory;
  /**
   * Browser Use ④-2 discipline applied family-wide: persist the explicit
   * session ↔ resource association at computer.open. Best-effort AFTER the
   * primary result — the resource is already open for the run; an index
   * write failure must not fail the call.
   */
  recordSessionResource?: (input: {
    sessionId: string;
    resourceId: string;
    ownerSubjectId: string;
  }) => Promise<void>;
  /**
   * Pointer rehydration from the durable ④-2 association — the browser
   * invoker's run-11 lesson applied family-wide: a CP restart clears the
   * routing pointer while the session's explicitly associated resource
   * lives on. Returns the session's newest live computer resource id, or
   * null (the run must open one). A stale hit still fails honestly at the
   * authority boundary; this is never a guessed resourceId.
   */
  rehydrateResource?: (input: {
    sessionId: string;
    ownerSubjectId: string;
  }) => Promise<string | null>;
  /**
   * Account KeeCo grant for this exact capability and executor. Missing,
   * denied, revoked or unreadable grants refuse before the driver is called.
   * Full-access task mode does not replace this grant.
   */
  keecoGrant?: (input: {
    accountId: string;
    capability: string;
    run: RunRecord;
  }) => Promise<KeeCoComputerGrant>;
}): NativeToolInvoker {
  const { invoke, activeResources, directory, recordSessionResource, rehydrateResource } = input;
  return async (id, args, run, _signal, dispatch) => {
    _signal?.throwIfAborted();
    await input.permissions?.assertCall(run, id, args, dispatch?.callId);
    const facts = await ledgerAuthorityFacts(run, directory);
    if (!facts) throw new Error('computer_run_principal_required');
    let grant: KeeCoComputerGrant;
    try {
      grant = input.keecoGrant
        ? await input.keecoGrant({ accountId: facts.subjectId, capability: id, run })
        : 'unset';
    } catch {
      grant = 'unknown';
    }
    if (grant !== 'granted') throw new Error(computerGrantRefusal(grant));
    const pointerKey = activeResourceKey(run);
    let resourceId: string | undefined;
    if (id !== 'computer.open') {
      resourceId = activeResources.resourceIdFor(pointerKey);
      if (!resourceId) {
        // Rehydrate from the durable session ↔ resource association before
        // refusing — the browser invoker's run-11 discipline (an API restart
        // must not strand an open task). Session-less runs keep per-run
        // identity.
        const sessionId = run.input.sessionContext?.sessionId;
        if (rehydrateResource && sessionId) {
          try {
            const rehydrated = await rehydrateResource({
              sessionId,
              ownerSubjectId: facts.subjectId
            });
            if (rehydrated) {
              activeResources.set(pointerKey, rehydrated);
              resourceId = rehydrated;
            }
          } catch {
            // Lookup failure only — fall through to the honest refusal.
          }
        }
        if (!resourceId)
          throw new Error('computer_resource_required: open a computer resource first');
      }
    }
    const context: ComputerToolContext = {
      scope: { tenantId: run.tenantId, workspaceId: run.workspaceId } satisfies InteractionScope,
      run: { runId: run.id, ...facts },
      ...(resourceId === undefined ? {} : { resourceId })
    };
    const invocationArgs =
      id === 'computer.act' && dispatch
        ? {
            ...args,
            invocationId: input.invocationIdFor
              ? await input.invocationIdFor({
                  runId: run.id,
                  callId: dispatch.callId,
                  capability: id,
                  args
                })
              : dispatch.callId
          }
        : args;
    _signal?.throwIfAborted();
    const result = await invoke(id, invocationArgs, context);
    try {
      await input.permissions?.assertCall(run, id, args, dispatch?.callId);
      _signal?.throwIfAborted();
      if (
        result.withheld ||
        (await input.keecoGrant?.({ accountId: facts.subjectId, capability: id, run })) !==
          'granted'
      )
        throw new HarnessError('电脑操作授权已失效，结果已保留在宿主。', 'authorization_revoked');
    } catch (error) {
      if (id === 'computer.open' && result.opened === true && typeof result.resourceId === 'string')
        await input.discardResource?.(result.resourceId);
      throw error;
    }
    if (id === 'computer.open' && result['opened'] === true) {
      const openedId = result['resourceId'];
      if (typeof openedId === 'string') {
        activeResources.set(pointerKey, openedId);
        const sessionId = run.input.sessionContext?.sessionId;
        if (recordSessionResource && sessionId) {
          try {
            await recordSessionResource({
              sessionId,
              resourceId: openedId,
              ownerSubjectId: facts.subjectId
            });
          } catch {
            // Association write only — see the doc comment above.
          }
        }
      }
    }
    if (id === 'computer.close' && !result.error) activeResources.clear(pointerKey);
    return result;
  };
}

export interface ComputerToolTargetDeps {
  readonly store: RunStore;
  /** Lazy because composition order differs; fail closed until bound. */
  readonly invoke: () => NativeToolInvoker | null;
}

/**
 * The ledger-dispatch ExecutionTarget for computer.* — the same two roles as
 * BrowserToolTarget (binding-time capability declaration + sealed dispatch
 * execution for legacy-ledger session runs), the same command contract as
 * NativeAgentTools.executeCommand (invocation envelope validation, run
 * liveness/binding/session revalidation, committed-call arguments). Kept a
 * separate class rather than a shared generic: the two families' error
 * vocabularies and whitelists are independently reviewed surfaces.
 */
export class ComputerToolTarget implements ExecutionTarget {
  readonly id = 'computer-tools';
  readonly kind = 'local-trusted' as const;
  readonly trusted = true;

  constructor(private readonly deps: ComputerToolTargetDeps) {}

  canExecute(capabilityId: string): boolean {
    return COMPUTER_TOOL_WHITELIST.some((tool) => tool.id === capabilityId);
  }

  describeCapability(capabilityId: string): ToolCapability | null {
    const tool = COMPUTER_TOOL_WHITELIST.find((candidate) => candidate.id === capabilityId);
    if (!tool) return null;
    return {
      id: tool.id,
      version: '1.0.0',
      sideEffect: tool.sideEffect === 'read' ? 'none' : 'external-unknown',
      description: tool.description,
      inputSchema: tool.schema,
      async run() {
        throw new Error('Computer tools require sealed dispatch');
      }
    };
  }

  async execute(
    command: ExecutionCommand,
    runtime?: ExecutionRuntimeContext
  ): Promise<ExecutionReceipt> {
    const base = { attemptId: command.attemptId, leaseGeneration: command.leaseGeneration };
    try {
      runtime?.signal?.throwIfAborted();
      const spec = COMPUTER_TOOL_WHITELIST.find((tool) => tool.id === command.capabilityId);
      const invoke = this.deps.invoke();
      if (!spec || !invoke || command.capabilityVersion !== '1.0.0')
        throw new Error('computer_tool_unavailable');
      const invocation = command.input['invocation'] as InvocationContext | undefined;
      if (
        !invocation ||
        invocation.callId !== command.callId ||
        invocation.attemptId !== command.attemptId ||
        invocation.generation !== command.leaseGeneration
      )
        throw new Error('computer_tool_invocation_invalid');
      const run = await this.deps.store.getRun(invocation.runId);
      if (
        !run?.binding ||
        run.status !== 'running' ||
        run.leaseGeneration !== command.leaseGeneration ||
        run.binding.closureDigest !== invocation.bindingDigest ||
        run.tenantId !== invocation.principal.tenantId ||
        run.workspaceId !== invocation.principal.workspaceId ||
        run.input.principal?.subject.id !== invocation.principal.subjectId ||
        run.input.principal?.subject.kind !== invocation.principal.subjectKind ||
        !run.binding.tools.some(
          (entry) =>
            entry.capability === command.capabilityId &&
            entry.capabilityVersion === command.capabilityVersion
        )
      )
        throw new Error('computer_tool_binding_invalid');
      if (run.input.sessionContext && !(await this.deps.store.revalidateSessionRun?.(run.id))?.ok)
        throw new Error('session_authorization_revoked');
      const call = (await this.deps.store.listCalls(run.id, ['dispatched'])).find(
        (entry) =>
          entry.id === command.callId &&
          entry.capabilityId === command.capabilityId &&
          entry.generation === command.leaseGeneration
      );
      if (!call) throw new Error('computer_tool_call_invalid');
      // Arguments come from the committed call, not a caller-supplied envelope;
      // schema admission stays with the service-side whitelist invoke.
      const output = await invoke(spec.id, toolUserArguments(call.input), run, runtime?.signal, {
        callId: command.callId
      });
      runtime?.signal?.throwIfAborted();
      return {
        ...base,
        outcome: 'succeeded',
        output,
        effectReport: {
          sideEffect: spec.sideEffect === 'read' ? 'none' : 'external-unknown',
          completed: true
        }
      };
    } catch (error) {
      return {
        ...base,
        outcome: 'failed',
        error: {
          code: error instanceof Error ? error.message.slice(0, 60) : 'computer_tool_failed',
          message: error instanceof Error ? error.message : 'Computer tool failed'
        },
        effectReport: { sideEffect: 'none', completed: false }
      };
    }
  }
}

/** The interaction queue rechecks the SAME permission decision at call,
 * dequeue, node execution and publication. Async context is per trusted call;
 * it is never sourced from tool arguments or shared across accounts. */
export function createInteractionPermissionBoundary(
  permissions: Pick<CapabilityPermissions, 'assertCall'>
) {
  const calls = new AsyncLocalStorage<{ runId: string; check: () => Promise<unknown> }>();
  const valid = async (runId: string) => {
    const call = calls.getStore();
    // Non-agent user-control paths retain the view/controller authority.
    if (!call) return true;
    if (call.runId !== runId) return false;
    try {
      await call.check();
      return true;
    } catch {
      return false;
    }
  };
  return {
    authority(source: AuthoritySource): AuthoritySource {
      return {
        async resolve(input) {
          if (!(await valid(input.runId)))
            return {
              refused: {
                kind: 'revoked',
                error: interactionError(
                  'authorization_revoked',
                  'System capability authorization changed',
                  false
                )
              }
            };
          return source.resolve(input);
        },
        async currentEpoch(runId) {
          return (await valid(runId))
            ? source.currentEpoch(runId)
            : 'capability-authorization-revoked';
        }
      };
    },
    invoker(invoke: NativeToolInvoker): NativeToolInvoker {
      return async (id, args, run, signal, dispatch) => {
        const check = () => permissions.assertCall(run, id, args, dispatch?.callId);
        await check();
        return calls.run({ runId: run.id, check }, async () => {
          const result = await invoke(id, args, run, signal, dispatch);
          await check();
          return result;
        });
      };
    }
  };
}

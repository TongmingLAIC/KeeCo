import { jsonDomainDeepEqual as isDeepStrictEqual } from '@keeco/contracts/json-domain';
import { Service, type Context, type Plugin } from '@keeco/cordis';
import type { MemoryCallRecord } from '@keeco/contracts';
import { validNativeModelEntry, validModelDispatchInput, type RunLedgerPort } from '@keeco/harness';
import {
  projectReferenceAssembly,
  type AgentReferenceAssembly,
  type RunStore
} from '@keeco/agent-runtime/portable';
import {
  contentVisible,
  SessionItemProjection,
  readingPositionOf,
  type SessionStore,
  type SessionProjectionStore
} from '@keeco/plugins/sessions';
import {
  hasSkillContext,
  memoryMaterialDigest,
  memorySkillContinuity,
  parseResourceMemoryMaterials,
  type ResourceMemoryProvider,
  type ResourceMemoryMaterials
} from '@keeco/plugins/memory/portable';

export interface MemoryCallReader {
  read(
    actor: { tenantId: string; userId: string },
    sessionId: string,
    itemId: string
  ): Promise<MemoryCallRecord>;
}
export interface MemoryCallOptions {
  sessions: SessionStore & SessionProjectionStore;
  runs: Pick<RunStore, 'getRun'>;
  ledger: Pick<RunLedgerPort, 'loadCorrelations'>;
  memory: () => ResourceMemoryProvider | null;
}
export class MemoryCallError extends Error {
  constructor(
    readonly code:
      | 'memory_call_denied'
      | 'memory_call_changed'
      | 'memory_call_invalid'
      | 'memory_call_unavailable'
  ) {
    super(code);
  }
}
declare module '@keeco/cordis' {
  interface Context {
    memoryCalls: MemoryCallService;
  }
}
const object = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** Read-only projection: Session owns visibility, the ledger owns call facts, Memory owns sources. */
export class MemoryCallService extends Service implements MemoryCallReader {
  private readonly lifetime = new AbortController();
  private readonly projection: SessionItemProjection;
  constructor(
    ctx: Context,
    private readonly options: MemoryCallOptions
  ) {
    super(ctx, 'memoryCalls');
    this.projection = new SessionItemProjection({ store: options.sessions });
    ctx.effect(() => () => this.lifetime.abort());
  }
  async read(
    actor: { tenantId: string; userId: string },
    sessionId: string,
    itemId: string
  ): Promise<MemoryCallRecord> {
    return (await this.inspect(actor, sessionId, itemId)).record;
  }
  async readForRecall(
    actor: { tenantId: string; userId: string },
    sessionId: string,
    itemId: string,
    skillEntries: readonly string[]
  ) {
    const { record, assembly, run } = await this.inspect(actor, sessionId, itemId);
    const principal = run.input.principal;
    if (
      record.state !== 'entered' ||
      record.outcome !== 'succeeded' ||
      record.restricted ||
      principal?.subject.kind !== 'user' ||
      principal.subject.id !== actor.userId
    )
      return null;
    if (!assembly || !hasSkillContext(skillEntries)) return { record, continuity: undefined };
    try {
      const scope = { tenantId: run.tenantId, workspaceId: run.workspaceId };
      projectReferenceAssembly({ runId: run.id, sessionId, scope, principal }, assembly);
      return { record, continuity: await memorySkillContinuity(skillEntries, assembly.references) };
    } catch {
      // An invalid optional reference cannot supply continuity or affect inspection of memory.
      return { record, continuity: undefined };
    }
  }
  private async inspect(
    actor: { tenantId: string; userId: string },
    sessionId: string,
    itemId: string
  ) {
    const signal = this.lifetime.signal;
    signal.throwIfAborted();
    const { sessions, runs, ledger } = this.options;
    const authorize = async () => {
      const session = await sessions.getSession(actor, sessionId);
      if (!session || session.lifecycle === 'tombstoned')
        throw new MemoryCallError('memory_call_denied');
      const position = readingPositionOf(
        session,
        await sessions.listMemberships(actor, sessionId),
        'human',
        actor.userId
      );
      if (!position) throw new MemoryCallError('memory_call_denied');
      // A committed event may reach the client before its separate items read.
      // Reconcile the same authoritative log only after establishing read access;
      // absence or audience denial below is still a real refusal, never a retry.
      await this.projection.advance(actor, sessionId);
      const items = await sessions.readItemEvidence?.(actor, sessionId, [itemId]);
      const item = items?.length === 1 ? items[0] : undefined;
      const seq = item?.payload.sourceInputSeq ?? item?.payload.inputSeq;
      if (
        !position ||
        !item ||
        item.itemId !== itemId ||
        item.sessionId !== sessionId ||
        !item.fingerprint ||
        item.kind !== 'call' ||
        item.payload.kind !== 'model' ||
        !contentVisible(position, item.audience, typeof seq === 'number' ? seq : null) ||
        typeof item.payload.runId !== 'string' ||
        typeof item.payload.callId !== 'string'
      )
        throw new MemoryCallError('memory_call_denied');
      const run = await runs.getRun(item.payload.runId);
      if (
        !run ||
        run.id !== item.payload.runId ||
        run.tenantId !== actor.tenantId ||
        run.input.sessionContext?.sessionId !== sessionId ||
        !contentVisible(position, item.audience, run.input.sessionContext.sourceInputSeq)
      )
        throw new MemoryCallError('memory_call_denied');
      return { item, run };
    };
    const first = await authorize();
    const runId = first.run.id,
      callId = first.item.payload.callId as string;
    const call = (await ledger.loadCorrelations(runId, [callId])).find(
      (c) => c.runId === runId && c.callId === callId && c.kind === 'model'
    );
    const result: MemoryCallRecord = {
      callId,
      state: 'unrecorded',
      outcome: call?.receipt?.outcome ?? null,
      recordedAt: call?.intentRecordedAt ?? null,
      policy: null,
      restricted: false,
      materials: []
    };
    const input = call?.modelInput;
    const entry = input && Object.getOwnPropertyDescriptor(input, 'entry');
    if (entry && !('value' in entry)) throw new MemoryCallError('memory_call_invalid');
    if (
      input &&
      !(entry?.value === undefined ? validModelDispatchInput(input) : validNativeModelEntry(input))
    )
      throw new MemoryCallError('memory_call_invalid');
    const proofs: ResourceMemoryMaterials[] = [];
    const owner = this.options.memory();
    let assembly: AgentReferenceAssembly | undefined;
    if (input && entry?.value !== undefined) {
      result.state = input.entry!.phase;
      const evidence = input.request['contextEvidence'];
      if (evidence !== undefined && !Array.isArray(evidence))
        throw new MemoryCallError('memory_call_invalid');
      const assemblies = (Array.isArray(evidence) ? evidence : [])
        .map(object)
        .filter((e) => e?.['kind'] === 'keeco.references');
      if (assemblies.length > 1) throw new MemoryCallError('memory_call_invalid');
      assembly = assemblies[0]?.['value'] as AgentReferenceAssembly | undefined;
      const references = assembly?.references;
      const entries = (Array.isArray(references) ? references : [])
        .map(object)
        .filter((e) => e?.['id'] === 'keeco.core-memory');
      if (entries.length > 1) throw new MemoryCallError('memory_call_invalid');
      const ref = entries[0];
      if (!ref) result.state = 'unrecorded';
      else if (ref['content'] !== null && ref['content'] !== '') {
        if (
          typeof ref['content'] !== 'string' ||
          memoryMaterialDigest(ref['content']) !== ref['digest']
        )
          throw new MemoryCallError('memory_call_invalid');
        let recorded: ResourceMemoryMaterials;
        try {
          recorded = parseResourceMemoryMaterials(JSON.parse(ref['content']));
        } catch {
          throw new MemoryCallError('memory_call_invalid');
        }
        if (
          recorded.scope.tenantId !== actor.tenantId ||
          recorded.scope.sessionId !== sessionId ||
          recorded.scope.userId !== first.run.input.principal?.subject.id
        )
          throw new MemoryCallError('memory_call_invalid');
        result.policy = recorded.selection?.policy ?? null;
        if (!owner) throw new MemoryCallError('memory_call_unavailable');
        for (const material of recorded.materials) {
          const selected = recorded.selection?.materials.find(
            (m) =>
              m.key ===
              JSON.stringify([
                material.source.provider,
                material.source.resourceType,
                material.source.id,
                material.source.part
              ])
          );
          if (
            recorded.selection &&
            (!selected ||
              selected.disposition !== 'selected' ||
              selected.revision !== material.source.revision ||
              selected.digest !== material.source.digest)
          )
            throw new MemoryCallError('memory_call_invalid');
          // The viewer is independently authorized. The historical execution principal never lends its rights.
          const proof: ResourceMemoryMaterials = {
            ...recorded,
            scope: { ...recorded.scope, userId: actor.userId },
            materials: [material]
          };
          if (await this.allowed(owner, actor, sessionId, proof, signal)) {
            proofs.push(proof);
            result.materials.push({
              source: material.source,
              label: material.label,
              private: material.visibility === 'private',
              text: material.text,
              reason: selected ? 'selected' : 'unrecorded'
            });
          } else result.restricted = true;
        }
      }
    }
    // Do not release a stale authorization decision or a replaced prepared input.
    const current = await authorize();
    const latest = (await ledger.loadCorrelations(runId, [callId])).find(
      (c) => c.callId === callId
    );
    if (
      first.item.fingerprint !== current.item.fingerprint ||
      !isDeepStrictEqual(first.run.input, current.run.input) ||
      !isDeepStrictEqual(call, latest)
    )
      throw new MemoryCallError('memory_call_changed');
    for (const proof of proofs)
      if (!owner || !(await this.allowed(owner, actor, sessionId, proof, signal)))
        throw new MemoryCallError('memory_call_changed');
    const final = await authorize();
    if (
      first.item.fingerprint !== final.item.fingerprint ||
      !isDeepStrictEqual(first.run.input, final.run.input)
    )
      throw new MemoryCallError('memory_call_changed');
    signal.throwIfAborted();
    return { record: result, assembly, run: first.run };
  }
  private async allowed(
    owner: ResourceMemoryProvider,
    actor: { tenantId: string; userId: string },
    sessionId: string,
    proof: ResourceMemoryMaterials,
    signal: AbortSignal
  ) {
    const request = { ...actor, sessionId, signal };
    try {
      if (owner.authorizeInspection) return await owner.authorizeInspection(request, proof);
      if (owner.authorizeHistory) return await owner.authorizeHistory(request, proof);
      const now = await owner.readMaterials(request);
      return proof.materials.every((m) =>
        now.materials.some((n) => isDeepStrictEqual(n.source, m.source))
      );
    } catch (cause) {
      signal.throwIfAborted();
      if (
        cause instanceof Error &&
        ['memory_denied', 'memory_destination_denied', 'memory_run_denied'].includes(cause.message)
      )
        return false;
      throw new MemoryCallError('memory_call_unavailable');
    }
  }
}
export function memoryCallPlugin(options: MemoryCallOptions): Plugin.Object {
  return {
    name: 'memory-call-records',
    apply(ctx) {
      new MemoryCallService(ctx, options);
    }
  };
}

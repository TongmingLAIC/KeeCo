import type { MemoryScopeRef, ScopedMemoryRecord } from '@keeco/contracts';
import { jsonDomainDeepEqual } from '@keeco/contracts/json-domain';
import {
  documentMaterials,
  isDocumentPart
} from '@keeco/plugins/composition/libraries/memory-materials';
import {
  CoreMemoryError,
  memoryDocumentDisabled,
  memoryMaterialDigest,
  type CoreMemoryPort,
  type MemoryCommandReceipt,
  type MemoryCommands,
  type MemoryResourceWrite,
  type MemoryScopeAccess,
  type MemoryWritePolicy,
  type MemoryWritePolicySource,
  type MemoryWriteTarget,
  type ResourceMemoryMaterials,
  type ResourceMemoryProvider,
  type ResourceMemoryRequest
} from '@keeco/memory/portable';
import type { ScopedMemoryActor } from './scoped-memory-authority.js';
import { ownsCurrentMemoryEntry, personalMemoryMaterials } from './personal-memory-materials.js';

type Core = CoreMemoryPort<ScopedMemoryActor>;

/** What a request may use: the actor it acts as, its scopes, and whether its task is the requester's alone. */
export interface MemoryDestination {
  readonly actor: ScopedMemoryActor;
  readonly scopes: readonly MemoryScopeAccess[];
  readonly privateTask: boolean;
}

/** A host's authority model over the one memory store. */
export interface MemoryAuthorityPolicy {
  /**
   * The destination of `request`. With `write` its scopes are only those a
   * write may target; with `inspection` an archived Session still counts.
   */
  destination(
    core: Core,
    request: ResourceMemoryRequest,
    mode: { readonly write: boolean; readonly inspection: boolean }
  ): Promise<MemoryDestination>;
  /**
   * Performs a model write that `destination` admitted: `write` runs it with
   * `check`, which its transaction evaluates first on its own `tx`.
   */
  write<T>(
    request: ResourceMemoryRequest,
    target: { actor: ScopedMemoryActor; scope: MemoryScopeRef; input: MemoryWriteTarget },
    commandId: string,
    write: (check: MemoryResourceWrite['check']) => Promise<T>
  ): Promise<T>;
}

const labels = {
  global: '全局记忆',
  personal: '个人记忆',
  team: '团队记忆',
  project: '项目记忆',
  agent: '智能体记忆'
} as const;

const refused = (code: CoreMemoryError['code'], reason: string) =>
  Object.assign(new CoreMemoryError(code), { message: reason });

function visibleParts(record: ScopedMemoryRecord | null | undefined, privateTask: boolean) {
  if (
    !record?.enabled ||
    record.deleted ||
    !record.body?.trim() ||
    (record.private && !privateTask)
  )
    return [];
  return documentMaterials({
    source: {
      provider: 'keeco.memory',
      resourceType: record.scope.kind,
      id: record.id,
      part: 'body',
      revision: String(record.revision),
      digest: memoryMaterialDigest(record.body)
    },
    label: labels[record.scope.kind],
    visibility: record.private ? 'private' : 'resource',
    form: 'original',
    mediaType: 'text/plain',
    text: record.body
  });
}

function destinationSnapshot(
  { kind, id }: MemoryScopeRef,
  record: ScopedMemoryRecord | null | undefined,
  privateTask: boolean,
  parts: number
): MemoryWritePolicy['scopes'][number] {
  const enabled = record?.deleted || (record?.enabled ?? true);
  if (!enabled || (record?.private && !privateTask)) return { kind, id, enabled: false };
  const document = record
    ? { recordId: record.id, revision: record.revision, parts }
    : { revision: 0, parts: 0 };
  return { kind, id, enabled, document };
}

/** The same records the editor uses, returned as untrusted reference material. */
export class CoreMemoryProvider
  implements ResourceMemoryProvider, MemoryCommands, MemoryWritePolicySource
{
  private handoffAccess:
    ((actor: ScopedMemoryActor, id: string, write: boolean) => Promise<void>) | undefined;
  constructor(
    public core: Core,
    private readonly policy: MemoryAuthorityPolicy
  ) {}
  /** Takes `core` in place of a closed one. */
  protected adopt(core: Core): Core {
    if (this.handoffAccess) core.authorityHandoff.bindAccess(this.handoffAccess);
    this.core = core;
    return core;
  }
  bindHandoffAccess(
    check: (actor: ScopedMemoryActor, id: string, write: boolean) => Promise<void>
  ) {
    if (this.handoffAccess) throw new Error('memory_authority_already_bound');
    this.handoffAccess = check;
    this.core.authorityHandoff.bindAccess(check);
  }
  close() {
    this.core.close();
  }
  drain() {
    return this.core.drain();
  }
  get closed() {
    return this.core.closed;
  }

  /** Membership and the audience can change while the store is reading a private body. */
  private async confirmRead(
    core: Core,
    request: ResourceMemoryRequest,
    before: MemoryDestination,
    used: readonly MemoryScopeAccess[],
    mode = { write: false, inspection: false }
  ) {
    request.signal?.throwIfAborted();
    if (!used.length) return;
    const current = await this.policy.destination(core, request, mode);
    request.signal?.throwIfAborted();
    if (
      core !== this.core ||
      core.closed ||
      !jsonDomainDeepEqual(before.actor, current.actor) ||
      (before.privateTask && !current.privateTask) ||
      used.some(
        (scope) =>
          !current.scopes.some(
            (fresh) =>
              fresh.kind === scope.kind &&
              fresh.id === scope.id &&
              fresh.accountId === scope.accountId &&
              fresh.ownerId === scope.ownerId &&
              fresh.tenantId === scope.tenantId &&
              (!mode.write || fresh.writable)
          )
      )
    )
      throw new CoreMemoryError('memory_denied');
  }

  async writePolicy(request: ResourceMemoryRequest): Promise<MemoryWritePolicy> {
    const core = this.core;
    const mode = { write: true, inspection: false };
    const before = await this.policy.destination(core, request, mode);
    const { actor, scopes, privateTask } = before;
    const writable = scopes.filter((scope) => scope.writable);
    if (!writable.length) return { scopes: [] };
    const records = await core.currentMany(actor, writable);
    await this.confirmRead(core, request, before, writable, mode);
    return {
      scopes: writable.map((scope, index) => {
        const current = records[index];
        const parts =
          scope.kind === 'team'
            ? visibleParts(current, privateTask).length
            : Number(!current?.deleted && !!current?.body?.trim());
        return destinationSnapshot(scope, current, privateTask, parts);
      })
    };
  }

  async command(
    request: ResourceMemoryRequest,
    input: MemoryWriteTarget,
    commandId: string
  ): Promise<MemoryCommandReceipt> {
    const core = this.core;
    const { actor, scopes } = await this.policy.destination(core, request, {
      write: true,
      inspection: false
    });
    const candidates = scopes.filter(
      (scope) =>
        scope.writable &&
        scope.kind === input.scope &&
        (!input.scopeId || scope.id === input.scopeId)
    );
    if (candidates.length !== 1) throw refused('memory_denied', 'memory_write_destination_denied');
    const scope: MemoryScopeRef = { kind: candidates[0]!.kind, id: candidates[0]!.id };
    if (input.expectedScopeId !== undefined && input.expectedScopeId !== scope.id)
      throw new CoreMemoryError('memory_conflict');
    if (request.native && !input.entry && input.expectedRevision === undefined)
      throw new CoreMemoryError('memory_conflict');
    const forgetting = input.forget || input.entry?.operation === 'revoke';
    // Disabled text is absent from model context; its owner edits or enables it in the editor.
    if (!forgetting && !(await core.document(actor, scope)).enabled) throw memoryDocumentDisabled();
    if (input.intent === 'preference' && forgetting)
      throw refused('memory_invalid', 'explicit_forget_required');
    if (input.entry && (scope.kind !== 'personal' || input.text !== undefined || input.forget))
      throw refused('memory_invalid', 'memory_write_destination_denied');
    if (!input.entry && !input.forget && input.text === undefined)
      throw refused('memory_invalid', 'memory_text_required');
    const source = request.sessionId ? { sessionId: request.sessionId } : undefined;
    return this.policy.write(request, { actor, scope, input }, commandId, (check) => {
      const call: MemoryResourceWrite = {
        capability: 'memory.write',
        writer: request.native,
        enabledOnly: !forgetting || input.expectedScopeId !== undefined,
        ...(input.expectedRecordId ? { expectedRecordId: input.expectedRecordId } : {}),
        keepPrivacy: true,
        check
      };
      if (input.entry)
        return core.writePersonalEntry(actor, { commandId, change: input.entry }, source, call);
      const version =
        input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision };
      if (input.forget) return core.forget(actor, { scope, commandId, ...version }, source, call);
      return core.saveDocument(
        actor,
        {
          scope,
          commandId,
          ...version,
          memory: { text: input.text! },
          enabled: true,
          private: false
        },
        source,
        call
      );
    });
  }

  /** The one document of `kind` the request may read, enabled and visible to it. */
  async readDocument(
    request: ResourceMemoryRequest,
    kind: 'personal' | 'project'
  ): Promise<{ scope: MemoryScopeRef; text: string; revision: number; enabled: boolean }> {
    const core = this.core;
    const read = { write: false, inspection: false };
    const before = await this.policy.destination(core, request, read);
    const { actor, scopes, privateTask } = before;
    const matches = scopes.filter((scope) => scope.kind === kind);
    if (matches.length !== 1) throw new CoreMemoryError('memory_denied');
    const scope = { kind: matches[0]!.kind, id: matches[0]!.id };
    const document = await core.document(actor, scope);
    if (!document.enabled || (document.private && !privateTask))
      throw new CoreMemoryError('memory_denied');
    await this.confirmRead(core, request, before, matches);
    return {
      scope,
      text: document.memory.text,
      revision: document.revision,
      enabled: document.enabled
    };
  }

  async readMaterials(
    request: ResourceMemoryRequest,
    observe?: (snapshot: MemoryWritePolicy) => void
  ): Promise<ResourceMemoryMaterials> {
    const core = this.core;
    const before = await this.policy.destination(core, request, {
      write: false,
      inspection: false
    });
    const { actor, scopes, privateTask } = before;
    const records = await core.currentMany(actor, scopes);
    const used = new Set<MemoryScopeAccess>();
    const materials: ResourceMemoryMaterials['materials'][number][] = [];
    const observed: MemoryWritePolicy['scopes'][number][] = [];
    for (const [index, scope] of scopes.entries()) {
      const record = records[index];
      const parts = visibleParts(record, privateTask);
      materials.push(...parts);
      if (parts.length || (observe && scope.writable)) used.add(scope);
      if (observe && scope.writable)
        observed.push(destinationSnapshot(scope, record, privateTask, parts.length));
    }
    if (privateTask) {
      const entries = await personalMemoryMaterials(core, actor, scopes);
      if (entries.length) {
        materials.push(...entries);
        used.add(scopes.find((scope) => scope.kind === 'personal')!);
      }
    }
    await this.confirmRead(core, request, before, [...used]);
    observe?.({ scopes: observed });
    return {
      format: 'keeco.resource-memory.v1',
      scope: {
        kind: 'resource',
        tenantId: request.tenantId,
        userId: request.userId,
        sessionId: request.sessionId
      },
      trust: 'reference',
      materials
    };
  }

  authorizeHistory(
    request: ResourceMemoryRequest,
    recorded: ResourceMemoryMaterials | null
  ): Promise<boolean> {
    return this.authorizeRecorded(request, recorded, false);
  }
  async authorizeInspection(
    request: ResourceMemoryRequest,
    recorded: ResourceMemoryMaterials
  ): Promise<boolean> {
    if (request.runId || request.delegated) return false;
    return this.authorizeRecorded(request, recorded, true);
  }
  private async authorizeRecorded(
    request: ResourceMemoryRequest,
    recorded: ResourceMemoryMaterials | null,
    inspection: boolean
  ): Promise<boolean> {
    const core = this.core;
    const mode = { write: false, inspection };
    const before = await this.policy.destination(core, request, mode);
    const { actor, scopes, privateTask } = before;
    if (!recorded) return true;
    if (
      recorded.scope.tenantId !== request.tenantId ||
      recorded.scope.userId !== request.userId ||
      recorded.scope.sessionId !== request.sessionId
    )
      return false;
    // Tombstones keep their scope, so forgetting a memory neither grants nor
    // revokes access to a conversation; current membership and audience do.
    const records = await core.recordScopes(
      actor,
      recorded.materials
        .filter(({ source }) => source.part !== 'entry')
        .map(({ source }) => source.id)
    );
    const entries =
      privateTask && recorded.materials.some(({ source }) => source.part === 'entry')
        ? await personalMemoryMaterials(core, actor, scopes)
        : [];
    request.signal?.throwIfAborted();
    const permitted = recorded.materials.every((item) => {
      if (item.source.part === 'entry') return ownsCurrentMemoryEntry(item, entries);
      const record = records.find((row) => row.id === item.source.id);
      return (
        item.source.provider === 'keeco.memory' &&
        isDocumentPart(item.source) &&
        !!record &&
        record.scope.kind === item.source.resourceType &&
        scopes.some((scope) => scope.kind === record.scope.kind && scope.id === record.scope.id) &&
        (!(record.private || item.visibility === 'private') || privateTask)
      );
    });
    if (!permitted) return false;
    const used = scopes.filter(
      (scope) =>
        (entries.length && scope.kind === 'personal') ||
        records.some((row) => row.scope.kind === scope.kind && row.scope.id === scope.id)
    );
    await this.confirmRead(core, request, before, used, mode);
    return true;
  }
}

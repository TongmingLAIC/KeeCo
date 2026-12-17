import { readRunScope, type RunStore } from '@keeco/agent-runtime/portable';
import {
  CoreMemoryError,
  openLinkeeMem,
  type CoreMemoryPort,
  type ResourceMemoryRequest,
  type MemoryScopeAccess
} from '@keeco/plugins/memory/portable';
import type { CapabilityPermissions } from './capability-permissions-core.js';
import type { ScopedMemoryActor } from './scoped-memory-authority.js';
import type { SqlProjects, SessionStore } from '@keeco/session/portable';
import { CoreMemoryProvider, type MemoryAuthorityPolicy } from './memory-provider.js';

/** A local host's provider, whose store opens asynchronously. */
export class LocalMemoryProvider extends CoreMemoryProvider {
  constructor(
    core: CoreMemoryPort<ScopedMemoryActor>,
    private readonly open: () => Promise<CoreMemoryPort<ScopedMemoryActor>>,
    policy: MemoryAuthorityPolicy
  ) {
    super(core, policy);
  }
  async reopen() {
    if (this.core.closed) this.adopt(await this.open());
    return this.core;
  }
}

/** Same resource owner for Node and portable local hosts; storage and admission are injected. */
export async function openLocalMemoryOwner(options: {
  openStore(
    authority: (actor: ScopedMemoryActor, write: boolean) => Promise<MemoryScopeAccess[]>
  ): Promise<CoreMemoryPort<ScopedMemoryActor>>;
  runs: Pick<RunStore, 'getRun' | 'getRunScope' | 'revalidateSessionRun'>;
  sessions: SessionStore;
  permissions: Pick<CapabilityPermissions, 'identity'>;
  projects: Pick<SqlProjects, 'list' | 'sessionProjects'> &
    Partial<Pick<SqlProjects, 'sessionMemoryProject'>>;
  actor(): Promise<{ ownerId?: string; tenantId: string; userId: string } | null>;
}) {
  const resolve = async (source: ScopedMemoryActor) => {
    const actor = await options.actor();
    if (
      !actor?.ownerId ||
      (!source.account &&
        (!source.user ||
          source.user.id !== actor.userId ||
          source.user.tenantId !== actor.tenantId))
    )
      throw new CoreMemoryError('memory_denied');
    const identity = await options.permissions
      .identity(source.account ?? actor.userId)
      .catch(() => null);
    if (identity?.ownerId !== actor.ownerId) throw new CoreMemoryError('memory_denied');
    return actor as typeof actor & { ownerId: string };
  };
  const resourceRequests = new WeakMap<
    ScopedMemoryActor,
    { request: ResourceMemoryRequest; inspection: boolean; write: boolean }
  >();
  async function visibleProjects(
    actor: Awaited<ReturnType<typeof resolve>>,
    access?: { sessionId: string | null }
  ) {
    if (access && options.projects.sessionMemoryProject) {
      const project = await options.projects.sessionMemoryProject(actor, access.sessionId);
      return project ? [project] : [];
    }
    const { projects } = await options.projects.list(actor);
    const active = projects.filter((p) => p.lifecycle === 'active');
    if (!access) return active;
    const { sessionId } = access;
    if (!sessionId) return [];
    const links = await options.projects.sessionProjects(actor, [sessionId]);
    return active.filter((p) => p.id === links[sessionId]);
  }
  const openCore = () =>
    options
      .openStore(async (source, write) => {
        const actor = await resolve(source);
        const binding = resourceRequests.get(source);
        const access =
          binding &&
          (await boundAccess(binding.request, actor, write || binding.write, binding.inspection));
        const projects = await visibleProjects(actor, access);
        binding?.request.signal?.throwIfAborted();
        if (access && !access.allowed) return [];
        // A write may have waited for project ownership checks while the Run or audience changed.
        if (write && binding) {
          const current = await boundAccess(binding.request, actor, true, binding.inspection);
          binding.request.signal?.throwIfAborted();
          if (!current.allowed || current.sessionId !== access?.sessionId)
            throw new CoreMemoryError('memory_denied');
        }
        return [
          {
            kind: 'personal' as const,
            id: actor.ownerId,
            label: '个人记忆',
            writable: true,
            ownerId: actor.ownerId,
            tenantId: actor.tenantId
          },
          ...projects.map((p) => ({
            kind: 'project' as const,
            id: p.id,
            label: p.name,
            writable: true,
            ownerId: actor.ownerId,
            tenantId: actor.tenantId
          }))
        ];
      })
      .then(openLinkeeMem);
  async function sessionAudience(tenantId: string, sessionId: string) {
    const scope = { tenantId };
    if (options.sessions.getSessionAudience)
      return options.sessions.getSessionAudience(scope, sessionId);
    const session = await options.sessions.getSession(scope, sessionId);
    if (!session) return null;
    const members = await options.sessions.listMemberships(scope, sessionId);
    return { ...session, activeMembers: members.filter((m) => m.status === 'active') };
  }
  async function boundAccess(
    request: ResourceMemoryRequest,
    actor: { tenantId: string; userId: string },
    write: boolean,
    inspection = false
  ) {
    request.signal?.throwIfAborted();
    const run = request.runId ? await readRunScope(options.runs, request.runId) : null;
    if (
      request.runId &&
      (!run ||
        run.id !== request.runId ||
        run.status !== 'running' ||
        run.tenantId !== request.tenantId ||
        run.input.principal?.subject.kind !== 'user' ||
        run.input.principal.accountAuthentication ||
        run.input.principal.subject.id !== request.userId ||
        (run.input.sessionContext?.sessionId ?? null) !== request.sessionId ||
        (run.input.sessionContext &&
          !(await options.runs.revalidateSessionRun?.(run.id, run.input.sessionContext.sessionId))
            ?.ok))
    )
      throw new CoreMemoryError('memory_denied');
    if (actor.userId !== request.userId || actor.tenantId !== request.tenantId)
      throw new CoreMemoryError('memory_denied');
    const delegated = request.delegated || !!run?.input.principal?.delegatedBy;
    let privateTask: boolean;
    if (request.sessionId) {
      const session = await sessionAudience(request.tenantId, request.sessionId);
      if (
        !session ||
        (session.lifecycle !== 'open' && !(inspection && session.lifecycle === 'archived')) ||
        !session.activeMembers.some(
          (m) => m.principalType === 'human' && m.principalId === request.userId
        )
      )
        throw new CoreMemoryError('memory_denied');
      privateTask =
        session.ownerType === 'human' &&
        session.ownerId === request.userId &&
        session.activeMembers.every(
          (m) => m.principalType === 'human' && m.principalId === request.userId
        );
    } else privateTask = !!run && !run.input.context;
    const directlySubmitted =
      !!run &&
      !run.input.context &&
      ['http-session', 'ws-session'].includes(run.input.principal?.source ?? '');
    const allowed = privateTask && !delegated && (!write || directlySubmitted);
    return { allowed, sessionId: allowed ? request.sessionId : null };
  }
  // The local owner's personal scope and active projects, bound to the
  // request's live Run and Session. CoreMemory asks this authority again
  // immediately before each write's transaction; a model write adds no check.
  const policy: MemoryAuthorityPolicy = {
    async destination(core, request, { write, inspection }) {
      const source: ScopedMemoryActor = {
        user: { id: request.userId, tenantId: request.tenantId }
      };
      resourceRequests.set(source, { request, inspection, write });
      const scopes = await core.scopes(source);
      return { actor: source, scopes, privateTask: scopes.some((s) => s.kind === 'personal') };
    },
    write: (_request, _target, _commandId, write) => write(async () => {})
  };
  const provider = new LocalMemoryProvider(await openCore(), openCore, policy);
  return {
    async dispose() {
      provider.close();
      await provider.drain();
    },
    bindHandoffAccess(
      check: (actor: ScopedMemoryActor, id: string, write: boolean) => Promise<void>
    ) {
      provider.bindHandoffAccess(check);
    },
    get core() {
      return provider.core;
    },
    provider,
    reopen: () => provider.reopen()
  };
}

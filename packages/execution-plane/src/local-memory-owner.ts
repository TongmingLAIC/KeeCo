import type { RunStore } from '@keeco/agent-runtime/portable';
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
  runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>;
  sessions: SessionStore;
  permissions: Pick<CapabilityPermissions, 'identity'>;
  projects: SqlProjects;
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
    { request: ResourceMemoryRequest; inspection: boolean }
  >();
  const openCore = () =>
    options
      .openStore(async (source, write) => {
        const actor = await resolve(source);
        const projects = await options.projects.list(actor);
        const scopes = [
          {
            kind: 'personal' as const,
            id: actor.ownerId,
            label: '个人记忆',
            writable: true,
            ownerId: actor.ownerId,
            tenantId: actor.tenantId
          },
          ...projects.projects
            .filter((p) => p.lifecycle === 'active')
            .map((p) => ({
              kind: 'project' as const,
              id: p.id,
              label: p.name,
              writable: true,
              ownerId: actor.ownerId,
              tenantId: actor.tenantId
            }))
        ];
        const request = resourceRequests.get(source);
        return request
          ? boundScopes(request.request, actor, scopes, write, request.inspection)
          : scopes;
      })
      .then(openLinkeeMem);
  async function boundScopes(
    request: ResourceMemoryRequest,
    actor: { tenantId: string; userId: string },
    scopes: MemoryScopeAccess[],
    write: boolean,
    inspection = false
  ) {
    request.signal?.throwIfAborted();
    const run = request.runId ? await options.runs.getRun(request.runId) : null;
    if (
      request.runId &&
      (!run ||
        run.status !== 'running' ||
        run.tenantId !== request.tenantId ||
        run.input.principal?.subject.kind !== 'user' ||
        run.input.principal.subject.id !== request.userId ||
        (run.input.sessionContext?.sessionId ?? null) !== request.sessionId ||
        (run.input.sessionContext && !(await options.runs.revalidateSessionRun?.(run.id))?.ok))
    )
      throw new CoreMemoryError('memory_denied');
    if (actor.userId !== request.userId || actor.tenantId !== request.tenantId)
      throw new CoreMemoryError('memory_denied');
    let privateTask = false,
      projectId: string | null = null;
    if (request.sessionId) {
      const session = await options.sessions.getSession(
        { tenantId: request.tenantId },
        request.sessionId
      );
      const members = session
        ? (
            await options.sessions.listMemberships(
              { tenantId: request.tenantId },
              request.sessionId
            )
          ).filter((m) => m.status === 'active')
        : [];
      if (
        !session ||
        (session.lifecycle !== 'open' && !(inspection && session.lifecycle === 'archived')) ||
        !members.some((m) => m.principalType === 'human' && m.principalId === request.userId)
      )
        throw new CoreMemoryError('memory_denied');
      privateTask =
        session.ownerType === 'human' &&
        session.ownerId === request.userId &&
        members.every((m) => m.principalType === 'human' && m.principalId === request.userId);
      if (privateTask && !request.delegated)
        projectId =
          (await options.projects.sessionProjects(actor, [request.sessionId]))[request.sessionId] ??
          null;
    } else privateTask = !!run && !run.input.context;
    const directlySubmitted =
      !!run &&
      !run.input.principal?.delegatedBy &&
      !run.input.context &&
      ['http-session', 'ws-session'].includes(run.input.principal?.source ?? '');
    const allowed = scopes.filter(
      (s) =>
        !request.delegated &&
        (s.kind === 'personal' ? privateTask : s.kind === 'project' && s.id === projectId)
    );
    return write && !directlySubmitted ? [] : allowed;
  }
  // The local owner's personal scope and active projects, bound to the
  // request's live Run and Session. CoreMemory asks this authority again
  // immediately before each write's transaction; a model write adds no check.
  const policy: MemoryAuthorityPolicy = {
    async destination(core, request, { write, inspection }) {
      const run = request.runId ? await options.runs.getRun(request.runId) : null;
      if (run?.input.principal?.accountAuthentication) throw new CoreMemoryError('memory_denied');
      const source: ScopedMemoryActor = {
        user: { id: request.userId, tenantId: request.tenantId }
      };
      resourceRequests.set(source, { request, inspection });
      const actor = await resolve(source);
      const scopes = await boundScopes(
        request,
        actor,
        await core.scopes(source),
        write,
        inspection
      );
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

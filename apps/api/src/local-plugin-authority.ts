import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import {
  StandardPluginError,
  type StandardActor,
  type StandardAuthority,
  type StandardPluginService,
  type SqlStandardPluginStore
} from '@keeco/plugin-platform';
import type { SqliteDatabase } from '@keeco/storage';
import { pluginComponentBindingSchema, type PluginComponentBinding } from '@keeco/contracts';
import type { HostBundleOwner } from './builtin-bundles.js';

type LocalOwner = { ownerId: string; deviceId: string; userId: string; tenantId: string };

export function localStandardAuthority(
  store: Pick<SqlStandardPluginStore, 'installationScopes'>,
  currentOwner: () => Promise<Pick<LocalOwner, 'tenantId' | 'userId'> | null>,
  workspaceId: string
): Required<StandardAuthority> {
  const authorizeMany: NonNullable<StandardAuthority['authorizeMany']> = async (
    actor,
    _action,
    targets
  ) => {
    if (!targets.length) return [];
    const owner = await currentOwner();
    if (
      !owner ||
      actor.subjectKind !== 'user' ||
      actor.subjectId !== owner.userId ||
      actor.tenantId !== owner.tenantId
    )
      return targets.map(() => false);

    const permitted = (scope: { scopeKind?: string; scopeId?: string | null }) =>
      scope.scopeKind === 'tenant' ||
      (scope.scopeKind === 'user' && scope.scopeId === owner.userId) ||
      (scope.scopeKind === 'workspace' && scope.scopeId === workspaceId);
    const pending: { index: number; id: string }[] = [];
    const decisions = targets.map((target, index) => {
      if (target.scopeKind !== undefined && !permitted(target)) return false;
      if (target.installationId === undefined) return true;
      pending.push({ index, id: target.installationId });
      return false;
    });
    if (pending.length) {
      const scopes = await store.installationScopes(
        owner.tenantId,
        pending.map(({ id }) => id)
      );
      for (const { index, id } of pending) {
        const installation = scopes.get(id);
        decisions[index] = !!installation && permitted(installation);
      }
    }
    return decisions;
  };
  return {
    authorizeMany,
    async authorize(actor, action, target) {
      return (await authorizeMany(actor, action, [target]))[0] === true;
    }
  };
}

export interface PluginLifetime {
  readonly active: boolean;
  onDispose(callback: () => void): () => void;
}
type Use = {
  active: boolean;
  key: string;
  owner: LocalOwner;
  parent: Use | undefined;
  lifetime: PluginLifetime;
};

/** Plugin content stays in its original store. Admission comes from an exact Bundle installation. */
export class LocalPluginAuthority {
  private readonly uses = new AsyncLocalStorage<Use>();
  get packageKey() {
    return this.options.packageKey;
  }
  constructor(
    protected readonly options: {
      packageKey: string;
      prepare?(actor: StandardActor, packageKey: string): Promise<void>;
      service(): StandardPluginService;
      store(): SqlStandardPluginStore;
      host(): HostBundleOwner;
      database: SqliteDatabase;
      currentOwner(): Promise<LocalOwner | null>;
      lifetime(): PluginLifetime;
    }
  ) {}
  protected parse(binding: unknown): PluginComponentBinding {
    const parsed = pluginComponentBindingSchema.parse(binding);
    if (parsed.packageKey !== this.options.packageKey || parsed.componentId !== 'host')
      throw new StandardPluginError('conflict', 'Plugin contribution belongs to another package');
    return parsed;
  }
  private key(actor: StandardActor, binding: PluginComponentBinding) {
    return JSON.stringify([actor, binding]);
  }
  private use() {
    const lifetime = this.options.lifetime();
    if (!lifetime.active)
      throw new StandardPluginError('owner_unavailable', 'Plugin host is unavailable');
    const scope = this.uses.getStore();
    for (let current = scope; current; current = current.parent)
      if (!current.active || current.lifetime !== lifetime)
        throw new StandardPluginError('owner_unavailable', 'Plugin use has expired');
    return scope;
  }
  private async current(actor: StandardActor, id?: string, prepare = false) {
    const owner = await this.options.currentOwner();
    if (
      !owner ||
      actor.subjectKind !== 'user' ||
      actor.subjectId !== owner.userId ||
      actor.tenantId !== owner.tenantId
    )
      throw new StandardPluginError('unauthorized', 'Plugin owner changed');
    const store = this.options.store();
    const partition = await store.ownerOf(actor.tenantId);
    if (partition.kind !== 'local-owner' || partition.id !== owner.ownerId)
      throw new StandardPluginError('unauthorized', 'Plugin installation owner changed');
    if (prepare && id === undefined) await this.options.prepare?.(actor, this.packageKey);
    const current = await store.resolveUserComponent(
      actor.tenantId,
      actor.subjectId,
      this.options.packageKey,
      'host',
      id,
      partition
    );
    if (!current) return null;
    const binding = this.parse(current.binding);
    await this.options.service().checkAssets(actor, current.assets);
    this.use();
    if (!this.options.host().ready(binding.installationId, binding.resourceId)) return null;
    return { owner, binding };
  }
  /** Search metadata, never an invocation authorization. */
  async context(actor: StandardActor) {
    const owner = await this.options.currentOwner();
    if (
      !owner ||
      actor.subjectKind !== 'user' ||
      actor.subjectId !== owner.userId ||
      actor.tenantId !== owner.tenantId
    )
      throw new StandardPluginError('unauthorized', 'Plugin owner changed');
    const store = this.options.store();
    const partition = await store.ownerOf(actor.tenantId);
    if (partition.kind !== 'local-owner' || partition.id !== owner.ownerId)
      throw new StandardPluginError('unauthorized', 'Plugin installation owner changed');
    const binding = (await store.userComponentContext(actor.tenantId, actor.subjectId)).get(
      this.packageKey
    );
    return binding && this.options.host().ready(binding.installationId, binding.resourceId)
      ? this.parse(binding)
      : null;
  }
  async resolve(actor: StandardActor, id?: string, mode: 'use' | 'installed' = 'use') {
    return (await this.current(actor, id, mode === 'use'))?.binding ?? null;
  }
  async resolveHistorical(actor: StandardActor, binding: PluginComponentBinding) {
    const sealed = this.parse(binding);
    const current = await this.current(actor, sealed.installationId);
    if (!current) throw new StandardPluginError('owner_unavailable', 'Plugin plugin is disabled');
    if (
      current.binding.packageId !== sealed.packageId ||
      current.binding.packageDigest !== sealed.packageDigest
    )
      throw new StandardPluginError('conflict', 'Plugin package changed');
    const exists = await this.options
      .store()
      .transactStandard(actor.tenantId, (state) =>
        state.audits.some(
          (audit) =>
            ['component_acquired', 'component_restored'].includes(audit.action) &&
            audit.installationId === sealed.installationId &&
            audit.packageId === sealed.packageId &&
            audit.detail.componentId === sealed.componentId &&
            audit.detail.controlVersion === sealed.controlVersion &&
            audit.detail.resourceId === sealed.resourceId &&
            audit.detail.packageDigest === sealed.packageDigest
        )
      );
    if (!exists)
      throw new StandardPluginError('conflict', 'Plugin contribution receipt is missing');
    await this.assert(actor, current.binding);
    return current.binding;
  }
  private async validated(actor: StandardActor, binding: PluginComponentBinding) {
    const current = await this.current(actor, binding.installationId);
    if (!current || !isDeepStrictEqual(current.binding, this.parse(binding)))
      throw new StandardPluginError('conflict', 'Plugin contribution changed');
    return current;
  }
  async assert(actor: StandardActor, binding: PluginComponentBinding) {
    const scope = this.use();
    if (scope?.key === this.key(actor, binding)) {
      if (!isDeepStrictEqual(scope.owner, await this.options.currentOwner()))
        throw new StandardPluginError('unauthorized', 'Plugin owner changed');
      await this.options.database.query('SELECT 1');
      this.use();
    } else await this.validated(actor, binding);
  }
  private async validatedGuards(actor: StandardActor, binding: PluginComponentBinding) {
    const { owner, binding: sealed } = await this.validated({ ...actor }, { ...binding });
    const guard = await this.options.store().componentUseGuard(owner.tenantId, sealed);
    return { owner, guards: [guard] };
  }
  async guards(actor: StandardActor, binding: PluginComponentBinding) {
    return (await this.validatedGuards(actor, binding)).guards;
  }
  async withCommit<T>(
    actor: StandardActor,
    binding: PluginComponentBinding,
    task: () => Promise<T>
  ): Promise<T> {
    const parent = this.use();
    const key = this.key(actor, binding);
    const current = parent?.key === key ? null : await this.validatedGuards(actor, binding);
    const owner = current?.owner ?? parent!.owner;
    const assertCurrent = async () => {
      await this.assert(actor, binding);
      if (this.key(actor, binding) !== key)
        throw new StandardPluginError('conflict', 'Plugin contribution changed');
    };
    const consume = () =>
      this.options.database.withReadConsumerGuard(async () => {
        const lifetime = this.options.lifetime();
        const scope: Use = { active: true, key, owner: structuredClone(owner), parent, lifetime };
        try {
          return await this.options.database.withLifecycleCommitGuard(lifetime, () =>
            this.uses.run(scope, async () => {
              await assertCurrent();
              const result = await task();
              await assertCurrent();
              return result;
            })
          );
        } finally {
          scope.active = false;
        }
      });
    return current ? this.options.database.withCommitGuard(current.guards, consume) : consume();
  }
}

export type LocalPluginAdmission = Pick<LocalPluginAuthority, 'resolve' | 'assert' | 'withCommit'>;

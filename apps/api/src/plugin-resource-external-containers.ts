import { z } from 'zod';
import type {} from '@keeco/cordis';
import {
  migratePluginResources,
  AppStoreError,
  type AppStoreInstallations
} from '@keeco/plugin-platform/resources';
import type {
  AppStoreOperation,
  AppStorePreparationScope,
  AppStoreOwner,
  AppStorePlan
} from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { credentialKey, type CredentialReader, type CredentialStore } from '@keeco/credentials';
import type { SqliteDatabase } from '@keeco/storage';
import { sqliteEngine, type StorageEngine } from '@keeco/storage/driver';
import type { LocalPluginCredentialAuthority } from './plugin-credential-authority.js';
import { ExternalAppData, type ExternalAppDataBinding } from './external-app-data.js';
import {
  openSqliteExternalAppDataStorage,
  type SqlExternalAppDataStorage
} from './external-app-data-storage.js';

const bindingSchema = z.strictObject({
  installationId: z.uuidv7(),
  owner: z.strictObject({ kind: z.literal('local-owner'), id: z.uuidv7() }),
  tenantId: z.string().min(1),
  providerAppId: z.uuidv7(),
  externalAccountId: z.uuidv7()
});

const resourcesSchema = z
  .array(
    z.strictObject({
      partition: z.union([z.literal(''), z.uuidv7()]),
      resourceKey: z.string().min(1).max(2048),
      actions: z
        .array(z.enum(['read', 'write']))
        .min(1)
        .max(2)
    })
  )
  .max(256);
export interface ExternalAppContainerUse {
  owner: AppStoreOwner;
  installationId: string;
  revisionId: string;
  scope: AppStorePreparationScope;
}
export interface InstalledCalendarSelection {
  sourceId: string;
  calendarId: string;
  provider: 'feishu';
  revisionDigest: string;
  createdAt: string;
  data: ExternalAppDataBinding;
}
const calendarIdsSchema = z
  .array(z.string().min(1).max(1024))
  .max(128)
  .refine((values) => new Set(values).size === values.length);
const calendarSelectionSchema = z.strictObject({
  sourceId: z.uuidv7(),
  calendarId: z.string().min(1).max(1024),
  provider: z.literal('feishu'),
  revisionDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  createdAt: z.iso.datetime(),
  data: bindingSchema
});

export interface ExternalAppContainerAccess {
  /** Exact cache positions selected by the original domain authority, never an HTTP grant. */
  resources: readonly {
    partition: string;
    resourceKey: string;
    actions: readonly ('read' | 'write')[];
  }[];
  /** Original domain/resource permission and final SQL predicates must surround
   * the whole task, including the credential transaction's actual commit. */
  withResource<T>(
    resource: Readonly<{ partition: string; resourceKey: string; action: 'read' | 'write' }>,
    task: () => Promise<T>
  ): Promise<T>;
}
export interface ExternalAppContainerData {
  binding: ExternalAppDataBinding;
  data: Pick<ExternalAppData, 'read' | 'write'>;
}

declare module '@keeco/cordis' {
  interface Context {
    pluginResourceExternalContainers: ExternalAppContainers;
  }
}

/** The host's fences around container work: closing the containers ends every
 * commit inside `lifetime`, and reads inside `readConsumer` stay under their
 * original predicates until it returns. */
export interface ExternalAppContainerFences {
  lifetime<T>(
    lifecycle: { readonly active: boolean; onDispose(callback: () => void): () => void },
    task: () => Promise<T>
  ): Promise<T>;
  readConsumer<T>(task: () => Promise<T>): Promise<T>;
}

/** Derived container identity only. Original installation operations and
 * credential/owner authorities remain mandatory for every lifecycle action.
 * Preparing a container does not produce a host-ready receipt or grant data use. */
export class ExternalAppContainers {
  private readonly lifetime = new AbortController();
  close() {
    this.lifetime.abort(new Error('app_store_host_unavailable'));
  }
  constructor(
    private readonly engine: StorageEngine,
    private readonly fences: ExternalAppContainerFences,
    private readonly installations: AppStoreInstallations,
    private readonly authority: LocalPluginCredentialAuthority,
    private readonly credentials: CredentialStore,
    private readonly storage: SqlExternalAppDataStorage,
    private readonly withPlugin: <T>(owner: AppStoreOwner, task: () => Promise<T>) => Promise<T>
  ) {}

  private async binding(owner: AppStoreOwner, installationId: string) {
    const row = (
      await this.engine.query(
        'SELECT binding_json FROM plugin_resource_external_containers WHERE installation_id=?',
        [installationId]
      )
    ).rows[0];
    if (!row) return null;
    const binding = bindingSchema.parse(JSON.parse(String(row['binding_json'])));
    if (
      binding.installationId !== installationId ||
      binding.owner.kind !== owner.kind ||
      binding.owner.id !== owner.id
    )
      throw new AppStoreError('app_store_forbidden');
    return binding;
  }

  private guarded<T>(
    operation: AppStoreOperation,
    scope: AppStorePreparationScope,
    task: () => Promise<T>
  ) {
    const guard = this.installations.withPreparationCommitGuard;
    if (!guard || scope.target.kind !== 'local-device' || scope.target.host !== 'desktop')
      throw new AppStoreError('app_store_host_unavailable');
    return this.withLifetime(
      () => guard.call(this.installations, operation, scope, task) as Promise<T>
    );
  }

  private withLifetime<T>(task: () => Promise<T>) {
    const signal = this.lifetime.signal;
    return this.fences.lifetime(
      {
        get active() {
          return !signal.aborted;
        },
        onDispose(callback) {
          signal.addEventListener('abort', callback, { once: true });
          return () => signal.removeEventListener('abort', callback);
        }
      },
      task
    );
  }

  /** Trusted domain consumption of an already admitted installation. This does
   * not prepare it, confer a domain permission or permit a provider request. */
  async withData<T>(
    input: ExternalAppContainerUse,
    access: ExternalAppContainerAccess,
    task: (value: ExternalAppContainerData) => Promise<T>
  ): Promise<T> {
    const use = structuredClone(input);
    const resources = resourcesSchema.parse(access.resources);
    const withResource = access.withResource.bind(access);
    const guard = this.installations.withUseCommitGuard;
    if (
      !guard ||
      use.owner.kind !== 'local-owner' ||
      use.scope.target.kind !== 'local-device' ||
      use.scope.target.host !== 'desktop'
    )
      throw new AppStoreError('app_store_host_unavailable');
    let active = true;
    try {
      return await this.withPlugin(use.owner, () =>
        this.withLifetime(() =>
          this.fences.readConsumer(async () => {
            const installation = await this.installations.get(use.owner, use.installationId);
            const revision = await this.installations.getAdmittedRevision(
              use.owner,
              use.installationId,
              use.scope,
              use.revisionId
            );
            if (!installation || !revision || revision.id !== use.revisionId)
              throw new AppStoreError('app_store_operation_stale');
            const plan = await this.installations.getPlan(use.owner, revision.planId);
            const credential = plan?.graph.find((node) => node.itemId === plan.itemId)?.settings
              .credential;
            if (
              !plan ||
              !credential ||
              typeof credential !== 'object' ||
              !('secretRef' in credential)
            )
              throw new AppStoreError('app_store_configuration_invalid');
            return guard.call(
              this.installations,
              installation,
              use.scope,
              () =>
                this.authority.consume(
                  use.owner,
                  {
                    itemId: plan.itemId,
                    configurationKey: 'credential',
                    secretRef: credential.secretRef
                  },
                  async (reference) => {
                    const identity = reference.externalIdentity;
                    if (identity?.providerId !== 'feishu')
                      throw new AppStoreError('app_store_forbidden');
                    const binding = bindingSchema.parse({
                      installationId: installation.id,
                      owner: reference.owner,
                      tenantId: reference.tenantId,
                      providerAppId: identity.providerAppId,
                      externalAccountId: identity.externalAccountId
                    });
                    if (
                      JSON.stringify(await this.binding(use.owner, installation.id)) !==
                      JSON.stringify(binding)
                    )
                      throw new AppStoreError('app_store_forbidden');
                    const assert = async (
                      candidate: ExternalAppDataBinding,
                      action: string,
                      scope: { partition: string; resourceKey?: string },
                      reader?: CredentialReader
                    ) => {
                      if (
                        !active ||
                        this.lifetime.signal.aborted ||
                        JSON.stringify(bindingSchema.parse(candidate)) !==
                          JSON.stringify(binding) ||
                        !resources.some(
                          (resource) =>
                            resource.partition === scope.partition &&
                            resource.resourceKey === scope.resourceKey &&
                            resource.actions.some((allowed) => allowed === action)
                        )
                      )
                        throw new AppStoreError('app_store_forbidden');
                      await (reader ?? this.engine).query('SELECT 1');
                    };
                    const data = new ExternalAppData(
                      this.credentials,
                      this.storage,
                      assert,
                      async (candidate, action, scope, reader, work) => {
                        await assert(candidate, action, scope, reader);
                        return work();
                      }
                    );
                    const invoke = async <R>(
                      candidate: ExternalAppDataBinding,
                      partition: string,
                      resourceKey: string,
                      action: 'read' | 'write',
                      work: () => Promise<R>
                    ): Promise<R> => {
                      await assert(candidate, action, { partition, resourceKey });
                      return withResource(
                        Object.freeze({ partition, resourceKey, action }),
                        async () => {
                          await assert(candidate, action, { partition, resourceKey });
                          const result = await work();
                          await assert(candidate, action, { partition, resourceKey });
                          return result;
                        }
                      );
                    };
                    const value: ExternalAppContainerData = {
                      binding: structuredClone(binding),
                      data: {
                        read: async (candidate, partition, resourceKey) => {
                          const selected = bindingSchema.parse(candidate);
                          let plaintext: Uint8Array | null = null;
                          try {
                            return await invoke(
                              selected,
                              partition,
                              resourceKey,
                              'read',
                              async () => {
                                plaintext = await data.read(selected, partition, resourceKey);
                                return plaintext;
                              }
                            );
                          } catch (error) {
                            (plaintext as Uint8Array | null)?.fill(0);
                            throw error;
                          }
                        },
                        write: async (candidate, partition, resourceKey, bytes) => {
                          const selected = bindingSchema.parse(candidate);
                          if (!(bytes instanceof Uint8Array) || bytes.byteLength > 16 * 1024 * 1024)
                            throw new Error('external_app_data_size_invalid');
                          // Snapshot before the first authority wait, as the underlying
                          // encrypted store does at its own direct entry boundary.
                          const submitted = new Uint8Array(bytes);
                          try {
                            await invoke(selected, partition, resourceKey, 'write', () =>
                              data.write(selected, partition, resourceKey, submitted)
                            );
                          } finally {
                            submitted.fill(0);
                          }
                        }
                      }
                    };
                    try {
                      // Its own fence closes when the domain callback returns, before
                      // the enclosing credential authority begins asynchronous tail checks.
                      return await this.withLifetime(() => task(value));
                    } finally {
                      active = false;
                    }
                  }
                ),
              use.revisionId
            ) as Promise<T>;
          })
        )
      );
    } finally {
      active = false;
    }
  }

  private data(binding: ExternalAppDataBinding, action: 'provision' | 'destroy') {
    const assert = async (
      candidate: ExternalAppDataBinding,
      requested: string,
      _scope?: unknown,
      reader?: CredentialReader
    ) => {
      if (
        requested !== action ||
        JSON.stringify(bindingSchema.parse(candidate)) !== JSON.stringify(binding)
      )
        throw new AppStoreError('app_store_forbidden');
      // Both original authority scopes enclose this private service, including
      // its credential INSERT and subsequent cleanup. Force predicates on reads.
      await (reader ?? this.engine).query('SELECT 1');
    };
    return new ExternalAppData(
      this.credentials,
      this.storage,
      assert,
      async (candidate, requested, scope, reader, task) => {
        await assert(candidate, requested, scope, reader);
        return task();
      }
    );
  }

  async prepare(
    input: AppStoreOperation,
    inputScope: AppStorePreparationScope
  ): Promise<ExternalAppDataBinding> {
    return this.withPreparedBinding(input, inputScope, async (binding) => binding);
  }

  /** Only original prepared plans allocate IDs. Does not claim readiness, fetch
   * provider data, grant a calendar scope, or adopt a legacy source. */
  async prepareCalendars(
    input: AppStoreOperation,
    inputScope: AppStorePreparationScope
  ): Promise<InstalledCalendarSelection[]> {
    return this.withPreparedBinding(input, inputScope, async (binding, plan) => {
      const ids = this.selectedCalendars(plan);
      if (ids.length)
        await this.engine.transaction(
          ids.map((calendarId) => ({
            sql: `INSERT INTO plugin_resource_calendar_sources(source_id,installation_id,calendar_id,created_at)
          VALUES(?,?,?,?) ON CONFLICT(installation_id,calendar_id) DO NOTHING`,
            params: [newEntityId(), binding.installationId, calendarId, new Date().toISOString()]
          }))
        );
      return this.readCalendars(binding, plan);
    });
  }

  /** Metadata enumeration only. Current original installation/credential/owner
   * checks still apply; the empty resource set cannot read or write container data. */
  async calendarSources(input: ExternalAppContainerUse): Promise<InstalledCalendarSelection[]> {
    const use = structuredClone(input);
    return this.withData(
      use,
      {
        resources: [],
        withResource: async () => {
          throw new AppStoreError('app_store_forbidden');
        }
      },
      async ({ binding }) => {
        const revision = await this.installations.getRevision(use.owner, use.revisionId);
        const plan = revision && (await this.installations.getPlan(use.owner, revision.planId));
        if (!plan || revision!.installationId !== use.installationId)
          throw new AppStoreError('app_store_operation_stale');
        return this.readCalendars(binding, plan);
      }
    );
  }

  /** Bind the existing domain consumer to exactly one selected source. The
   * caller supplies current domain/resource authorization; cache writes here
   * are not permission to write the remote calendar. */
  async withCalendarSource<T>(
    input: ExternalAppContainerUse,
    source: InstalledCalendarSelection,
    access: Pick<ExternalAppContainerAccess, 'withResource'>,
    task: (value: ExternalAppContainerData) => Promise<T>
  ): Promise<T> {
    const use = structuredClone(input);
    const selected = calendarSelectionSchema.parse(source);
    const withResource = access.withResource.bind(access);
    const sources = await this.calendarSources(use);
    if (
      !sources.some(
        (value) => JSON.stringify(calendarSelectionSchema.parse(value)) === JSON.stringify(selected)
      )
    )
      throw new AppStoreError('app_store_forbidden');
    // Selection and source identity are immutable. withData re-admits the same
    // original revision and credentials, retaining live controls through IO.
    return this.withData(
      use,
      {
        resources: [
          {
            partition: '',
            resourceKey: `calendar:${selected.sourceId}`,
            actions: ['read', 'write']
          },
          {
            partition: use.owner.id,
            resourceKey: `calendar-state:${use.owner.kind}:${selected.sourceId}`,
            actions: ['read', 'write']
          }
        ],
        withResource
      },
      task
    );
  }

  private selectedCalendars(plan: AppStorePlan): string[] {
    const root = plan.graph.find((node) => node.itemId === plan.itemId);
    const value = root?.settings.calendarIds;
    if (value === undefined) return [];
    if (
      !root?.manifest.configuration?.some(
        (field) => field.key === 'calendarIds' && field.kind === 'string-list'
      )
    )
      throw new AppStoreError('app_store_configuration_invalid');
    const selected = calendarIdsSchema.safeParse(value);
    if (!selected.success) throw new AppStoreError('app_store_configuration_invalid');
    return selected.data;
  }

  private async readCalendars(
    binding: ExternalAppDataBinding,
    plan: AppStorePlan
  ): Promise<InstalledCalendarSelection[]> {
    const root = plan.graph.find((node) => node.itemId === plan.itemId)!;
    const selected = this.selectedCalendars(plan);
    if (!selected.length) return [];
    const rows = (
      await this.engine.query(
        `SELECT source_id,calendar_id,created_at FROM plugin_resource_calendar_sources
         WHERE installation_id=? AND calendar_id IN (${selected.map(() => '?').join(',')})`,
        [binding.installationId, ...selected]
      )
    ).rows;
    return selected.map((calendarId) => {
      const row = rows.find((row) => row['calendar_id'] === calendarId);
      if (!row) throw new AppStoreError('app_store_host_unavailable');
      return {
        sourceId: z.uuidv7().parse(row['source_id']),
        calendarId,
        createdAt: z.iso.datetime().parse(row['created_at']),
        provider: 'feishu',
        revisionDigest: root.artifactDigest,
        data: structuredClone(binding)
      };
    });
  }

  private async withPreparedBinding<T>(
    input: AppStoreOperation,
    inputScope: AppStorePreparationScope,
    task: (binding: ExternalAppDataBinding, plan: AppStorePlan) => Promise<T>
  ): Promise<T> {
    const operation = structuredClone(input),
      scope = structuredClone(inputScope);
    return this.guarded(operation, scope, async () => {
      if (!operation.planId || !['install', 'update', 'enable'].includes(operation.action))
        throw new AppStoreError('app_store_operation_stale');
      const plan = await this.installations.getPlan(operation.owner, operation.planId);
      const value = plan?.graph.find((node) => node.itemId === plan.itemId)?.settings.credential;
      if (!plan || !value || typeof value !== 'object' || !('secretRef' in value))
        throw new AppStoreError('app_store_configuration_invalid');
      return this.authority.consume(
        operation.owner,
        {
          itemId: plan.itemId,
          configurationKey: 'credential',
          secretRef: value.secretRef
        },
        async (reference) => {
          const identity = reference.externalIdentity;
          if (identity?.providerId !== 'feishu' || reference.owner.kind !== 'local-owner')
            throw new AppStoreError('app_store_forbidden');
          const binding = bindingSchema.parse({
            installationId: operation.installationId,
            owner: reference.owner,
            tenantId: reference.tenantId,
            providerAppId: identity.providerAppId,
            externalAccountId: identity.externalAccountId
          });
          await this.engine.query(
            `INSERT INTO plugin_resource_external_containers
          (installation_id,binding_json,initial_operation_id,initial_plan_id,initial_secret_ref)
          VALUES(?,?,?,?,?) ON CONFLICT(installation_id) DO NOTHING`,
            [operation.installationId, JSON.stringify(binding), operation.id, plan.id, reference.id]
          );
          const existing = await this.binding(operation.owner, operation.installationId);
          if (JSON.stringify(existing) !== JSON.stringify(binding))
            throw new AppStoreError('app_store_forbidden');
          await this.data(binding, 'provision').provision(binding);
          return task(binding, plan);
        }
      );
    });
  }

  async cleanup(input: AppStoreOperation, inputScope: AppStorePreparationScope): Promise<void> {
    const operation = structuredClone(input),
      scope = structuredClone(inputScope);
    await this.guarded(operation, scope, () =>
      this.authority.consumeOwner(operation.owner, scope.target.hostId, async () => {
        if (!['disable', 'uninstall'].includes(operation.action) || operation.planId !== null)
          throw new AppStoreError('app_store_operation_stale');
        if (operation.action === 'disable') return;
        const binding = await this.binding(operation.owner, operation.installationId);
        if (binding) {
          const present = await this.credentials.describeRecord(
            binding.tenantId,
            credentialKey('external-app-data-key', binding.installationId)
          );
          if (present.configured) await this.data(binding, 'destroy').destroy(binding);
          else await this.storage.clear(binding.installationId);
        } else {
          // With no binding, a key would be unexplained historical/corrupt state.
          // Refuse an unverifiable cleanup receipt instead of silently orphaning it.
          const principal = await this.engine.query(
            'SELECT tenant_id FROM host_owners WHERE singleton=1 AND owner_id=?',
            [operation.owner.id]
          );
          const tenantId = String(principal.rows[0]?.['tenant_id'] ?? '');
          if (
            (
              await this.credentials.describeRecord(
                tenantId,
                credentialKey('external-app-data-key', operation.installationId)
              )
            ).configured
          )
            throw new AppStoreError('app_store_forbidden');
          await this.storage.clear(operation.installationId);
        }
      })
    );
  }
}

/** The desktop host's containers over its SQLite owner database. */
export class SqliteExternalAppContainers extends ExternalAppContainers {
  static async open(
    db: SqliteDatabase,
    installations: AppStoreInstallations,
    authority: LocalPluginCredentialAuthority,
    credentials: CredentialStore,
    withPlugin: <T>(owner: AppStoreOwner, task: () => Promise<T>) => Promise<T>
  ) {
    await migratePluginResources(db);
    return new SqliteExternalAppContainers(
      sqliteEngine(db),
      {
        lifetime: (lifecycle, task) => db.withLifecycleCommitGuard(lifecycle, task),
        readConsumer: (task) => db.withReadConsumerGuard(task)
      },
      installations,
      authority,
      credentials,
      await openSqliteExternalAppDataStorage(db),
      withPlugin
    );
  }
}

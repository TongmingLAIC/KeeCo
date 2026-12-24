import type { Pool, PoolClient } from 'pg';
import { readResourceIdentity, type ResourceAuthentication } from '@keeco/identity';
import type { PluginComponentBinding } from '@keeco/contracts';
import connectors, {
  type WebConnectorContribution
} from '@keeco/plugins/composition/bindings/web.connector';
import {
  pgAccountPluginComponentIsCurrent,
  StandardPluginError,
  type StandardActor,
  type StandardPluginService
} from '@keeco/plugin-platform';
import { initializeHostBundle, type HostBundle, type HostBundleOwner } from './builtin-bundles.js';
import { PluginUnavailableError } from './plugin-errors.js';

export interface WebPluginUse {
  actor: StandardActor;
  accountId: string;
  binding: PluginComponentBinding;
}

/** Account-scoped admission to a real shared Cordis service. Business repositories
 * retain their own identity and resource authorization; this owns no content. */
export class WebPluginAdmission {
  private readonly preparing = new Map<string, ReturnType<typeof initializeHostBundle>>();
  private readonly shared = new WeakMap<
    WebPluginUse,
    { digest: string; supply: HostBundle['supply'] }
  >();
  constructor(
    private readonly options: {
      pool: Pool;
      service: StandardPluginService;
      host: HostBundleOwner;
      bundles: readonly HostBundle[];
      sharedReady?(packageKey: string, digest: string): boolean;
      ownerContext(accountId: string): Promise<{ tenantId: string; userId: string } | null>;
    }
  ) {}

  private async actor(proof: ResourceAuthentication) {
    if (!(await readResourceIdentity(this.options.pool, { account: proof })))
      throw Object.assign(new Error('plugin_credential_revoked'), { statusCode: 403 });
    return this.ownerActor(proof.accountId);
  }

  private async ownerActor(accountId: string) {
    const context = await this.options.ownerContext(accountId);
    if (!context) throw Object.assign(new Error('plugin_account_unavailable'), { statusCode: 403 });
    return { tenantId: context.tenantId, subjectId: context.userId, subjectKind: 'user' as const };
  }

  private prepare(actor: StandardActor, accountId: string, bundle: HostBundle) {
    const key = JSON.stringify([
      accountId,
      actor.tenantId,
      actor.subjectId,
      bundle.supply.packageKey
    ]);
    let preparing = this.preparing.get(key);
    if (!preparing) {
      preparing = initializeHostBundle(this.options.service, actor, bundle, {
        enabled: this.options.host.available(bundle.supply.digest)
      }).finally(() => this.preparing.delete(key));
      this.preparing.set(key, preparing);
    }
    return preparing;
  }

  async installation(proof: ResourceAuthentication, domain: string) {
    const actor = await this.actor(proof);
    const bundle = this.options.bundles.find(
      (row) => row.supply.packageKey === `@keeco/plugins/${domain}`
    );
    if (!bundle) throw new PluginUnavailableError();
    const installation = await this.prepare(actor, proof.accountId, bundle);
    if (installation.owner?.kind !== 'account' || installation.owner.id !== proof.accountId)
      throw Object.assign(new Error('plugin_owner_changed'), { statusCode: 403 });
    return { actor, installation };
  }

  async resolve(proof: ResourceAuthentication, domain: string): Promise<WebPluginUse> {
    const { actor, installation } = await this.installation(proof, domain);
    return this.activeBinding(actor, installation, proof.accountId);
  }

  /** The trust store supplies the verified session owner or the owner of a valid invitation.
   * A joining device has only its one-use code, not the issuing account's login session. */
  async devicePairing(accountId: string) {
    const actor = await this.ownerActor(accountId);
    const providers: readonly WebConnectorContribution[] = connectors;
    const owners = providers.filter((provider) => provider.link && provider.pairingPackage);
    const packageKey = owners.length === 1 && owners[0]?.pairingPackage?.();
    if (!packageKey) throw new PluginUnavailableError();
    const bundle = this.options.bundles.find((row) => row.supply.packageKey === packageKey);
    if (!bundle) throw new PluginUnavailableError();
    const installation = await this.prepare(actor, accountId, bundle);
    if (installation.owner?.kind !== 'account' || installation.owner.id !== accountId)
      throw new PluginUnavailableError();
    const use = await this.activeBinding(actor, installation, accountId);
    return (client: PoolClient) => this.check(client, use, true);
  }

  private async activeBinding(
    actor: StandardActor,
    installation: Awaited<ReturnType<typeof initializeHostBundle>>,
    accountId: string
  ) {
    if (
      installation.desiredState !== 'enabled' ||
      !['active', 'partially_active'].includes(installation.observedState)
    )
      throw new PluginUnavailableError();
    const binding = await this.options.service
      .componentBinding(actor, installation.id, 'host')
      .catch((error) => {
        // Revocation can advance the installation between the binding snapshot and its CAS.
        if (
          error instanceof StandardPluginError &&
          ['conflict', 'cas_conflict', 'not_found', 'owner_unavailable'].includes(error.code)
        )
          throw new PluginUnavailableError();
        throw error;
      });
    const use = { actor, accountId, binding };
    // A different live replica can own the acquisition. Its exact receipt must still be current.
    if (!this.options.host.ready(binding.installationId, binding.resourceId)) {
      const { revision } = await this.options.service.inspect(actor, installation.id);
      const native = this.options.host.binding(revision);
      if (
        !native ||
        revision.digest !== binding.packageDigest ||
        revision.packageId !== binding.packageId ||
        native.supply.packageKey !== binding.packageKey
      )
        throw new PluginUnavailableError();
      this.shared.set(use, { digest: revision.digest, supply: native.supply });
      await this.check(this.options.pool, use, false);
    }
    return use;
  }

  /** Run inside the original business transaction. The tenant lock is the same
   * lock used by StandardPluginStore, so stop/trust changes cannot pass a write.
   * No service calls here: their independent mutation transaction would deadlock. */
  async check(db: Pool | PoolClient, use: WebPluginUse, lock: boolean): Promise<void> {
    const { binding } = use;
    const native = this.shared.get(use);
    if (
      !(await pgAccountPluginComponentIsCurrent(db, use, lock)) ||
      (!this.options.host.ready(binding.installationId, binding.resourceId) &&
        !(
          binding.componentId === 'host' &&
          native?.digest === binding.packageDigest &&
          native.supply.packageKey === binding.packageKey &&
          this.options.sharedReady?.(binding.packageKey, native.supply.digest)
        ))
    )
      throw new PluginUnavailableError();
  }

  async domain(proof: ResourceAuthentication, installationId: string): Promise<string> {
    const actor = await this.actor(proof);
    const state = await this.options.service.inspect(actor, installationId).catch((error) => {
      if (
        error instanceof StandardPluginError &&
        ['not_found', 'unauthorized'].includes(error.code)
      )
        throw Object.assign(new Error('plugin_permission_out_of_scope'), { statusCode: 403 });
      throw error;
    });
    if (
      state.installation.owner?.kind !== 'account' ||
      state.installation.owner.id !== proof.accountId ||
      state.installation.scopeKind !== 'user' ||
      state.installation.scopeId !== actor.subjectId ||
      state.installation.observedState === 'tombstoned' ||
      !this.options.host.binding(state.revision)
    )
      throw Object.assign(new Error('plugin_permission_out_of_scope'), { statusCode: 403 });
    return state.revision.packageKey.replace(/^@keeco\/plugins\//, '');
  }
}

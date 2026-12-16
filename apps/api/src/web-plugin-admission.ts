import type { Pool, PoolClient } from 'pg';
import { readResourceIdentity, type ResourceAuthentication } from '@keeco/identity';
import type { PluginComponentBinding } from '@keeco/contracts';
import { starmapPackage } from '@keeco/plugins/starmap';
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
  private readonly preparing = new Map<string, Promise<void>>();
  constructor(
    private readonly options: {
      pool: Pool;
      service: StandardPluginService;
      host: HostBundleOwner;
      bundles: readonly HostBundle[];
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

  async provision(proof: ResourceAuthentication): Promise<void> {
    const actor = await this.actor(proof);
    let preparing = this.preparing.get(proof.accountId);
    if (!preparing) {
      preparing = (async () => {
        for (const bundle of this.options.bundles)
          await initializeHostBundle(this.options.service, actor, bundle, {
            enabled: this.options.host.available(bundle.supply.digest)
          });
      })().catch((error) => {
        this.preparing.delete(proof.accountId);
        throw error;
      });
      this.preparing.set(proof.accountId, preparing);
      if (this.preparing.size > 256) this.preparing.delete(this.preparing.keys().next().value!);
    }
    await preparing;
  }

  async installation(proof: ResourceAuthentication, domain: string) {
    if (proof.kind !== 'device-resource') await this.provision(proof);
    const actor = await this.actor(proof);
    const bundle = this.options.bundles.find(
      (row) => row.supply.packageKey === `@keeco/plugins/${domain}`
    );
    if (!bundle) throw new PluginUnavailableError();
    const installation = await initializeHostBundle(this.options.service, actor, bundle, {
      enabled: this.options.host.available(bundle.supply.digest)
    });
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
    const bundle = this.options.bundles.find((row) => row.supply.packageKey === starmapPackage);
    if (!bundle) throw new PluginUnavailableError();
    const installation = await initializeHostBundle(this.options.service, actor, bundle, {
      enabled: this.options.host.available(bundle.supply.digest)
    });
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
    if (!this.options.host.ready(binding.installationId, binding.resourceId))
      throw new PluginUnavailableError();
    return { actor, accountId, binding };
  }

  /** Run inside the original business transaction. The tenant lock is the same
   * lock used by StandardPluginStore, so stop/trust changes cannot pass a write.
   * No service calls here: their independent mutation transaction would deadlock. */
  async check(db: Pool | PoolClient, use: WebPluginUse, lock: boolean): Promise<void> {
    if (
      !(await pgAccountPluginComponentIsCurrent(db, use, lock)) ||
      !this.options.host.ready(use.binding.installationId, use.binding.resourceId)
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
      !this.options.host.ownsDigest(state.revision.digest)
    )
      throw Object.assign(new Error('plugin_permission_out_of_scope'), { statusCode: 403 });
    return state.revision.packageKey.replace(/^@keeco\/plugins\//, '');
  }
}

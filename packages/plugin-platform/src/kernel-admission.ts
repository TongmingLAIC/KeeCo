import type { CallSource, KernelInstallation } from '@keeco/harness/kernel';
import type { Call } from '@keeco/kernel-api';
import type { StorageTransaction } from '@keeco/storage/driver';

/** A person as the host's account directory resolves them. `id` is the authoritative identity. */
export interface KernelOwner {
  readonly id: string;
  readonly tenantId: string;
  readonly userId: string;
}
export interface AdmissionRequest {
  /** The package key of the plugin. */
  readonly plugin: string;
  readonly source: CallSource;
}

/** The authority a host lends the kernel. Every method refuses with a `KernelRefusal`. */
export interface KernelAdmission {
  /**
   * Runs `work` while the plugin is installed and enabled for the caller and the caller may use the
   * source's permission. Every commit inside `work` holds to both; a refusal rolls it back.
   */
  admit<T>(request: AdmissionRequest, work: (owner: KernelOwner) => Promise<T>): Promise<T>;
  /** Installs and starts a plugin on its first use, on a host that waits for that. */
  prepare?(plugin: string): Promise<void>;
  /** Background work for a person, as the host can prove them now. Null while they may not run it. */
  restore(plugin: string, owner: KernelOwner): Promise<CallSource | null>;
  /** At most `limit` people who have the plugin enabled, those without a plan `key` first. */
  unplanned(plugin: string, key: string, limit: number): Promise<readonly KernelOwner[]>;
}

/** The package key: a Loader entry is named after the module it mounts. */
export const pluginOf = ({ entry }: KernelInstallation): string => entry.fiber.entry!.options.name;

/** The transaction a call holds open, so that what it plans and sends commits with what it writes. */
export class OpenTransactions {
  private readonly open = new WeakMap<Call, { tx: StorageTransaction; owner: KernelOwner }>();
  of(call: Call) {
    return this.open.get(call);
  }
  async hold<T>(
    call: Call,
    tx: StorageTransaction,
    owner: KernelOwner,
    work: () => Promise<T>
  ): Promise<T> {
    const outer = this.open.get(call);
    this.open.set(call, { tx, owner });
    try {
      return await work();
    } finally {
      if (outer) this.open.set(call, outer);
      else this.open.delete(call);
    }
  }
}

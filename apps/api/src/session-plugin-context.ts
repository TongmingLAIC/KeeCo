import type { ExecutionPrincipal } from '@keeco/agent-runtime';

/** Per-request possession proofs must stay live, but are not metadata versions. */
export function sessionPluginContextIdentity(principal: ExecutionPrincipal) {
  const owner = principal.localOwnerAuthentication;
  return {
    ...principal,
    ...(owner
      ? {
          localOwnerAuthentication: {
            kind: owner.kind,
            ownerId: owner.ownerId,
            deviceId: owner.deviceId
          }
        }
      : {})
  };
}

/** Versioned discovery metadata, never an invocation authorization or a live scope. */
export class SessionPluginContextCache {
  private readonly entries = new Map<string, { expires: number; value: Promise<unknown> }>();

  private generation = 0;

  invalidate() {
    this.generation++;
    this.entries.clear();
  }

  async read<T>(key: string, load: () => Promise<T>, maxAgeMs = 300_000): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const generation = this.generation;
      let entry = this.entries.get(key);
      if (!entry || entry.expires <= Date.now()) {
        // Bound memory and periodically refresh non-durable runtime availability.
        if (this.entries.size >= 8) this.entries.delete(this.entries.keys().next().value!);
        const value = Promise.resolve()
          .then(load)
          .then((result) => structuredClone(result));
        entry = { expires: Date.now() + maxAgeMs, value };
        this.entries.set(key, entry);
        value.catch(() => {
          if (this.entries.get(key)?.value === value) this.entries.delete(key);
        });
      }
      try {
        const result = await entry.value;
        if (generation === this.generation) return structuredClone(result) as T;
      } catch (error) {
        if (generation === this.generation) throw error;
      }
    }
    throw new Error('Plugin context changed during discovery; retry the request');
  }
}

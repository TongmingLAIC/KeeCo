import { createHash } from 'node:crypto';
import {
  CreatorError,
  type CreatorContribution,
  type CreatorPin,
  type CreatorCapability,
  type CreatorCommand
} from './types.js';

/** Stable JSON digest: object insertion order is never an approval boundary. */
export function creatorDigest(value: unknown): string {
  const canonical = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(canonical);
    if (entry && typeof entry === 'object')
      return Object.fromEntries(
        Object.entries(entry)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => [key, canonical(item)])
      );
    return entry;
  };
  return `sha256:${createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex')}`;
}

/** Old implementations can remain registered for in-flight pins after an update. */
export class CreatorRegistry {
  private readonly versions = new Map<string, CreatorContribution>();
  private readonly current = new Map<string, string>();
  private readonly mounted = new Map<string, symbol>();
  private readonly revoked = new Set<string>();
  private readonly recovering = new Map<string, Promise<void>>();
  private recover?: (pin: CreatorPin) => Promise<CreatorContribution>;

  setRecovery(recover: (pin: CreatorPin) => Promise<CreatorContribution>): void {
    if (this.recover) throw new CreatorError('creator_recovery_already_bound');
    this.recover = recover;
  }

  async ensure(pin: CreatorPin): Promise<void> {
    this.assertEnabled(pin);
    const key = creatorDigest(pin);
    if (this.versions.has(key)) return;
    if (!this.recover) throw new CreatorError('creator_plugin_version_unavailable');
    let pending = this.recovering.get(key);
    if (!pending) {
      pending = this.recover(structuredClone(pin)).then((contribution) => {
        this.assertEnabled(pin);
        if (creatorDigest(contribution.pin) !== key)
          throw new CreatorError('creator_plugin_binding_changed');
        this.versions.set(key, contribution);
      });
      this.recovering.set(key, pending);
      void pending.finally(() => this.recovering.delete(key)).catch(() => {});
    }
    await pending;
    this.assertEnabled(pin);
  }

  private assertEnabled(pin: CreatorPin): void {
    if (this.revoked.has(pin.plugin)) throw new CreatorError('creator_plugin_disabled');
    if (!this.current.has(pin.plugin)) throw new CreatorError('creator_plugin_version_unavailable');
  }

  register(contribution: CreatorContribution): () => void {
    const key = creatorDigest(contribution.pin);
    if (this.mounted.has(key)) throw new CreatorError('creator_plugin_duplicate');
    const names = new Set<string>();
    const capabilities = new Set<string>();
    for (const command of contribution.commands) {
      if (!/^[a-z][a-z0-9-]*$/.test(command.name) || names.has(command.name))
        throw new CreatorError('creator_command_duplicate');
      names.add(command.name);
      if (!contribution.capabilities.some((capability) => capability.id === command.capability))
        throw new CreatorError('creator_command_capability_missing');
    }
    for (const capability of contribution.capabilities) {
      if (capabilities.has(capability.id)) throw new CreatorError('creator_capability_duplicate');
      capabilities.add(capability.id);
    }
    for (const existing of this.active()) {
      if (existing.pin.plugin === contribution.pin.plugin) continue;
      if (existing.commands.some((command) => names.has(command.name)))
        throw new CreatorError('creator_command_duplicate');
      if (existing.capabilities.some((capability) => capabilities.has(capability.id)))
        throw new CreatorError('creator_capability_duplicate');
    }
    // Disposing an older Cordis generation must not discard in-flight bindings.
    // A same-pin remount reuses its retained implementation, never replaces it.
    if (!this.versions.has(key)) this.versions.set(key, contribution);
    this.current.set(contribution.pin.plugin, key);
    const mount = Symbol('creator-contribution-mount');
    this.mounted.set(key, mount);
    return () => {
      if (this.mounted.get(key) !== mount) return;
      this.mounted.delete(key);
      if (this.current.get(contribution.pin.plugin) === key)
        this.current.delete(contribution.pin.plugin);
    };
  }

  setEnabled(plugin: string, enabled: boolean): void {
    if (enabled) this.revoked.delete(plugin);
    else this.revoked.add(plugin);
  }

  private active(): CreatorContribution[] {
    return [...this.current.entries()]
      .filter(([plugin]) => !this.revoked.has(plugin))
      .flatMap(([, key]) => this.versions.get(key) ?? []);
  }

  commands(): (CreatorCommand & { pin: CreatorPin; inputSchema: Record<string, unknown> })[] {
    return this.active().flatMap((entry) =>
      entry.commands.map((command) => ({
        ...command,
        pin: structuredClone(entry.pin),
        // Zod adds a non-enumerable ~standard runtime adapter. Only the JSON
        // Schema data belongs in a model/tool catalogue, not that adapter.
        inputSchema: structuredClone(
          entry.capabilities
            .find((capability) => capability.id === command.capability)!
            .schema.toJSONSchema()
        )
      }))
    );
  }

  /** Only an actual leading command in the latest human message is eligible. */
  match(text: string): (CreatorCommand & { pin: CreatorPin; requirement: string }) | null {
    const match = /^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (!match) return null;
    const command = this.commands().find((entry) => entry.name === match[1]);
    return command ? { ...command, requirement: match[2]?.trim() ?? '' } : null;
  }

  pins(): Record<string, CreatorPin> {
    return Object.fromEntries(
      this.active().flatMap((entry) =>
        entry.capabilities.map((capability) => [capability.id, structuredClone(entry.pin)])
      )
    );
  }

  resolve(capability: string, pin: CreatorPin): CreatorCapability {
    this.assertEnabled(pin);
    const contribution = this.versions.get(creatorDigest(pin));
    const result = contribution?.capabilities.find((entry) => entry.id === capability);
    if (!result) throw new CreatorError('creator_plugin_version_unavailable');
    return result;
  }
}

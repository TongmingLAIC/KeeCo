import { Service, type Context } from '@keeco/cordis';
import {
  lookupInstalledSkill,
  type InstalledSkillCatalog,
  type SessionCatalogItem
} from '@keeco/contracts';
import type { ExecutionPrincipal } from '@keeco/agent-runtime';
export interface SessionSkillActor {
  tenantId: string;
  userId: string;
  authentication?: ExecutionPrincipal['accountAuthentication'];
}

export interface SessionSkillCatalog extends InstalledSkillCatalog {
  unavailableItems?: SessionCatalogItem[];
}
export type InstalledSkillProvider = (actor: SessionSkillActor) => Promise<SessionSkillCatalog>;

declare module '@keeco/cordis' {
  interface Context {
    sessionSkills: SessionSkillProviders;
  }
}

/** Providers contribute actor-visible installation pins. Execution verifies the pins with the skill owner. */
export class SessionSkillProviders extends Service {
  private readonly sources = new Map<string, { read: InstalledSkillProvider }>();

  constructor(ctx: Context) {
    super(ctx, 'sessionSkills');
  }

  registerProvider(name: string, source: InstalledSkillProvider) {
    return this.ctx.effect(() => {
      if (this.sources.has(name)) throw new Error('skill_provider_already_registered');
      this.sources.set(name, { read: source });
      return () => {
        this.sources.delete(name);
      };
    }, 'sessionSkills.registerProvider');
  }

  async list(
    actor: SessionSkillActor,
    options?: { includeUnavailableItems?: boolean }
  ): Promise<SessionSkillCatalog> {
    const entries = [...this.sources];
    const results = await Promise.allSettled(
      entries.map(([, source]) => Promise.resolve().then(() => source.read(actor)))
    );
    const catalog: SessionSkillCatalog = { data: [], unavailable: [] };
    for (const [index, result] of results.entries()) {
      const [name, source] = entries[index]!;
      if (result.status === 'fulfilled' && this.sources.get(name) === source) {
        catalog.data.push(...result.value.data);
        catalog.unavailable.push(...result.value.unavailable);
        if (options?.includeUnavailableItems && result.value.unavailableItems?.length)
          (catalog.unavailableItems ??= []).push(...result.value.unavailableItems);
      } else catalog.unavailable.push(name);
    }
    return catalog;
  }

  async get(actor: SessionSkillActor, name: string, caller: 'user' | 'model') {
    return lookupInstalledSkill(await this.list(actor), name, caller);
  }
}

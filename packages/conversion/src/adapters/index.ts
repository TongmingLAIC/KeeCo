import type {
  ConversionInstallations,
  ConversionDrafts,
  ConversionSkills
} from './catalog-ports.js';
import type { ArtifactService } from '@keeco/artifacts';
import type { MatterHistoryReader } from '@keeco/legacy-history';
import type { ConversionServiceDeps } from '../service.js';
import type { ConversionJob } from '../types.js';
import { createAgentPlatformConstructionResolver } from './agent-platform-construction.js';
import { createArtifactSourceResolver } from './artifacts-sources.js';
import { createCatalogProductWriter } from './catalog-products.js';
import { createMatterExperienceResolver } from './matter-experience.js';
import { createSkillNativeBuilder, type SkillDraftGenerator } from './skills-native.js';

/**
 * Composition helper (P21e round 2, US11 slice (c) revision): build the real
 * port set from the real domain authorities. Every authority is optional AT
 * THIS SEAM — the service keeps each feature's honest refusal when its
 * authority is absent (503-class conversion_* errors), so a missing authority
 * never degrades into fake success; it simply stays unbound.
 *
 * The collaboration construction lane (starter / canceller / receipt
 * observer) retired with the collaboration aggregate: the package no longer
 * depends on `@keeco/collaboration`, and no production composition binds
 * those ports. They stay declared (nullable) on `ConversionServiceDeps` —
 * non-native construction keeps its honest `conversion_collaboration_unbound`
 * refusal until a unified-Session starter exists. The transitional adapters
 * live on as a test fixture driving the retired authority
 * (`tests/helpers/conversion-collaboration-fixture.ts`).
 */

export interface ConversionPortAuthorities {
  /** Artifacts plane for owner-checked attachment sources. */
  artifacts?: ArtifactService | null;
  /** Matter domain for experience snapshots. */
  matter?: Pick<MatterHistoryReader, 'get' | 'memory' | 'events'> | null;
  /** Agent lifecycle (verified installation chain) for construction resolution. */
  agentLifecycle?: ConversionInstallations | null;
  /** Installed agent id pinned as the construction agent; required for the
   * construction resolver to bind. */
  constructionAgentId?: string;
  /** Agent-platform store (agent + workflow draft lookup for `products`). */
  agentPlatform?: ConversionDrafts | null;
  /** Skill catalog (skill drafts for `products` and the `native` builder). */
  skills?: ConversionSkills | null;
  /** Drafting capability for the native skill builder; null keeps the native
   * path refusing (no echo). */
  nativeSkillGenerator?: SkillDraftGenerator | null;
}

export function composeConversionPorts(
  authorities: ConversionPortAuthorities
): Pick<
  ConversionServiceDeps,
  'sources' | 'experience' | 'constructionAgents' | 'products' | 'native'
> {
  const constructionAgentId = authorities.constructionAgentId?.trim() ?? '';
  return {
    sources: authorities.artifacts ? createArtifactSourceResolver(authorities.artifacts) : null,
    experience: authorities.matter ? createMatterExperienceResolver(authorities.matter) : null,
    constructionAgents:
      authorities.agentLifecycle && constructionAgentId !== ''
        ? createAgentPlatformConstructionResolver(authorities.agentLifecycle, {
            constructionAgentId
          })
        : null,
    products: authorities.agentPlatform
      ? createCatalogProductWriter({
          agentPlatform: authorities.agentPlatform,
          skills: authorities.skills ?? null
        })
      : null,
    native: authorities.skills
      ? createSkillNativeBuilder(authorities.skills, {
          generate: authorities.nativeSkillGenerator ?? null
        })
      : null
  };
}

export { createAgentPlatformConstructionResolver } from './agent-platform-construction.js';
export type { AgentPlatformConstructionOptions } from './agent-platform-construction.js';
export { createArtifactSourceResolver } from './artifacts-sources.js';
export { createCatalogProductWriter } from './catalog-products.js';
export type { CatalogProductWriterDeps } from './catalog-products.js';
export { createMatterExperienceResolver } from './matter-experience.js';
export { createSkillNativeBuilder } from './skills-native.js';
export type { SkillDraftGenerator, SkillNativeBuilderOptions } from './skills-native.js';
export type { ConversionJob };

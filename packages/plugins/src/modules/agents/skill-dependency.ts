import type { AppStoreOwner } from '@keeco/contracts';
import type { PublicationSource } from '../../composition/slots/resource.provider.js';

import type { SkillConsumer } from '../../libraries/publication/agent.js';
export type { SkillConsumer, SkillVerification } from '../../libraries/publication/agent.js';
interface SkillVersion {
  tenantId: string;
  skillId: string;
  revisionId: string;
  revisionSourceDigest: string;
  manifestDigest: string;
  entryContentDigest: string;
  publicationDigest: string;
  artifactDigest: string;
}
export interface SkillDependencySource {
  resolvePublished(
    owner: AppStoreOwner,
    itemId: string,
    versionId: string,
    service: SkillConsumer
  ): Promise<SkillVersion>;
  resolveInstalled(
    owner: AppStoreOwner,
    itemId: string,
    versionId: string,
    service: SkillConsumer
  ): Promise<SkillVersion>;
}

export function isSkillSource(
  source: PublicationSource | undefined
): source is PublicationSource & SkillDependencySource {
  return (
    !!source &&
    'resolvePublished' in source &&
    typeof source.resolvePublished === 'function' &&
    'resolveInstalled' in source &&
    typeof source.resolveInstalled === 'function'
  );
}

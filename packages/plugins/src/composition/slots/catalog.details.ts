import type { ExternalAgentAvailability, hostedSkillPresentation } from '@keeco/contracts';
import type { StandardPackageSupply, StandardRevision } from '@keeco/plugin-platform';

export interface CatalogDetails {
  packageKey: string;
  contents?: {
    tools: readonly string[];
    skills: readonly (ReturnType<typeof hostedSkillPresentation> & { instruction: string })[];
    templateLibrary?: string;
  };
  externalAgentProvider?: ExternalAgentAvailability['provider'];
  featuredTitle?: boolean;
  bundledDocumentation?: boolean;
  hidden?: boolean;
  sealedAliases?: { component: string; packages: readonly string[] };
  shipped?(digest: string): boolean;
  archive?(
    revision: Pick<StandardRevision, 'packageKey' | 'digest'>,
    shipped?: StandardPackageSupply
  ): StandardPackageSupply | undefined;
  displayText?(digest: string, text: string): string;
}

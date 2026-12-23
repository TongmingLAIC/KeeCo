import type { Context, Plugin } from '@keeco/cordis';
import type { InstalledSkillEntry } from '@keeco/contracts';
import type {
  StandardActor,
  StandardPackageSupply,
  StandardPluginService
} from '@keeco/plugin-platform';
import type { InstalledMcpOwner } from '@keeco/protocol-mcp';

export interface SkillCatalogSession {
  workspaceId: string;
  service: Pick<StandardPluginService, 'installationContext'>;
  owner: Pick<InstalledMcpOwner, 'availableComponents'>;
}

export interface SkillGuide {
  supply: StandardPackageSupply;
  memberKey: string;
  actor: string;
  key: string;
  available(
    session: SkillCatalogSession,
    actor: StandardActor,
    source: 'http-session' | 'trusted-local'
  ): Promise<boolean>;
}

export interface SkillProvider<Service = never, RecordType = never> {
  packageKey: string;
  installedOnly?: true;
  source?: {
    bundle: Parameters<typeof import('../host-bundle.js').readHostBundle>[0];
    actor: string;
    definitions: readonly { key: string; slug?: string; version: string }[];
  };
  create?(service: Service): Plugin.Object;
  ensure?(context: Context, tenantId: string): Promise<void> | undefined;
  guide?: SkillGuide;
  installed?(tenantId: string, rows: readonly RecordType[]): InstalledSkillEntry[];
}

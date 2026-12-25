import type {
  SkillHubClient,
  SkillHubAcquisitionService,
  HubTarget,
  SkillsAdmin
} from '@keeco/skills';
import type { ExecutionInstructionProvider, RunRecord } from '@keeco/agent-runtime';
export interface SkillToolsHost {
  installedSkillCatalog?: (
    run: RunRecord
  ) => Promise<import('@keeco/contracts').InstalledSkillCatalog>;
  skillHub?: (
    run: RunRecord,
    operation?: 'preview'
  ) => Promise<{
    client: SkillHubClient;
    acquisitions: SkillHubAcquisitionService;
    target: HubTarget;
  } | null>;
  /** Verified instruction bytes for the run's pinned revisions. */
  instructions?: () => ExecutionInstructionProvider | null;
  /** The host's skills administration owner; absent = fail closed. */
  skillsAdmin?: () => SkillsAdmin | null;
  /** Durable Session id the admin surface is scoped to, or null to refuse. */
  skillSession?: (run: RunRecord) => Promise<string | null>;
}

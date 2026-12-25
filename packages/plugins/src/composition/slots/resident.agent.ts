import type { TaskCommand } from '@keeco/automation/contracts';

export interface ResidentAgentDefinition<Spec> {
  key: string;
  primary?: boolean;
  previousAlias?: import('@keeco/session').SessionAliasSourceKind;
  load(host: { items?: boolean }): {
    version: string;
    name: string;
    spec: Spec;
    skills: readonly { name: string; title: string; description: string; instruction: string }[];
    defaultTasks?(resident: { id: string; agentId: string; homeSessionId: string }): TaskCommand[];
    /** Write keys of default tasks that an earlier version provisioned. */
    retiredTasks?(resident: { id: string }): string[];
  };
}

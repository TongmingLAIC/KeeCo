import type { ComponentType, ReactNode, RefObject } from 'react';
import type { AgentCatalogView } from '@keeco/shared/api';
import type { AgentInputComposerCapabilityGroup } from '@keeco/components/advanced';
import type { SessionTaskMode, ExternalAgentSelection, ProjectView } from '@keeco/contracts';
import type { externalAgentProfile } from '@keeco/shared/assets/logos/coding-agents';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import { useMemo, useState } from 'react';
import type { AgentInputComposerAgent } from '@keeco/components/advanced';
import type { NativeAgentSource } from '@keeco/contracts';
import { capabilitySettingsHref } from '../pages/capabilities/capabilityNavigation';
import { readSkillLaunchSelectionsState } from '../skillLaunchNavigation';
import {
  type SessionDraftScope,
  loadSessionSkillSelections,
  saveSessionSkillSelections
} from '../session/sessionDraft';
import type { SessionSkillSelection } from '@keeco/shared/pluginUI/sessionComposerIntegration';
import { sessionProjects } from './sessionProjects';

export type ReviewAgent = {
  id: string;
  name: string;
  installationId?: string;
  installationRevisionId?: string;
};
type DirectoryOptions = {
  signedIn: boolean;
  local: boolean;
  showingCommands: boolean;
  agentId?: string;
  mention: boolean;
  nativeHistory?: NativeAgentSource | null;
  sessionId?: string;
};
type Agents = {
  ReviewAgentPicker: ComponentType<{
    agent: ReviewAgent | undefined;
    onSelect: (agent: ReviewAgent | undefined) => void;
    disabled: boolean;
  }>;
  useSessionAgents(
    enabled: boolean,
    local: boolean
  ): {
    choices: AgentInputComposerAgent[];
    published: AgentCatalogView[] | undefined;
    loading: boolean;
    error: Error | null;
    retry: () => Promise<unknown>;
    fetching: boolean;
  };
};
type Delegation = { externalAgent?: ExternalAgentSelection; externalProjectGrantId?: string };
type DelegatedAgents = {
  externalAgentProvider(id?: string): unknown;
  nativeAgent(source: NativeAgentSource): { id: string; name: string };
  nativeProfile(source: NativeAgentSource): ReturnType<typeof externalAgentProfile>;
  useDelegatedAgents(
    options: DirectoryOptions & {
      browsingAgents: boolean;
      getProject?: (id: string) => Promise<{ project: ProjectView }>;
      projectMessage?: (error: unknown) => string;
      settingsHref: (selection: {
        external: string;
        directoryProject?: string;
        directorySession?: string;
      }) => string;
    }
  ): {
    choices: AgentInputComposerAgent[];
    loading: boolean;
    prepare(options: {
      text: string;
      reviewedPlan: boolean;
      plainText: boolean;
      command: boolean;
      taskMode?: SessionTaskMode;
      currentProjectId: string | null;
      isCurrent: () => boolean;
      setNotice: (content: ReactNode) => void;
    }): Delegation | undefined | Promise<Delegation | undefined>;
    goalDisabledReason?: string;
    compactDisabledReason?: string;
    modelLabel?: string;
    taskMode?: 'execute';
    unavailableModes?: { ask: string; plan: string };
    historyControls: (state: string | undefined, refresh: () => unknown) => ReactNode;
  };
};
type SkillLaunch = {
  clearSkillSelections?: boolean;
  skillReference?: SessionSkillSelection & { name: string };
  skillReferences?: (SessionSkillSelection & { name: string })[];
};
type SkillComposer = {
  SkillLaunchConflict: ComponentType<{ retry: () => void; discard: () => void }>;
  useComposerSkills(options: {
    operationScope: string;
    activeScope: RefObject<string>;
    signedIn: boolean;
    remoteSession: boolean;
    showingCommands: boolean;
    catalogView?: string;
    storage: { read(): SessionSkillSelection[]; write(values: SessionSkillSelection[]): void };
    prefill?: SkillLaunch;
    agentId?: string;
    setNotice: (notice?: string) => void;
    locked?: boolean;
    tenantId?: string;
  }): {
    skills: SessionSkillSelection[];
    reviewSkillChange(text: string, completed: () => void): boolean;
    prepareLaunch(input: SkillLaunch): { error?: string; blocked?: boolean; commit(): void };
    reset(): void;
    groups: AgentInputComposerCapabilityGroup[];
    attachmentPrompt?: string;
    validate(id?: string): boolean;
    notices: ReactNode;
    dialog: ReactNode;
    blocked: boolean;
    requiresNextTurn?: boolean;
    accepted(): void;
  };
};
const agents = optionalContribution<Agents>(
  'session.agents',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.agents.ts',
    { eager: true, import: 'default' }
  )
);
const delegation = optionalContribution<DelegatedAgents>(
  'session.delegation',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.delegation.ts',
    { eager: true, import: 'default' }
  )
);
const sources = optionalContribution<{
  KnowledgeSourcePicker: ComponentType<{
    value: string[];
    onChange: (ids: string[]) => void;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    disabled?: boolean;
  }>;
}>(
  'session.sources',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.sources.ts',
    { eager: true, import: 'default' }
  )
);
const modelPolicy = optionalContribution<{
  useAutomaticModelChoice(
    subjectId: string | undefined,
    browsing: boolean
  ): { mode: 'auto' | 'observe' | undefined; pending: boolean };
}>(
  'session.modelPolicy',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.modelPolicy.ts',
    { eager: true, import: 'default' }
  )
);
const skills = optionalContribution<SkillComposer>(
  'session.skills',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.skills.ts',
    { eager: true, import: 'default' }
  )
);
const useSessionAgents = agents?.useSessionAgents ?? (() => undefined);
const useDelegatedAgents = delegation?.useDelegatedAgents ?? (() => undefined);
const useComposerSkills = skills?.useComposerSkills ?? (() => undefined);
const useAutomaticModelChoice = modelPolicy?.useAutomaticModelChoice ?? (() => undefined);

function useDirectory(options: DirectoryOptions) {
  const { signedIn, local, showingCommands, mention, agentId } = options;
  const browsingAgents = signedIn && local && (showingCommands || mention);
  const catalog = useSessionAgents(
    browsingAgents || (signedIn && !!agentId && !delegation?.externalAgentProvider(agentId)),
    local
  );
  const delegated = useDelegatedAgents({
    ...options,
    browsingAgents,
    ...(sessionProjects
      ? { getProject: sessionProjects.getProject, projectMessage: sessionProjects.message }
      : {}),
    settingsHref: (selection) => capabilitySettingsHref('agents', selection)
  });
  const choices = useMemo<AgentInputComposerAgent[]>(
    () => [...(catalog?.choices ?? []), ...(delegated?.choices ?? [])],
    [catalog?.choices, delegated?.choices]
  );
  return {
    ...catalog,
    ...delegated,
    choices,
    loading: !!(catalog?.loading || delegated?.loading),
    unavailable:
      (!delegation && !!(agentId?.startsWith('external:') || options.nativeHistory)) ||
      (!agents && !!agentId && !agentId.startsWith('external:'))
  };
}

function useCapabilities({
  scope,
  userId,
  knowledgeBaseIds,
  setKnowledgeBaseIds,
  ...context
}: Omit<Parameters<SkillComposer['useComposerSkills']>[0], 'storage'> & {
  scope: SessionDraftScope;
  userId?: string;
  knowledgeBaseIds: string[];
  setKnowledgeBaseIds: (ids: string[]) => void;
}) {
  const storage = useMemo(
    () => ({
      read: () => loadSessionSkillSelections(userId, scope),
      write: (skills: SessionSkillSelection[]) => saveSessionSkillSelections(userId, scope, skills)
    }),
    [userId, scope]
  );
  const selection = useComposerSkills({ ...context, storage });
  const selected = selection?.skills ?? [];
  const [open, setOpen] = useState(false);
  return {
    ...selection,
    skills: selected,
    hasSelections: !!(selected.length || knowledgeBaseIds.length),
    request: {
      ...(selected.length ? { skills: selected } : {}),
      ...(knowledgeBaseIds.length ? { knowledgeBaseIds } : {})
    },
    reset: () => {
      setOpen(false);
      setKnowledgeBaseIds([]);
      selection?.reset();
    },
    leadingChrome: (disabled: boolean) =>
      sources && (open || knowledgeBaseIds.length) ? (
        <sources.KnowledgeSourcePicker
          value={knowledgeBaseIds}
          onChange={setKnowledgeBaseIds}
          open={open}
          onOpenChange={setOpen}
          disabled={disabled}
        />
      ) : null
  };
}

function useModelPolicy(subjectId: string | undefined, browsing: boolean) {
  const choice = useAutomaticModelChoice(subjectId, browsing);
  return { ...choice, dynamic: choice?.mode === 'auto' };
}

function launchPrefill(state: unknown, key: string) {
  const selections = readSkillLaunchSelectionsState(state);
  if (!selections) return;
  return {
    text: '',
    key,
    ...(selections.length === 1
      ? { skillReference: selections[0] }
      : { skillReferences: selections }),
    oncePerNavigation: true
  };
}

export const sessionComposer = {
  nativeAgent: delegation?.nativeAgent,
  nativeProfile: delegation?.nativeProfile,
  launchPrefill,
  useDirectory,
  useCapabilities,
  useModelPolicy,
  isDelegated: (agentId?: string) => Boolean(delegation?.externalAgentProvider(agentId)),
  ReviewerPicker: agents?.ReviewAgentPicker,
  LaunchConflict: skills?.SkillLaunchConflict
};

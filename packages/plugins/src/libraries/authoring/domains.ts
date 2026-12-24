import type { CreatorProvider } from '../../composition/slots/authoring.creator.js';
import type { OptimizerProvider } from '../../composition/slots/authoring.optimizer.js';
import type { CreatorContribution, CreatorKind } from '@keeco/creator-runtime';
import type {
  OptimizationActor,
  OptimizationBaseline,
  OptimizationCandidate,
  OptimizationKind,
  OptimizationPorts,
  OptimizationStrategy
} from '@keeco/optimization-runtime';
import type {
  AgentAdmissionService,
  AgentAuthoringService,
  AgentLifecycleService,
  CandidatePluginResolutionService,
  NativeAgentBuildService
} from '@keeco/agent-platform';
import type { AgentCreationJobContext } from '@keeco/agent-platform';
import type { AuthoringExecution } from '@keeco/contracts';
import type { CreatorActor, CreatorDomain, CreatorDraftInput } from '@keeco/creator-runtime';
import type { SkillPublicationService, SkillService } from '@keeco/skills';

export interface CreatorDomainHost {
  agents: AgentAuthoringService;
  lifecycle: AgentLifecycleService;
  build: NativeAgentBuildService;
  admission: AgentAdmissionService;
  plugins: CandidatePluginResolutionService;
  skills: SkillService;
  publications: SkillPublicationService;
  authorize(actor: CreatorActor): Promise<void>;
  test: CreatorDomain['test'];
  creationOrigin(
    input: CreatorDraftInput,
    mode: 'create' | 'recover'
  ): Promise<AgentCreationJobContext>;
  selectedModel(actor: CreatorActor): Promise<{ identifier: string; revisionDigest: string }>;
  agentModel(
    actor: CreatorActor,
    requestedId?: string
  ): Promise<{ id: string; catalogId: string; revisionDigest: string } | undefined>;
  resolveModel(actor: CreatorActor, revisionDigest: string): Promise<unknown>;
  readSkill(actor: CreatorActor, revisionDigest: string): Promise<string>;
  sandbox(requirements: { sandbox: true; networkPolicy?: 'declared' | 'denied' }): void;
  research?: { availability(): { webFetch: boolean; htmlReports: boolean } };
  execution?: {
    validate(actor: CreatorActor, policy: AuthoringExecution): Promise<void>;
    pin?(actor: CreatorActor, policy: AuthoringExecution): Promise<AuthoringExecution>;
  };
  resolvePluginExecution?(
    actor: CreatorActor,
    content: {
      pluginSelections: {
        installationHandle: string;
        componentKey: string;
        operations: string[];
      }[];
      authoringExecution?: AuthoringExecution | undefined;
    }
  ): Promise<AuthoringExecution | undefined>;
}

export interface OptimizationDomainHost extends Pick<
  CreatorDomainHost,
  'agents' | 'skills' | 'lifecycle' | 'publications' | 'build' | 'admission' | 'execution'
> {
  models: Pick<import('@keeco/model-gateway').ModelPublicationRevisionService, 'resolve'>;
  authorize: import('@keeco/optimization-runtime').OptimizationPorts['authorize'];
  validateResources(
    actor: import('@keeco/optimization-runtime').OptimizationActor,
    base: import('@keeco/optimization-runtime').OptimizationBaseline
  ): Promise<void>;
  selectedModel(
    actor: import('@keeco/optimization-runtime').OptimizationActor
  ): Promise<{ identifier: string; revisionDigest: string }>;
  graphDriver?(
    plan: import('@keeco/agent-runtime/graph').GraphPlan,
    signal: AbortSignal
  ): import('@keeco/agent-runtime/graph').GraphDriverPort;
}

export interface OptimizationTarget {
  supportsBenchmark: boolean;
  acceptsSuite(skillId: string, targetId: string): boolean;
  capture(actor: OptimizationActor, id: string): Promise<OptimizationBaseline>;
  validate(actor: OptimizationActor, base: OptimizationBaseline): Promise<void>;
  execute: OptimizationPorts['execute'];
  adopt(
    actor: OptimizationActor,
    base: OptimizationBaseline,
    candidate: OptimizationCandidate,
    operationId: string
  ): ReturnType<OptimizationPorts['adopt']>;
  recover(
    actor: OptimizationActor,
    base: OptimizationBaseline,
    candidate: OptimizationCandidate,
    operationId: string
  ): ReturnType<OptimizationPorts['recover']>;
}

export type CreatorModule = CreatorProvider<
  CreatorDomainHost,
  CreatorKind,
  CreatorContribution,
  CreatorDomain
>;
export type OptimizerModule = OptimizerProvider<
  OptimizationDomainHost,
  OptimizationKind,
  OptimizationStrategy,
  OptimizationTarget
>;

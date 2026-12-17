import type { CreatorRegistry } from '@keeco/creator-runtime';
import type { OptimizationRegistry } from '@keeco/optimization-runtime';
import {
  assembleRunLedger,
  assembleRunRouting
} from '../composition/web/run-orchestration-assembly.js';
import type { RunOrchestration } from '../run-orchestration.js';
import type { ExecutionBindingService } from '../execution-binding.js';
import type { IdentityScope } from './identity.js';

/** Declared by a later part; read only once that part has run. */
type Later = {
  readCordisCatalog: (actor: {
    tenantId: string;
    userId: string;
  }) => Promise<import('../cordis-plugin-catalog.js').CordisPluginDocument[]>;
  targets: import('@keeco/agent-runtime').ExecutionTarget[];
  nativeRunResolver: (input: {
    readonly toolName: string;
    readonly runtimeSessionId: string | null;
    readonly callId: string;
  }) => Promise<import('@keeco/agent-runtime').RunRecord>;
  nativeTextOptions: {
    lifecycle: import('@keeco/execution-plane').InstallationLifecycleSurface;
    bootstrap: import('@keeco/execution-plane').HarnessBootstrap;
    pool: import('pg').Pool;
  } | null;
  creatorRegistry: CreatorRegistry;
  optimizationServices: {
    service: import('@keeco/optimization-runtime').OptimizationService;
    registry: OptimizationRegistry;
    authorize: (actor: import('@keeco/optimization-runtime').OptimizationActor) => Promise<void>;
    authorizeActor: (actor: { tenantId: string; userId: string }) => Promise<void>;
    ports: import('@keeco/optimization-runtime').OptimizationPorts;
    catalog(actor: import('@keeco/optimization-runtime').OptimizationActor): Promise<{
      skills: {
        id: string;
        name: import('@keeco/contracts').AssetText;
      }[];
      agents: {
        id: string;
        name: string;
      }[];
      suites: (
        | {
            id: string;
            name: string;
            benchmark: boolean;
            limitations: string[];
          }
        | {
            id: string;
            name: string;
            skillId: string | undefined;
          }
      )[];
      execution: {
        tools: import('@keeco/agent-protocol').ModelToolSpec[];
        limitations: string[];
        plugins?: import('@keeco/contracts').SessionPluginSelection[];
      };
      supported: {
        objective: string;
        dimension: string;
        inlineSkills: boolean;
        simpleModelSkillGraphs: boolean;
      };
    }>;
    createSuite(
      actor: import('@keeco/optimization-runtime').OptimizationActor,
      input: import('@keeco/plugins/skills').AkoSuiteInput
    ): Promise<{
      id: string;
      name: string;
    }>;
    commands: {
      resolve(
        principal: import('@keeco/agent-protocol').ExecutionPrincipal,
        text: string,
        sessionId?: string
      ): Promise<{
        type: string;
        kind: import('@keeco/optimization-runtime').OptimizationKind;
        pin: import('@keeco/optimization-runtime').OptimizationPin;
        textDigest: string;
        requirement: string;
      } | null>;
      accept(
        principal: import('@keeco/agent-protocol').ExecutionPrincipal,
        sessionId: string,
        source: {
          inputId: string;
          inputSeq: number;
          text: string;
        },
        sealed: unknown
      ): Promise<string>;
    };
    contextNotices(
      principal: import('@keeco/agent-protocol').ExecutionPrincipal,
      sessionId: string
    ): Promise<string[]>;
  } | null;
  executionBinding: ExecutionBindingService | null;
  sessionModelCall: import('@keeco/execution-plane').GovernedAdHocModelCall | null;
};

const assemblyDeps = (d: IdentityScope) => {
  const later = d as unknown as Later;
  return {
    pool: d.pool,
    config: d.config,
    runStore: d.runStore,
    composition: d.composition,
    app: d.app,
    monitor: d.monitor,
    startupCleanup: d.startupCleanup,
    runtime: d.runtime,
    runtimePluginControls: d.runtimePluginControls,
    installationLifecycle: d.installationLifecycle,
    assemblyModelCapacity: d.assemblyModelCapacity,
    sessionModelCall: () => later.sessionModelCall,
    executionBinding: () => later.executionBinding,
    readCordisCatalog: () => later.readCordisCatalog,
    nativeTextOptions: () => later.nativeTextOptions,
    bundleSession: () => d.bundleSession,
    targets: () => later.targets,
    nativeRunResolver: () => later.nativeRunResolver,
    creatorRegistry: () => later.creatorRegistry,
    optimizationServices: () => later.optimizationServices
  };
};

/** @internal */
export async function composeRunLedger(d: IdentityScope) {
  return assembleRunLedger(assemblyDeps(d));
}

/** @internal */
export type RunLedgerPartScope = IdentityScope & Awaited<ReturnType<typeof composeRunLedger>>;

/** @internal */
export async function composeRunRouting(
  d: RunLedgerPartScope & { runOrchestration: RunOrchestration | null }
) {
  if (!d.runOrchestration) throw new Error('run_orchestration_unavailable');
  return assembleRunRouting({
    ...assemblyDeps(d),
    apiRunLedger: d.apiRunLedger,
    orchestration: d.runOrchestration
  });
}

/** @internal */
export type RunLedgerScope = RunLedgerPartScope & Awaited<ReturnType<typeof composeRunRouting>>;

import type { ExecutionBinding, RunRecord } from '@keeco/agent-runtime';
import {
  AgentRunOrchestrator,
  GraphSessionCompositions,
  createRunToolApprovalPolicy,
  createSessionModelReceiptProjector,
  recordSessionDecisions,
  sessionOwnershipPolicy,
  sessionPluginComposition,
  type RunBindingReader,
  type RunOrchestratorOptions
} from '@keeco/execution-plane';
import type { HumanDecisions } from '@keeco/plugin-platform';
import { PluginLifecycleWriter } from '@keeco/session';
import type { FastifyInstance } from 'fastify';
import { readCatalogOnce } from './catalog-read-once.js';
import type { CordisPluginDocument } from './cordis-plugin-catalog.js';
import type { PlatformRuntime } from './runtime.js';
import { pluginLifecycleSource } from './session-plugin-lifecycle.js';

/** What both hosts' run stores answer for one run. */
type Runs = { getRun(id: string): Promise<RunRecord | null> };

/** A run's scope and sealed binding, read from the host's run store. */
export function runBindingReader(runs: Runs): RunBindingReader {
  return {
    loadRunBinding: async (runId) => {
      const run = await runs.getRun(runId);
      return run
        ? { tenantId: run.tenantId, workspaceId: run.workspaceId, binding: run.binding }
        : null;
    }
  };
}

/** Whether a run still exists and has not settled. */
export function runUnfinished(runs: Runs): (runId: string) => Promise<boolean> {
  return async (runId) => {
    const run = await runs.getRun(runId);
    return !!run && !['succeeded', 'failed', 'canceled'].includes(run.status);
  };
}

/** How a bridged run arms human decisions and records them in its session. */
export function humanDecisionHooks(
  decisions: HumanDecisions,
  runs: Runs,
  sessions: Parameters<typeof recordSessionDecisions>[0]
): Required<Pick<RunOrchestratorOptions, 'decisionSetup' | 'decisionIdle'>> {
  return {
    decisionSetup: (agent, runId) => decisions.setup(agent, runId),
    decisionIdle: async (agent, runId) => {
      await decisions.sync(agent);
      const run = await runs.getRun(runId);
      if (run) await recordSessionDecisions(sessions, run, agent);
    }
  };
}

type Composition = Parameters<typeof sessionPluginComposition>;
type Approvals = NonNullable<RunOrchestratorOptions['approvals']>;
type ApprovalInput = Parameters<NonNullable<Approvals['policy']>>[0];
type CatalogActor = { tenantId: string; userId: string };

/**
 * What a host supplies for running agents: its run store, how a sealed session
 * module resolves there, and, where runs are durable, the ledger an
 * orchestrator advances them on.
 */
export interface HostRuns {
  runs: Runs & Parameters<typeof createRunToolApprovalPolicy>[0];
  catalog(actor: CatalogActor): Promise<readonly CordisPluginDocument[]>;
  targets(): Composition[1];
  nativeRun: Composition[2];
  /** Resolves one sealed entry; `catalog` reads the actor's catalog once per composition. */
  module(
    entry: Parameters<Composition[3]>[0],
    binding: ExecutionBinding,
    catalog: (actor: CatalogActor) => Promise<readonly CordisPluginDocument[]>
  ): ReturnType<Composition[3]>;
  guard: NonNullable<Composition[4]>;
  /** Registers what closes the graph compositions when the host stops. */
  release(close: () => Promise<void> | void): void;
  durable: {
    sessions: ConstructorParameters<typeof PluginLifecycleWriter>[0] &
      Parameters<typeof createSessionModelReceiptProjector>[0] &
      Parameters<typeof recordSessionDecisions>[0];
    decisions: HumanDecisions;
    orchestrator: {
      ledger: RunOrchestratorOptions['ledger'] &
        Parameters<typeof createSessionModelReceiptProjector>[2];
      preview?: RunOrchestratorOptions['preview'];
      approvals: {
        port: Approvals['port'];
        runs: Parameters<typeof createRunToolApprovalPolicy>[0];
        officeUse: Parameters<typeof sessionOwnershipPolicy>[0]['officeUse'];
        sessionOwnedTools(): readonly string[];
        permissions(): Parameters<typeof createRunToolApprovalPolicy>[2];
        /** The host's own admission of one approval request before the shared policy judges it. */
        admit?(input: ApprovalInput): Promise<ApprovalInput>;
      } | null;
      own: Omit<
        RunOrchestratorOptions,
        | 'bootstrap'
        | 'ledger'
        | 'committedModel'
        | 'decisionSetup'
        | 'decisionIdle'
        | 'sessionPlugins'
        | 'pluginLifecycle'
        | 'approvals'
        | 'preview'
      >;
    } | null;
  } | null;
}

/**
 * Loads sealed session compositions and, on a durable ledger, the orchestrator
 * that advances bridged runs. Each load reads the actor's catalog once, so
 * every entry of one composition resolves against the same catalog state.
 */
export async function composeRunOrchestration(d: {
  app: FastifyInstance;
  runtime: PlatformRuntime;
  hostRuns: HostRuns | null;
}) {
  const { app, runtime, hostRuns: host } = d;
  if (!host) return { runOrchestration: null };
  const load = (binding: ExecutionBinding, lifecycle?: Composition[5]) => {
    const catalog = readCatalogOnce(host.catalog);
    return sessionPluginComposition(
      binding,
      host.targets(),
      host.nativeRun,
      (entry) => host.module(entry, binding, catalog),
      host.guard,
      lifecycle
    );
  };
  const compositions = new GraphSessionCompositions({
    owner: runtime.context,
    plugins: load,
    active: runUnfinished(host.runs)
  });
  host.release(() => compositions.close());
  const durable = host.durable;
  // Execution and interrupted-run recovery share the writer's per-row queue. A checkpoint
  // that fails to be written is logged and never fails the run.
  const pluginLifecycle = durable ? new PluginLifecycleWriter(durable.sessions) : undefined;
  const bridged = durable?.orchestrator;
  let orchestrator: AgentRunOrchestrator | null = null;
  if (durable && bridged && pluginLifecycle) {
    const approvals = bridged.approvals;
    const waivers = approvals
      ? sessionOwnershipPolicy({
          runs: approvals.runs,
          officeUse: approvals.officeUse,
          sessionOwnedTools: approvals.sessionOwnedTools
        })
      : null;
    orchestrator = new AgentRunOrchestrator({
      ...bridged.own,
      bootstrap: runtime.harness,
      ledger: bridged.ledger,
      committedModel: createSessionModelReceiptProjector(
        durable.sessions,
        host.runs,
        bridged.ledger
      ),
      ...humanDecisionHooks(durable.decisions, host.runs, durable.sessions),
      sessionPlugins: load,
      pluginLifecycle: pluginLifecycleSource(pluginLifecycle, app.log),
      ...(approvals && waivers
        ? {
            approvals: {
              port: approvals.port,
              policy: async (input) =>
                createRunToolApprovalPolicy(
                  approvals.runs,
                  waivers,
                  approvals.permissions(),
                  runtime.context.get('permissionControl')
                )(approvals.admit ? await approvals.admit(input) : input)
            }
          }
        : {}),
      ...(bridged.preview ? { preview: bridged.preview } : {})
    });
  }
  return { runOrchestration: { load, compositions, pluginLifecycle, orchestrator } };
}

/** What the runOrchestration stage declares on a host that runs agents. */
export type RunOrchestration = NonNullable<
  Awaited<ReturnType<typeof composeRunOrchestration>>['runOrchestration']
>;

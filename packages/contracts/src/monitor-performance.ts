import type { HarnessObservation } from './harness-observation.js';
import type {
  goalReviewChoices,
  toolReviewChoices,
  GOAL_COMPLETION_DECISION,
  TOOL_EXECUTION_DECISION
} from './review-protocol.js';
import type { RunStatus } from './index.js';
import type { SessionConversationEvent } from './session-process.js';

export interface MonitorCost {
  currency: string;
  costDecimal: string;
}

export type MonitorAgentProfile =
  | { kind: 'default' }
  | { kind: 'installed' | 'debug'; agentId: string; name?: string; revisionId?: string };

interface MonitorCounters {
  modelCalls: number;
  toolCalls: number;
  failedTools: number;
  readCalls: number;
  repeatedReads: number;
  tokens: number | null;
  costs: MonitorCost[];
  partial: boolean;
}

/** What one task took, its subtasks included. Null means nobody reported it, never zero. */
export interface MonitorEffort {
  /** Sent by the model loop itself. */
  requests: number;
  /** Reviews, compaction and models called by tools. Without usage access, reviews only. */
  assistRequests: number;
  /** Repeated transmissions of a request already counted. */
  resends: number | null;
  /** Requests without a usage report; the token counts leave them out. */
  unmetered: number | null;
  /** Omitted without usage access. Totals exclude requests missing usage or prices. */
  costs?: MonitorCost[];
  unpricedRequests?: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  toolBytes: { first: number; peak: number } | null;
  result: { kind: 'change'; name: string } | { kind: 'reply' } | null;
  requestsToResult: number | null;
  /** Whether every lasting change was read back; null without a change. */
  verified: boolean | null;
  /** Sent after the last working call of a task that changed something and succeeded. */
  closingRequests: number | null;
  confirmations: number;
  answers: number;
  followUps: number;
  redone: boolean;
}

export interface MonitorRunMetrics extends MonitorCounters {
  effort?: MonitorEffort;
  decisions?: MonitorDecisionCount[];
  runId: string;
  sessionId: string;
  result?: SessionConversationEvent;
  title: string;
  agentProfile?: MonitorAgentProfile;
  model?: string;
  strategy?: string;
  version?: string;
  parallelMs?: number;
  otherMs?: number;
  segments?: { phase: 'model' | 'tool' | 'wait'; startMs: number; elapsedMs: number }[];
  diagnostics?: MonitorDiagnostic[];
  status: RunStatus;
  createdAt: string;
  elapsedMs: number;
  modelWallMs: number;
  toolWallMs: number;
  firstReadMs: number | null;
  tools: { name: string; calls: number; failed: number; repeatedReads: number; wallMs: number }[];
}

export interface MonitorPerformanceSummary extends MonitorCounters {
  completed: number;
  succeeded: number;
  running: number;
  p50Ms: number | null;
  p95Ms: number | null;
}

export interface MonitorPerformance {
  usageVisible?: boolean;
  generatedAt: string;
  since: string;
  limit: number;
  truncated: boolean;
  nextCursor?: string;
  runs: MonitorRunMetrics[];
  summary: MonitorPerformanceSummary;
}

export interface MonitorModelRequest {
  requestId: string;
  costs?: MonitorCost[];
  model?: string;
  status: string;
  startedAt: string;
  elapsedMs?: number;
  firstChunkMs?: number;
  firstReasoningMs?: number;
  firstTextMs?: number;
  firstToolMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  errorCode?: string;
  recovery?: boolean;
}

export type MonitorPhase =
  | 'input'
  | 'admission'
  | 'queue'
  | 'planning'
  | 'routing'
  | 'context'
  | 'memory'
  | 'decision'
  | 'model'
  | 'tool'
  | 'approval'
  | 'question'
  | 'retry'
  | 'compaction'
  | 'child'
  | 'run'
  | 'output'
  | 'persist'
  | 'delivery'
  | 'browser'
  | 'session';

export interface MonitorDecision {
  point:
    | 'session.read-sources'
    | 'session.capabilities'
    | 'session.context'
    | 'session.delegation'
    | 'workflow.intent'
    | typeof TOOL_EXECUTION_DECISION
    | typeof GOAL_COMPLETION_DECISION
    | 'other';
  provider: 'jev' | 'llm' | 'specialized' | 'human' | 'rule' | 'learned' | 'other';
  disposition:
    'adopted' | 'unchanged' | 'shadow' | 'unapplied' | 'fallback' | 'cooldown' | 'cancelled';
  status: 'applied' | 'resolved' | 'abstained' | 'failed' | 'expired' | 'cancelled';
  suggested?: number;
  selected?: number;
  reason?: 'timeout' | 'unavailable' | 'invalid' | 'cooldown' | 'uncertain';
  review?: (typeof toolReviewChoices)[number];
  verdict?: (typeof goalReviewChoices)[number];
}

export interface MonitorDecisionCount extends Pick<MonitorDecision, 'point' | 'disposition'> {
  count: number;
}

export interface MonitorStep {
  harness?: HarnessObservation;
  id: string;
  runId: string;
  event?: SessionConversationEvent;
  reply?: boolean;
  evidence?: string[];
  recoveryPoint?: string;
  costs?: MonitorCost[];
  parentRunId?: string;
  agentProfile?: MonitorAgentProfile;
  phase: MonitorPhase;
  decision?: MonitorDecision;
  startedAt: string;
  elapsedMs?: number;
  name?: string;
  status?: string;
  errorCode?: string;
  callId?: string;
  read?: boolean;
  repeatedRead?: boolean;
  tokens?: number;
  inputBytes?: number;
  outputBytes?: number;
  requests?: MonitorModelRequest[];
}

export interface MonitorTiming {
  runId: string;
  phase: MonitorPhase;
  startedAt: number;
  elapsedMs: number;
  errorCode?: string;
  strategyVersion?: string;
}

export type MonitorTimingSink = (timing: MonitorTiming) => void;

export interface MonitorTimeline {
  runId: string;
  run?: MonitorRunMetrics;
  usageVisible?: boolean;
  sessionId: string;
  createdAt: string;
  steps: MonitorStep[];
  nextCursor?: string;
  partial?: boolean;
}

export interface MonitorDiagnostic {
  code:
    | 'repeat'
    | 'failures'
    | 'no-progress'
    | 'slow-read'
    | 'long-wait'
    | 'model-failures'
    | 'parallel';
  value: number;
}

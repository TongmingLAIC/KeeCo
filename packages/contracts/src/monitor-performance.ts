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

export interface MonitorRunMetrics extends MonitorCounters {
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
    | 'tool.execution.admit'
    | 'other';
  provider: 'jev' | 'llm' | 'specialized' | 'human' | 'rule' | 'learned' | 'other';
  disposition:
    'adopted' | 'unchanged' | 'shadow' | 'unapplied' | 'fallback' | 'cooldown' | 'cancelled';
  status: 'applied' | 'resolved' | 'abstained' | 'failed' | 'expired' | 'cancelled';
  suggested?: number;
  selected?: number;
  reason?: 'timeout' | 'unavailable' | 'invalid' | 'cooldown' | 'uncertain';
  review?: 'allow' | 'ask' | 'deny';
}

export interface MonitorDecisionCount extends Pick<MonitorDecision, 'point' | 'disposition'> {
  count: number;
}

export interface MonitorStep {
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

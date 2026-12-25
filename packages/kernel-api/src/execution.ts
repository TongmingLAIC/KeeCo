import type { ModelMessage, ModelResponse } from '@keeco/agent-protocol';
import type { Call, Dispose, Json, Page, PageRequest } from './call.js';
import type { FileRef, ResourceRef } from './data.js';
import type { AccountUse, ConnectionFetch } from './trust.js';

export interface Tools {
  /** The id, schemas, effect and permissions come from the plugin's manifest or its release. */
  bind(id: string, handler: (input: unknown, call: ToolCall) => unknown): Dispose;
}
export interface ToolCall extends Call {
  /** The same for every attempt of one call by the model, so that a write happens once. */
  readonly key: string;
  /** Performs the operation and target approved for this entry of the declared permissions. */
  requestResource(permissionIndex: number): Promise<unknown>;
}

export interface SystemPrompt {
  section(section: {
    readonly name: string;
    readonly order: number;
    readonly text: string;
  }): Dispose;
  /** Evaluated for each model turn. An empty text contributes nothing. */
  context(context: {
    readonly name: string;
    readonly order: number;
    readonly text: (call: Call) => Promise<string>;
  }): Dispose;
}

export interface Sessions {
  start(call: Call, session: NewSession): Promise<SessionRef>;
  send(call: Call, session: SessionRef, input: SessionInput): Promise<RunRef>;
  read(call: Call, session: SessionRef, page?: PageRequest): Promise<Page<SessionMessage>>;
  /** Best effort. Read the session for the durable outcome. */
  onSettled(handler: (event: RunSettled, call: Call) => Promise<void>): Dispose;
  provideAgent(agent: ExternalAgent): Dispose;
}
export interface SessionRef {
  readonly sessionId: string;
}
export interface RunRef extends SessionRef {
  readonly runId: string;
}
export interface NewSession {
  readonly title?: string;
  readonly projectId?: string;
  readonly input: SessionInput;
}
export interface SessionInput {
  /** The same key with the same input returns the first receipt. */
  readonly key: string;
  readonly text: string;
  readonly files?: readonly FileRef[];
  readonly resources?: readonly ResourceRef[];
}
export interface SessionMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly createdAt: string;
}
export interface RunSettled extends RunRef {
  readonly status: 'succeeded' | 'failed' | 'canceled';
}

/** An agent that runs outside KeeCo. The kernel owns the session, the approvals and the ledger. */
export interface ExternalAgent {
  readonly id: string;
  readonly title: string;
  run(call: Call, turn: AgentTurn): AsyncIterable<AgentEvent>;
}
export interface AgentTurn {
  readonly run: RunRef;
  readonly input: SessionInput;
  /** The value the agent returned when its previous turn in this session settled. */
  readonly resume: string | null;
}
export type AgentEvent =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'tool';
      readonly id: string;
      readonly name: string;
      readonly status: 'started' | 'succeeded' | 'failed';
    }
  | {
      readonly type: 'settled';
      readonly status: 'succeeded' | 'failed';
      readonly resume: string | null;
    };

export interface Models {
  /** One generation without tools. Jobs may use it too; the kernel accounts for origin and budget. */
  generate(call: Call, request: ModelRequest): Promise<ModelResult>;
  provide(adapter: ModelAdapter): Dispose;
}
export interface ModelRequest {
  /** Appears in usage reports, for example `todos.suggest-title`. */
  readonly purpose: string;
  readonly instructions?: string;
  readonly messages: readonly ModelMessage[];
  readonly json?: boolean;
  readonly maxOutputTokens?: number;
}
export type ModelResult = Pick<ModelResponse, 'content' | 'termination' | 'usage'>;

/** A provider's wire format. The kernel supplies the endpoint, the credential and the network. */
export type ModelAdapter = { readonly id: string } & (
  | {
      readonly kind: 'chat';
      generate(request: ModelRequest, endpoint: ModelEndpoint): Promise<ModelResult>;
    }
  | {
      readonly kind: 'speech';
      synthesize(
        request: { readonly text: string; readonly voice: string; readonly mediaType: string },
        endpoint: ModelEndpoint
      ): Promise<ReadableStream<Uint8Array>>;
    }
  | {
      readonly kind: 'transcription';
      transcribe(
        request: { readonly audio: ReadableStream<Uint8Array>; readonly mediaType: string },
        endpoint: ModelEndpoint
      ): AsyncIterable<{ readonly text: string; readonly final: boolean }>;
    }
);
export interface ModelEndpoint {
  readonly baseUrl: string;
  readonly model: string;
  readonly fetch: ConnectionFetch;
  readonly signal: AbortSignal;
}

export interface Jobs {
  /** Runs at least once per due time, so the handler must tolerate a repeat. */
  define(id: string, handler: (job: JobCall) => Promise<void>, options?: JobOptions): Dispose;
  /**
   * One plan per key; scheduling the key again replaces it. The job runs as the person who
   * scheduled it and waits while that person has the plugin disabled or lost the authorization.
   * Runs missed while the host was down are made up once. A run that keeps failing is retried
   * with growing pauses and then given up.
   */
  schedule(call: Call, plan: JobPlan): Promise<void>;
  cancel(call: Call, key: string): Promise<void>;
}
export interface JobOptions {
  /** The declared permission the job acts under. */
  readonly permission?: string;
  /** Also plans the job, at this interval, for every person who has the plugin enabled. */
  readonly everyMinutes?: number;
}
export interface JobPlan {
  readonly job: string;
  readonly key: string;
  /** For an account job, the account opened by this user action, or the one being renewed. */
  readonly account?: AccountUse['account'];
  readonly when: { readonly at: string } | { readonly everyMinutes: number };
  readonly payload?: Json;
}
export interface JobCall extends Call {
  readonly key: string;
  readonly payload: Json;
  readonly attempt: number;
}

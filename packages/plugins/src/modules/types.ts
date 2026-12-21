import type { z } from 'zod';
import type { ModelToolSpec, RunRecord } from '@keeco/agent-runtime';

/**
 * The neutral tool-contribution shape a builtin module produces. It is
 * structurally identical to the host's native tool contribution, but is
 * declared here so builtin modules never import the execution plane (the
 * execution plane depends on `@keeco/plugins`, so the reverse import would
 * create a cycle).
 */
export interface BuiltinToolContribution {
  /** Trusted Cordis ownership; never projected into model arguments or schemas. */
  readonly lifecycle?: {
    readonly active: boolean;
    onDispose(dispose: () => void): () => void;
  };
  /** Host-owned service identity for tools published over the in-process MCP transport. */
  readonly mcpServer?: {
    readonly key: string;
    readonly name: string;
    readonly version: string;
    readonly managementPath: string;
    readonly upstream?: string;
    available(): boolean;
  };
  readonly id: string;
  readonly sessionDocumentReferences?: true;
  readonly sessionRole?: import('@keeco/contracts').SessionToolRole;
  readonly description: string;
  readonly schema: z.ZodObject;
  readonly sideEffect?: 'none' | 'idempotent' | 'external-unknown';
  /** What this tool does in a conversation, such as reading a file or running a command.
   * The host records it on each call and groups calls by it; it never infers it from the id. */
  readonly activity?: import('@keeco/contracts').SessionActivity['action'];
  readonly operationActivities?: Readonly<
    Record<string, import('@keeco/contracts').SessionActivityAction>
  >;
  /** Declared effects of a call. `network` names the argument that lists the hosts it asks to reach. */
  readonly effects?: { readonly network?: string };
  readonly taskReadScope?: 'session-folder' | 'pinned-instructions';
  /** Independent reads may overlap only after the model finishes declaring the batch. */
  readonly parallelRead?: true;
  /** Allows this owner’s non-interactive read to overlap the streaming model response. */
  readonly streamingRead?: true;
  readonly executionTimeoutMs?: number;
  readonly presentationMeta?: NonNullable<
    import('@keeco/harness/runtime/tools').ToolOutputDefinition['presentationMeta']
  >;
  readonly display?: {
    readonly provider: import('@keeco/contracts').AssetText;
    readonly operation: import('@keeco/contracts').AssetText;
    readonly summary?: import('@keeco/contracts').AssetText | undefined;
  };
  run(
    input: Record<string, unknown>,
    run: RunRecord,
    signal?: AbortSignal,
    dispatch?: {
      readonly callId: string;
      readonly attemptId?: string;
      /** Host-captured arguments sealed in the native dispatch, before schema defaults. */
      readonly declaredArguments?: Record<string, unknown>;
      readonly native?: import('@keeco/contracts').NativeToolDispatchReference;
      readonly waitForChild?: <T>(work: () => Promise<T>, signal: AbortSignal) => Promise<T>;
      readonly toolCatalog?: readonly ModelToolSpec[];
    }
  ): Promise<Record<string, unknown>>;
}

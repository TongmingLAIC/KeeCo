import type { z } from 'zod';
import type { ModelToolSpec, RunRecord } from '@keeco/agent-runtime';

/**
 * The neutral tool-contribution shape a builtin module produces. It is
 * structurally identical to the host's native tool contribution, but is
 * declared here so builtin modules never import the execution plane (the
 * execution plane depends on `@keeco/plugins`, so the reverse import would
 * create a cycle).
 */
export type BuiltinToolContribution = BuiltinToolBase &
  (
    | { readonly sideEffect: 'none'; readonly parallelRead: boolean }
    | {
        readonly sideEffect?: 'idempotent' | 'external-unknown';
        readonly parallelRead?: boolean;
      }
  );

interface BuiltinToolBase {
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
  readonly availableForRun?: (run: RunRecord) => boolean | Promise<boolean>;
  readonly sessionDocumentReferences?: true;
  readonly sessionRole?: import('@keeco/contracts').SessionToolRole;
  readonly description: string;
  readonly schema: z.ZodObject;
  /** Structure every result must have. A shortened view keeps only the fields it names. */
  readonly outputSchema?: z.ZodObject | z.ZodDiscriminatedUnion;
  readonly readResult?: import('@keeco/contracts').ReadResultPolicy;
  /** Prepared argument path to result path. Protected values can come from `prepare` alone. */
  readonly verify?: Readonly<Record<string, string>>;
  /** Whether that comparison proves all of this exact call, so that it may end the turn unseen by the model. */
  readonly settles?: (args: unknown, value: unknown) => boolean;
  /**
   * Turns a request into the exact call to authorize, confirm and run. It only
   * reads, and throws to stop the call. `schema` describes what it returns and
   * is never shown to the model, so its extra fields can only come from here.
   */
  readonly prepare?: {
    readonly schema: z.ZodObject;
    run(
      input: Record<string, unknown>,
      run: RunRecord,
      callId: string,
      signal: AbortSignal
    ): Promise<Record<string, unknown>>;
  };
  /** What this tool does in a conversation, such as reading a file or running a command.
   * The host records it on each call and groups calls by it; it never infers it from the id. */
  readonly activity?: import('@keeco/contracts').SessionActivity['action'];
  readonly operationActivities?: Readonly<
    Record<string, import('@keeco/contracts').SessionActivityAction>
  >;
  /** Every effect a call can have outside the session workspace. `network` names the argument
   * that lists the hosts it asks to reach; the host blocks any other connection. */
  readonly effects?: { readonly network?: string };
  readonly taskReadScope?: 'session-folder' | 'pinned-instructions';
  /** Independent reads may overlap only after the model finishes declaring the batch.
   * A declared read has to say whether it may, or it would silently run one at a time. */
  /** A trusted owner may overlap a read in a disposable resource without relaxing effect checks. */
  readonly isIsolatedRead?: (args: unknown) => boolean;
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
      readonly ownerSnapshot?: unknown;
      /** Set in place of `native` for a read of a session plan. */
      readonly planRead?: import('@keeco/contracts').PlanReadDispatchReference;
      readonly waitForChild?: <T>(work: () => Promise<T>, signal: AbortSignal) => Promise<T>;
      /** Calls another tool of this Run under this call, with that tool's own authorization and receipt. */
      readonly nested?: (
        name: string,
        args: Record<string, unknown>,
        signal: AbortSignal
      ) => Promise<unknown>;
      readonly toolCatalog?: readonly ModelToolSpec[];
    }
  ): Promise<Record<string, unknown>>;
}

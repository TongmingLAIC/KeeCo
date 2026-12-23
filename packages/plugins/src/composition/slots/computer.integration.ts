import type { PluginRegistration } from '../mount.js';
import type { WebNativeToolSpec } from './web.native.js';
import type {
  InteractionScope,
  InteractionStore,
  OwnedAttachmentPort,
  InteractionAuthority
} from '@keeco/interaction-runtime';
import type { RunContext, ComputerUseService, ProviderRegistry } from '@keeco/computer-use';
/** Side-effect classification the tool bridge consumes. */
export type ToolSideEffect = 'read' | 'write';

export interface ComputerToolSpec {
  readonly id: string;
  readonly description: string;
  readonly sideEffect: ToolSideEffect;
  readonly schema: Record<string, unknown>;
}

/** The per-call execution context every tool handler receives. */
export interface ComputerToolContext {
  readonly scope: InteractionScope;
  readonly run: RunContext;
  readonly resourceId?: string;
}

export type ToolInvoke = (
  id: string,
  args: Record<string, unknown>,
  context: ComputerToolContext
) => Promise<Record<string, unknown>>;

export interface ComputerUsePluginDeps {
  readonly store: InteractionStore;
  readonly authoritySource: ConstructorParameters<typeof InteractionAuthority>[0]['source'];
  readonly attachments: OwnedAttachmentPort;
  readonly node: { nodeId: string; authorityDomain: string };
  readonly driver: {
    readonly binaryPath: string;
    readonly socketPath?: string;
    readonly version: string;
    readonly timeoutMs?: number;
  };
  readonly leaseTtlMs?: number;
  readonly capacity?: { maxLive: number };
}

import type { BuiltinToolContribution } from '../../modules/types.js';
import type { Provider, TrustedExecutionEnvelope } from '@keeco/interaction-runtime';
import type {
  ResourceBinding,
  SemanticAction,
  ObservationPart,
  ProviderCapabilities
} from '@keeco/interaction-contracts';
export interface ComputerDriver extends Provider {
  get providerId(): string;
  get windows(): boolean;
  prepareRealtime(
    resourceId: string,
    fence: number
  ): ((next: number, runId?: string) => Promise<void>) | null;
  clearDesktopControl(resourceId: string, fence: number): Promise<void>;
  realtimeRun(resourceId: string): {
    runId: string;
    fence: number;
  } | null;
  desktopMode(
    resourceId: string,
    fence: number,
    runId?: string
  ): Promise<'blocked' | 'interrupted' | 'ready' | 'realtime' | 'background' | undefined>;
  agentDesktopMode(
    resourceId: string,
    runId: string
  ): 'blocked' | 'interrupted' | 'ready' | 'realtime' | 'background' | undefined;

  describeSnapshot(): Promise<{
    at: number;
    value: ProviderCapabilities;
  }>;

  get nativePreview(): boolean;
  activeResourceIds(): string[];
  surfaceRevision(resourceId: string): number | null;
  observationRevision(resourceId: string): number | null;

  captureLive(
    binding: ResourceBinding,
    envelope: TrustedExecutionEnvelope
  ): Promise<(Extract<ObservationPart, { mode: 'image' }> & { pixels?: Uint8Array }) | null>;

  prepareHumanAction(
    action: SemanticAction,
    envelope: TrustedExecutionEnvelope
  ): Promise<SemanticAction>;

  applications(): Promise<
    Array<{
      appRef: string;
      name: string;
    }>
  >;

  dispose(): Promise<{
    disposed: number;
    leftovers: number;
  }>;
}
export interface NativeComputerClient {
  stageDir(): Promise<string>;
  readStaged(path: string): Promise<Uint8Array>;
  dropStaged(dir: string): Promise<void>;
  call(
    tool: string,
    args: Record<string, unknown>
  ): Promise<
    | { ok: true; json: unknown }
    | { ok: false; kind: 'permission_pending' | 'tool_error' | 'transport'; message: string }
  >;
}
export interface ComputerDriverOptions {
  client: NativeComputerClient;
  version: string;
  attachments: OwnedAttachmentPort;
  launchOwnedApplication?: (
    appRef: string,
    signal: AbortSignal
  ) => Promise<{ pid: number; close(): Promise<void> }>;
  native?: {
    os: 'macos' | 'windows';
    runAction<T>(
      envelope: TrustedExecutionEnvelope,
      signal: AbortSignal,
      dispatch: () => Promise<T>
    ): Promise<T>;
  };
}

export interface ComputerMount {
  readonly providerId: string;
  readonly service: ComputerUseService;
  readonly provider: ComputerDriver;
  readonly invoke: ToolInvoke;

  registerTools(
    register: (
      definitions: ReadonlyArray<{
        id: string;
        description: string;
        sideEffect: string;
        schema: Record<string, unknown>;
      }>
    ) => () => void
  ): () => void;
  readonly closed: boolean;
  close(): Promise<{ disposed: number; leftovers: number }>;
  contributions(fiber: import('@keeco/cordis').Fiber): readonly BuiltinToolContribution[];
  registration(tools?: readonly BuiltinToolContribution[]): PluginRegistration;
}
export interface ComputerIntegration {
  tools: readonly ComputerToolSpec[];
  nativeTools(): readonly WebNativeToolSpec[];
  bind(service: ComputerUseService): ToolInvoke;
  create(options: ComputerUsePluginDeps, registry: ProviderRegistry): Promise<ComputerMount>;

  installedDriver(): {
    driverBinary: string;
    driverSocket: string;
    driverSha256: string;
    driverVersion: string;
  };
  verify(input: {
    binaryPath: string;
    expectedSha256: string;
  }): Promise<{ ok: boolean; reason?: string; detail?: string }>;
  nativeClient(
    binary: { binaryPath: string; sha256: string; controllerPid: number },
    os: 'macos' | 'windows',
    authorize: (tool: string) => Promise<boolean>
  ): NativeComputerClient;
  fixtureClient(input: {
    binaryPath: string;
    socketPath: string;
    timeoutMs: number;
  }): NativeComputerClient;
  driver(input: ComputerDriverOptions): ComputerDriver;
  createProvider(
    options: Omit<ComputerUsePluginDeps, 'driver' | 'attachments'> & {
      provider: ComputerDriver;
      providerId: string;
    },
    registry: ProviderRegistry
  ): ComputerMount;
}

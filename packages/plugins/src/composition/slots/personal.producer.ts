import type { SessionPluginSelection } from '@keeco/contracts';
import type { Plugin } from '@keeco/cordis';
import type { AppConfig } from '@keeco/config';
import type { AppendEventInput, SessionStore } from '@keeco/session';
import type { StandardResourceContext } from '@keeco/plugin-platform';
import type { SqliteDatabase, StorageEngine } from '@keeco/storage';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { NetworkReaderTransport } from '@keeco/plugin-platform/composition/portable';
import type { BoundSessionPlugin } from '@keeco/agent-runtime';
import type { BuiltinToolContribution } from '../../modules/types.js';
import type { HostBundle, readHostBundle } from '../host-bundle.js';
import type { PluginRegistration } from '../mount.js';
import type { ProducerToolContext } from '../producer-contracts.js';
import type { GeneratedPluginBrowser } from '@keeco/plugin-platform/composition/portable';
import type { GeneratedBundleInstaller } from '@keeco/plugin-platform/composition/portable';
import type { LocalPluginAdmission, LocalActor } from '@keeco/plugin-platform/composition/portable';
import type { PluginEngineCall } from '@keeco/plugin-platform/composition/portable';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Producers declare their own trusted startup options.
export interface PersonalProducerOptions {}
export interface PersonalProducerRoutes {
  app: FastifyInstance;
  actor(request: FastifyRequest): LocalActor | null;
}
export interface PersonalProducerSessionRoutes extends PersonalProducerRoutes {
  storage: StorageEngine;
  store: Pick<
    SessionStore,
    | 'getSession'
    | 'listMemberships'
    | 'createSession'
    | 'appendEvents'
    | 'listSessions'
    | 'listEvents'
  >;
  workspaceId: string;
  resolveActor(): Promise<LocalActor | null | undefined>;
  application: {
    withPermissions<T>(
      actor: LocalActor,
      permissions: readonly ('sessions.read' | 'sessions.create' | 'sessions.send')[],
      action: () => Promise<T>
    ): Promise<T>;
  };
  failureOf(error: unknown): { status: 403 | 503; code: string; message: string } | null;
}
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Producer modules augment this map with the Cordis keys they own.
export interface ProducerActivations {}
export interface ProducerActivation {
  readonly available: true;
  readonly signal: AbortSignal;
}
export type ProducerId = keyof ProducerActivations & Parameters<typeof readHostBundle>[0];

export interface ProducerEnvironment {
  readonly directory: string;
  readonly evidenceDirectory: string;
  readonly vendorRoot: string;
  readonly database: SqliteDatabase;
  readonly admission: LocalPluginAdmission;
  readonly network: NetworkReaderTransport;
  readonly browser: GeneratedPluginBrowser;
  option<K extends keyof PersonalProducerOptions>(key: K): PersonalProducerOptions[K];
  configuration<K extends keyof AppConfig>(key: K): AppConfig[K];
  installGenerated: GeneratedBundleInstaller;
  speechModels?: (
    actor: LocalActor
  ) => Promise<{ modelId: string; name: string; source: string; upstreamModelId: string }[]>;
  verifyNarration?: (
    actor: LocalActor,
    modelId: string,
    voice: string,
    signal: AbortSignal
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
}

export interface GeneratedInstall {
  readonly input: PluginEngineCall;
  readonly owner: LocalActor;
  source?(value: unknown): Promise<{ projectId: string; root: string }>;
  withOrigin<T>(work: (origin: string, check: () => Promise<void>) => Promise<T>): Promise<T>;
}

export interface ProducerArtifactPorts {
  events(): Promise<AppendEventInput[]>;
  installationId: string;
  verifyLegacyDelivery(runId: string, callId: string): Promise<boolean>;
  read(id: string): Promise<{ mediaType: string; content: Buffer }>;
}

export interface PersonalProducerHost {
  artifactContext?(ports: ProducerArtifactPorts): {
    context(): Promise<unknown>;
    read(id: string): Promise<unknown>;
  };
  host: {
    initialize(
      bundle: HostBundle
    ): Promise<{ directory: string; configuration: Record<string, string> }>;
    validateProgram(id: string): Promise<void>;
  };
  tools(
    context: ProducerToolContext & { readonly directory: string }
  ): BuiltinToolContribution[] | Promise<BuiltinToolContribution[]>;
  start?(): Promise<void>;
  registerRoutes?(routes: PersonalProducerRoutes): void;
  registerSessionRoutes?(routes: PersonalProducerSessionRoutes): void;
  sessionConfig?(actor: LocalActor | null, requested: unknown): Promise<unknown>;
  sessionTitle?(
    selections: readonly SessionPluginSelection[],
    owner: () => Promise<LocalActor | null>
  ): Promise<string | null>;
  automationResources?(owner: () => Promise<LocalActor | null>): Plugin.Object;
  onSpeechModelRemoved?(owner: LocalActor, modelId: string): Promise<void>;
  initiallyEnabled?: boolean;
  projectSource?: true;
  validate?(value: unknown): unknown;
  install?(value: unknown, context: GeneratedInstall): Promise<unknown>;
  services?(
    context: StandardResourceContext,
    publicationId: string,
    files: readonly { path: string; bytes: Uint8Array }[]
  ): Promise<Plugin[]>;
  videoPaths?(): Promise<{ ffmpeg: string; ffprobe: string } | undefined>;
  narration?(
    owner: LocalActor,
    configuration: Record<string, string>
  ): Promise<
    | { provider: string | undefined; voice: string; modelId: string | undefined }
    | { code: string; message: string }
  >;
  speechGuidance?: { routeChanged: string; modelRequired: string };
  settingsOperations?: readonly string[];
  settings?(owner: LocalActor, input: PluginEngineCall, operation: string): Promise<unknown>;
  deliveryPlan?(operation: string, composition?: readonly BoundSessionPlugin[]): string | undefined;
  legacyDelivery?: { operation: string; applicationKey: string };
}

export interface PersonalProducer {
  name: ProducerId;
  requiresProjectDirectory?: boolean;
  guides: readonly [string, ...string[]];
  projection?: PluginRegistration['projection'];
  createPlugin(
    capabilities: readonly string[],
    instructions: string,
    activate: (signal: AbortSignal) => () => Promise<void>
  ): PluginRegistration['plugin'];
  create(environment: ProducerEnvironment): PersonalProducerHost;
}

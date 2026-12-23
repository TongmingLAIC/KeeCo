import type { Context } from '@keeco/cordis';
import type {
  AttachmentUnderstanding,
  DocumentActor,
  DocumentAttachmentsPort,
  DocumentObjectStore,
  SqliteDocumentStore
} from '@keeco/document/portable';
import type {
  SessionAdmissionStore,
  SessionService,
  SessionStore,
  SqlProjects
} from '@keeco/session/portable';
import type { RunRecord, RunStore, ToolCapability } from '@keeco/agent-runtime/portable';
import type { RunLedgerPort } from '@keeco/harness/portable';
import type { CapabilityPermissionPort, permissionSource } from '@keeco/plugin-permissions';
import type { PersonalDataOwner } from '@keeco/identity/portable';
import type { Composition } from '../mount.js';
import type { CredentialSecretsSource } from '@keeco/credentials';
import type { BuiltinToolContribution } from '../../modules/types.js';
import type { StorageEngine, SqliteDriverPort } from '@keeco/storage/driver';
import type { AccountConnections, OutboundCredentialPort } from '@keeco/identity/portable';
import type { CreateNotification } from '@keeco/notification-service/portable';

export interface MobileHost {
  documentReader?: {
    destination: string;
    accepts(name: string): boolean;
    open(input: MobileDocumentContext): Promise<MobileDocumentReader>;
  };
  deviceExecution?: {
    owner: string;
    destination: string;
    view: { key: string; version: string };
    query: string;
    provider: string;
  };
  decisionSupport?: { destination: string };
  accountDirectory?: {
    destination: string;
    view: { key: string; version: string; uiService?: string };
    entries(
      driver: SqliteDriverPort,
      resolve: () => Promise<MobileOwner | null>,
      agent: { id: string; name: string }
    ): Promise<MobileEntries>;
  };
  local?: MobileApplication;
  accountEntries?(accounts: MobileAccounts | null): MobileEntries;
  notify?: MobileNotifier;
  domain: string;
  application?: boolean;
  sessionStorage?: {
    discovery(
      catalog: MobileDiscoveryCatalog,
      previous?: (runId: string) => Promise<string[]> | undefined
    ): BuiltinToolContribution;
    tools(context: MobileSessionTools): {
      tools: BuiltinToolContribution[];
      readTools: ReadonlySet<string>;
    };
  };
  projectStorage?: true;
  sessionExtension?(): MobileSessionExtension;
  entry?(name: string): boolean;
  transfer?(name: string): boolean;
  fileReads?: readonly string[];
  requiresArtifacts?: boolean;
  connection?: {
    destination: string;
    instructions?: string;
    open(
      run: MobileConnectionRunner,
      now: () => number
    ): {
      tools: BuiltinToolContribution[];
      entries: MobileEntries;
      connection(): Promise<{ id: string; capabilities: readonly string[] } | null>;
    };
    discover?(
      request: string,
      localSchedule: boolean,
      previous: () => string | undefined
    ): {
      preferred: ReadonlySet<string>;
      accepts(name: string): boolean;
      initial(name: string): boolean;
    };
    capabilities: readonly string[];
    summary: { 'zh-CN': string; en: string };
  };
}

export type MobileEntry = (payload: unknown) => Promise<unknown>;
export type MobileEntries = ReadonlyMap<string, MobileEntry>;
export interface MobileOwner {
  ownerId: string;
  deviceId: string;
  scope: { userId: string; tenantId: string };
}
export interface MobileAccounts {
  links: Pick<AccountConnections, 'list'>;
  credentials: Pick<OutboundCredentialPort, 'outboundCredentialOf'>;
  owner(): Promise<string | null>;
}
export type MobileNotifier = (
  driver: SqliteDriverPort,
  message: CreateNotification
) => Promise<void>;
export interface MobileBackground {
  start(): Promise<void>;
  suspend(): void;
  close(): Promise<void>;
}
export interface MobileApplicationContext {
  admit(capability: string): Promise<{ owner: MobileOwner; driver: SqliteDriverPort }>;
  notify?: MobileNotifier;
  reminders?: {
    call(
      operation: 'status' | 'request' | 'replace' | 'pending' | 'poll' | 'take',
      payload: string
    ): string;
  };
}
export interface MobileApplication {
  destination: string;
  prepare(driver: SqliteDriverPort): Promise<void>;
  probe(driver: SqliteDriverPort): Promise<void>;
  open(context: MobileApplicationContext): {
    entries: MobileEntries;
    background?: MobileBackground;
  };
}

export interface MobileConnectionContext {
  engine: StorageEngine;
  box: CredentialSecretsSource;
  tenantId: string;
  ownerId: string;
  deviceId: string;
  installationId: string;
  now(): number;
  check(): Promise<void>;
  fetch: typeof fetch;
}

export type MobileConnectionRunner = <T>(
  task: (host: MobileConnectionContext) => Promise<T>
) => Promise<T>;

export interface MobileSessionAuthority extends Pick<CapabilityPermissionPort, 'assertCall'> {
  identity(source: ReturnType<typeof permissionSource>): Promise<PersonalDataOwner>;
}

export interface MobileSessionContext {
  composition: Pick<Composition, 'mount'>;
  driver: SqliteDriverPort;
  sessions: SessionStore;
  projects: Pick<SqlProjects, 'sessionProjects'>;
  admission: SessionAdmissionStore;
  runs: RunStore;
  service: SessionService;
  ledger(): Pick<RunLedgerPort, 'loadRunInputs' | 'loadCorrelations'>;
  resolve(): Promise<MobileOwner | null>;
  metadata?(actor: { tenantId: string; userId: string }, id: string): Promise<unknown>;
}

export interface MobileSessionExtension {
  tools(permissions: MobileSessionAuthority): readonly BuiltinToolContribution[];
  open(context: MobileSessionContext): Promise<{
    entries: MobileEntries;
    destination: string;
    capabilities: readonly string[];
    probe(): Promise<void>;
  }>;
}

export interface MobileDocumentContext {
  context: Context;
  composition: Composition;
  driver: SqliteDriverPort;
  attachments: {
    attachments: DocumentAttachmentsPort;
    documentObjects: DocumentObjectStore;
  };
  documents?: SqliteDocumentStore;
  resolve(): Promise<(MobileOwner & { scope: { status: 'active' } }) | null>;
  inspectImage?(json: string): string;
  invalidPayload(detail: string): Error;
}

export interface MobileDocumentReader {
  tools: readonly BuiltinToolContribution[];
  entries: MobileEntries;
  probe(): Promise<void>;
  understandAttachment(actor: DocumentActor, id: string): Promise<AttachmentUnderstanding>;
  authorizeResultTransfer(entry: string, payload: unknown): Promise<null | (() => Promise<void>)>;
  suspend(): void;
  resume(): void;
  close(): Promise<void>;
}

export interface MobileDiscoveryCatalog {
  maxSearchTools?: number;
  describeCapability(id: string): ToolCapability | null;
  filterDiscoverable(run: RunRecord, ids: readonly string[]): Promise<ReadonlySet<string>>;
}

export interface MobileSessionTools {
  runs: RunStore & Required<Pick<RunStore, 'readToolEvidence'>>;
  permissions: Pick<CapabilityPermissionPort, 'assertCall'>;
  available: readonly BuiltinToolContribution[];
  internal: ReadonlySet<string>;
  goalCompletionPreflight(
    run: RunRecord,
    report: import('@keeco/contracts').SessionGoalCompletionReport,
    signal?: AbortSignal
  ): Promise<import('@keeco/contracts').SessionGoalAcceptance | undefined>;
  readAttachment?(
    run: RunRecord,
    input: {
      attachmentId: string;
      digest: string;
      mode: 'structure' | 'pages';
      target?: Record<string, unknown>;
    },
    signal?: AbortSignal
  ): Promise<Record<string, unknown>>;
  assertDeviceReadback?(
    run: RunRecord,
    tool: string,
    originalScope: () => Promise<unknown>
  ): Promise<void>;
}

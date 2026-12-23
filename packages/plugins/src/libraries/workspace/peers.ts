import type { ProjectActor, SqlProjects } from '@keeco/session';
import type { PeerTransferView } from '@keeco/contracts';
import type {
  PeerConnectionsService,
  PeerFilePort,
  PeerSyncPort,
  PeerHandoffPort
} from '@keeco/connections';
import type { ResumableMaterialTransfer, MaterialPolicyPort } from '@keeco/artifacts';
import type { RunRecord } from '@keeco/agent-runtime';
import type { BuiltinToolContribution } from '../../modules/types.js';
import type { LocalCodeFiles } from './local-files.js';
export type PeerActor = ProjectActor & { ownerId: string };
export interface PeerFileExecution {
  readonly actor: PeerActor;
  readonly sessionId: string;
  readonly requestKey: string;
  readonly signal: AbortSignal;
  assert(): Promise<void>;
}
export interface PeerFilesOptions {
  peer: PeerConnectionsService;
  transfers: ResumableMaterialTransfer;
  policy: MaterialPolicyPort;
  actor(): Promise<PeerActor | null>;
  files(): LocalCodeFiles | undefined;
  projects: Pick<SqlProjects, 'get' | 'list'>;
}

/** Resolves the existing run/capability/account authorities; never a browser session. */
export type PeerFileAuthority = (
  run: RunRecord,
  capability: string,
  args: Record<string, unknown>,
  callId: string
) => Promise<PeerFileExecution['actor']>;

export interface PeerSyncCommands extends PeerSyncPort {
  continuation?(
    ownerId: string,
    pairingId: string,
    reference: import('@keeco/agent-runtime').RemoteRunContinuationRef,
    assert: () => Promise<void>
  ): Promise<{
    snapshot: import('@keeco/agent-runtime').RemoteRunContinuation;
    materials: { sourceResourceId: string; attachmentId: string; digest: string }[];
  }>;
  execute(
    ownerId: string,
    action: 'grants' | 'pull' | 'read' | 'content' | 'import',
    input: unknown,
    assert: () => Promise<void>
  ): Promise<unknown>;
}
export interface PeerHandoffCommands extends PeerHandoffPort {
  execute(
    ownerId: string,
    action: 'grants' | 'receive' | 'status' | 'abort',
    input: unknown,
    assert: () => Promise<void>
  ): Promise<unknown>;
}

export interface PeerFiles extends PeerFilePort {
  execute(execution: PeerFileExecution, action: string, input: unknown): Promise<unknown>;
  prepareDelegation(
    execution: PeerFileExecution,
    pairingId: string,
    grantId: string,
    path: string
  ): Promise<{
    grantId: string;
    transferId: string;
    digest: string;
    version: number;
  }>;
  receiveDelegation(
    execution: PeerFileExecution,
    pairingId: string,
    ref: {
      grantId: string;
      transferId: string;
      digest: string;
      version: number;
    },
    resourceId: string
  ): Promise<PeerTransferView>;
}
type PeerService<T> = { service: T; tools: readonly BuiltinToolContribution[] };
declare module '@keeco/cordis' {
  interface Context {
    peerFiles: PeerService<PeerFiles>;
    peerSync: PeerService<PeerSyncCommands>;
    peerHandoff: PeerService<PeerHandoffCommands>;
  }
}

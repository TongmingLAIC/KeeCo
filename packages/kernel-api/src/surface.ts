import type { HostRoute } from '@keeco/contracts/host-route';
import type { ActionRequest, Observation } from '@keeco/contracts/interaction';
import type {
  SystemRecordAccess,
  SystemRecordAction,
  SystemRecordDomain,
  SystemRecordInput,
  SystemRecordResult
} from '@keeco/contracts/system-records';
import type { Call, Dispose } from './call.js';

export interface Routes {
  /** One definition for HTTP and for the mobile bridge. */
  mount(routes: readonly HostRoute<Call>[]): Dispose;
}

export interface Notifications {
  send(call: Call, notification: OutgoingNotification): Promise<void>;
}
export interface OutgoingNotification {
  /** One notification per key: sending a key again changes nothing. */
  readonly key: string;
  readonly title: string;
  readonly body: string;
  readonly level?: 'info' | 'success' | 'warning' | 'error';
  readonly open?: { readonly label: string; readonly route: string };
}

/**
 * The calendar, reminders and contacts that the operating system keeps for the person. The system
 * decides what an application may do there, so a device offers some of the actions or none.
 */
export interface SystemRecords {
  /** What the person allows. Only `ask` lets the system prompt them, and then waits for them. */
  access(
    call: Call,
    domain: SystemRecordDomain,
    options?: { readonly ask?: boolean }
  ): Promise<SystemRecordAccess>;
  /** Refuses with `unavailable` for an action this device does not offer. */
  run<Action extends SystemRecordAction>(
    call: Call,
    action: Action,
    input: SystemRecordInput<Action>
  ): Promise<SystemRecordResult<Action>>;
}

/** Absent on a host without the hardware or the native bridge. */
export interface Device {
  run(call: Call, command: DeviceCommand): Promise<CommandResult>;
  /** Lets the person choose a folder, or reopens one chosen earlier. */
  folder(call: Call, request: FolderRequest): Promise<Folder>;
  audio(call: Call, source: 'microphone' | 'system'): Promise<AudioCapture>;
  computer(call: Call): Promise<ComputerControl>;
}
export interface DeviceCommand {
  readonly program: string;
  readonly args: readonly string[];
  readonly folderId?: string;
  readonly input?: string;
}
export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}
export interface FolderRequest {
  readonly access: 'read' | 'write';
  readonly folderId?: string;
}
/** Paths are relative to the chosen folder and cannot leave it. */
export interface Folder {
  readonly id: string;
  readonly name: string;
  list(path: string): Promise<readonly { readonly name: string; readonly directory: boolean }[]>;
  read(path: string): Promise<ReadableStream<Uint8Array>>;
  write(path: string, body: Uint8Array | ReadableStream<Uint8Array>): Promise<void>;
}
export interface AudioCapture {
  readonly mediaType: string;
  readonly stream: ReadableStream<Uint8Array>;
  stop(): Promise<void>;
}
/** One exclusive lease. A person taking over ends it. */
export interface ComputerControl {
  observe(): Promise<Observation>;
  act(action: ActionRequest): Promise<Observation>;
  release(): Promise<void>;
}

import {
  desktopOriginalFileSchema,
  desktopWorkspaceFileSchema,
  nativeBrowserRequestSchema,
  meetingJoinUrl,
  parseSystemRecordsRequest,
  systemNotification,
  hostNetworkTarget,
  hostNetworkRoute,
  type DesktopFileDelivery,
  type DesktopFileReceipt,
  type DesktopOriginalFile,
  type HostNetworkResolver,
  type MeetingLaunchReceipt,
  type SystemNotification,
  type SystemRecordAction,
  type SystemRecordsPort
} from '@keeco/contracts/desktop-host';
/**
 * Protocol core for the private host-control channel.
 *
 * The channel exposes explicitly allowlisted OS capabilities to the managed
 * backend, including keychain access, native selections and system proxy
 * resolution. Proxy resolution returns a route only; it cannot fetch content
 * or execute commands. Other operations are refused by the op allowlist.
 *
 * This module is Electron-free on purpose so it can be exercised under plain
 * Node 24 with a fake vault.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  CONTROL_KEY_ID_PATTERN,
  CONTROL_MAX_LINE_BYTES,
  CONTROL_OPS,
  type ControlHostInfo,
  type ControlOp
} from './protocol.js';

export interface ControlVaultStatus {
  state: 'available' | 'unavailable';
  backend: string;
  keyCount: number;
  reason: string | null;
}

export interface ControlVaultPort {
  status(): Promise<ControlVaultStatus>;
  list(): Promise<string[]>;
  get(keyId: string, createIfMissing?: boolean): Promise<string>;
  put(keyId: string, masterKey: string): Promise<void>;
  remove(keyId: string): Promise<void>;
}

export interface ControlFileSelectionPort {
  /** Resolve consumes the selection. Only its pending native confirmation can remain. */
  resolve(token: string):
    | (Omit<DesktopOriginalFile, 'original'> & {
        original?: DesktopOriginalFile['original'];
      })
    | null;
  confirmOriginalFile?(token: string, active: () => boolean): Promise<DesktopOriginalFile | null>;
  refreshOriginalFile?(file: DesktopOriginalFile): Promise<DesktopOriginalFile>;
  readOriginalChunk?(file: DesktopOriginalFile, offset: number): Promise<Buffer>;
}

type CommitManagedFile = () => Promise<DesktopFileReceipt>;

export interface ManagedFilePort {
  actions(): readonly DesktopFileDelivery['action'][];
  prepare(input: DesktopFileDelivery, active: () => boolean): Promise<CommitManagedFile | null>;
}

export interface SystemRecordsHost {
  readonly actions: readonly SystemRecordAction[];
  readonly run: SystemRecordsPort;
}

export interface HostControlSessionOptions {
  /** Hex nonce written to the 0600 handshake file at startup. */
  nonce: string;
  vault: ControlVaultPort;
  files: ControlFileSelectionPort;
  openManagedDocument?: import('@keeco/contracts').OpenDesktopManagedFile;
  managedFiles?: ManagedFilePort;
  nativeBrowser?: import('@keeco/contracts').NativeBrowserPort;
  chooseProject?: () => Promise<string | null>;
  resolveSystemProxy?: HostNetworkResolver;
  onBatteryPower?: () => boolean;
  openMeeting?: (url: string, meetingCode?: string) => Promise<MeetingLaunchReceipt | void>;
  systemRecords?: SystemRecordsHost;
  /** Absent where the system shows no notifications. */
  showNotification?: (notification: SystemNotification) => void;
  hostInfo: ControlHostInfo;
  /** Sanitized diagnostics only: event codes, never payloads or paths. */
  log?: (event: string, detail?: string) => void;
}

export interface ControlLineOutcome {
  /** Serialized reply line (without the trailing newline), if any. */
  reply: string | null;
  /** True when the server must destroy the connection. */
  close: boolean;
}

const MAX_MALFORMED_LINES = 3;
const FILE_COMMIT_TIMEOUT_MS = 30_000;
const MAX_ID_LENGTH = 64;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const MASTER_KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;

/** Known vault failure codes are passed through; anything else is masked. */
const VAULT_ERROR_CODES = new Set([
  'host_key_not_found',
  'host_key_unavailable',
  'host_key_decrypt_failed',
  'host_key_invalid_material',
  'host_key_storage_failed'
]);

interface Envelope {
  id: string | null;
  op: ControlOp;
  body: Record<string, unknown>;
}

export class HostControlSession {
  private readonly nonce: Buffer;
  private readonly options: HostControlSessionOptions;
  private handshaked = false;
  private closed = false;
  private malformed = 0;
  private pendingFile: { token: string; expires: number; commit: CommitManagedFile } | null = null;

  constructor(options: HostControlSessionOptions) {
    const nonce = Buffer.from(options.nonce, 'utf8');
    if (!/^[0-9a-f]{32,128}$/.test(options.nonce) || nonce.length < 32) {
      throw new Error('host_control_nonce_invalid');
    }
    this.nonce = nonce;
    this.options = options;
  }

  async handleLine(raw: string): Promise<ControlLineOutcome> {
    if (this.closed) return { reply: null, close: true };
    const line = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
    if (Buffer.byteLength(line, 'utf8') > CONTROL_MAX_LINE_BYTES) {
      this.closed = true;
      this.log('line_too_large');
      return {
        reply: this.error(
          null,
          'control_line_too_large',
          'Request exceeds the control channel limit.'
        ),
        close: true
      };
    }

    let input: unknown;
    try {
      input = JSON.parse(line);
    } catch {
      return this.rejectMalformed(null, 'control_json_invalid', 'Request is not valid JSON.');
    }

    const envelope = this.readEnvelope(input);
    if ('code' in envelope) {
      return this.rejectMalformed(this.extractId(input), envelope.code, envelope.message);
    }

    if (!this.handshaked && envelope.op !== 'hello') {
      this.log('handshake_required');
      return {
        reply: this.error(
          envelope.id,
          'control_handshake_required',
          'The hello handshake must come first.'
        ),
        close: true
      };
    }

    try {
      switch (envelope.op) {
        case 'hello':
          return this.handleHello(envelope);
        case 'browser.native':
          if (!this.options.nativeBrowser) throw Error('native_browser_unavailable');
          return this.ok(
            envelope.id,
            await this.options.nativeBrowser.request(
              nativeBrowserRequestSchema.parse(envelope.body['request'])
            )
          );
        case 'host.info':
          return this.ok(envelope.id, {
            ...this.options.hostInfo,
            nativeBrowser: !!this.options.nativeBrowser,
            ...(this.options.managedFiles
              ? { managedFileActions: this.options.managedFiles.actions() }
              : {}),
            ...(this.options.onBatteryPower
              ? { onBatteryPower: this.options.onBatteryPower() }
              : {}),
            ...(this.options.resolveSystemProxy ? { systemProxy: true } : {}),
            ...(this.options.systemRecords
              ? { systemRecords: this.options.systemRecords.actions }
              : {}),
            ...(this.options.showNotification ? { systemNotifications: true } : {})
          });
        case 'network.resolveProxy': {
          const target = hostNetworkTarget.safeParse(envelope.body['url']);
          if (!target.success || !this.options.resolveSystemProxy)
            return {
              reply: this.error(
                envelope.id,
                'system_proxy_unavailable',
                'System proxy resolution is unavailable.'
              ),
              close: false
            };
          try {
            return this.ok(
              envelope.id,
              hostNetworkRoute.parse(await this.options.resolveSystemProxy(target.data))
            );
          } catch {
            return {
              reply: this.error(
                envelope.id,
                'system_proxy_failed',
                'System proxy resolution failed.'
              ),
              close: false
            };
          }
        }
        case 'system.records':
          if (!this.options.systemRecords) throw new Error('system_records_unavailable');
          return this.ok(
            envelope.id,
            await this.options.systemRecords.run(
              parseSystemRecordsRequest(envelope.body['request'])
            )
          );
        case 'vault.status':
          return this.ok(envelope.id, await this.options.vault.status());
        case 'vault.list':
          return this.ok(envelope.id, { keyIds: await this.options.vault.list() });
        case 'vault.get':
          return await this.handleVaultGet(envelope);
        case 'vault.put':
          return await this.handleVaultPut(envelope);
        case 'vault.remove':
          return await this.handleVaultRemove(envelope);
        case 'file.resolve':
          return this.handleFileResolve(envelope);
        case 'file.confirmOriginal':
        case 'file.refreshOriginal': {
          const { file, token } = envelope.body;
          try {
            const approved =
              envelope.op === 'file.confirmOriginal'
                ? typeof token === 'string' &&
                  /^fsel_[a-f0-9]{32}$/.test(token) &&
                  (await this.options.files.confirmOriginalFile?.(token, () => !this.closed))
                : await this.options.files.refreshOriginalFile?.(
                    desktopOriginalFileSchema.parse(file)
                  );
            if (approved && !approved.pending && !this.closed)
              return this.ok(envelope.id, desktopOriginalFileSchema.parse(approved));
          } catch {
            this.log('original_file_unavailable');
          }
          return this.ok(envelope.id, null);
        }
        case 'file.readOriginalChunk': {
          const { offset, file } = envelope.body;
          try {
            if (this.options.files.readOriginalChunk && typeof offset === 'number') {
              const bytes = await this.options.files.readOriginalChunk(
                desktopOriginalFileSchema.parse(file),
                offset
              );
              return this.ok(envelope.id, { offset, data: bytes.toString('base64') });
            }
          } catch {
            this.log('original_file_unavailable');
          }
          return {
            reply: this.error(envelope.id, 'original_file_unavailable', 'File is unavailable.'),
            close: false
          };
        }
        case 'file.deliverManaged':
        case 'file.commitManaged':
          return this.handleManagedFile(envelope);
        case 'file.openManaged': {
          const { parts, reveal } = envelope.body;
          if (
            this.options.managedFiles ||
            !this.options.openManagedDocument ||
            !Array.isArray(parts) ||
            parts.length < 1 ||
            parts.length > 33 ||
            !parts.every(
              (part): part is string => typeof part === 'string' && part.length <= 255
            ) ||
            typeof reveal !== 'boolean'
          )
            return {
              reply: this.error(
                envelope.id,
                'managed_file_unavailable',
                'File could not be opened.'
              ),
              close: false
            };
          return this.ok(envelope.id, {
            result: await this.options.openManagedDocument(parts, reveal)
          });
        }
        case 'project.choose':
          if (!this.options.chooseProject)
            return {
              reply: this.error(
                envelope.id,
                'project_picker_unavailable',
                'Project selection is unavailable.'
              ),
              close: false
            };
          return this.ok(envelope.id, { path: await this.options.chooseProject() });
        case 'system.notify': {
          const notification = systemNotification.safeParse(envelope.body['notification']);
          if (!notification.success || !this.options.showNotification)
            return {
              reply: this.error(
                envelope.id,
                'system_notifications_unavailable',
                'System notifications are unavailable.'
              ),
              close: false
            };
          this.options.showNotification(notification.data);
          return this.ok(envelope.id, {});
        }
        case 'meeting.open': {
          const url =
            typeof envelope.body['url'] === 'string' ? meetingJoinUrl(envelope.body['url']) : null;
          const meetingCode = envelope.body['meetingCode'];
          if (
            meetingCode !== undefined &&
            (typeof meetingCode !== 'string' || !/^\d{9,12}$/.test(meetingCode))
          )
            return {
              reply: this.error(envelope.id, 'meeting_open_denied', 'Invalid meeting number.'),
              close: false
            };
          if (!url || !this.options.openMeeting)
            return {
              reply: this.error(
                envelope.id,
                'meeting_open_denied',
                'Meeting launch is unavailable or the link is invalid.'
              ),
              close: false
            };
          try {
            const receipt = await this.options.openMeeting(url, meetingCode);
            return this.ok(envelope.id, receipt ?? { requested: true, target: 'external' });
          } catch {
            return {
              reply: this.error(
                envelope.id,
                'meeting_open_failed',
                'The operating system could not open the meeting.'
              ),
              close: false
            };
          }
        }
        default:
          return this.ok(envelope.id, null);
      }
    } catch (error) {
      this.log('operation_failed', envelope.op);
      return {
        reply: this.vaultError(envelope.id, error),
        close: false
      };
    }
  }

  /** Marks the connection closed so later lines are refused. */
  close(): void {
    this.closed = true;
    this.pendingFile = null;
  }

  private readEnvelope(input: unknown): Envelope | { code: string; message: string } {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      return { code: 'control_request_invalid', message: 'Request must be a JSON object.' };
    }
    const record = input as Record<string, unknown>;
    if (record['v'] !== 1) {
      return {
        code: 'control_version_unsupported',
        message: 'Only protocol version 1 is accepted.'
      };
    }
    if (typeof record['id'] !== 'string' || !REQUEST_ID_PATTERN.test(record['id'])) {
      return { code: 'control_request_invalid', message: 'Request id is missing or malformed.' };
    }
    const op = record['op'];
    if (typeof op !== 'string' || !(CONTROL_OPS as readonly string[]).includes(op)) {
      return { code: 'control_op_unknown', message: 'Operation is not allowed on this channel.' };
    }
    return { id: record['id'], op: op as ControlOp, body: record };
  }

  private handleHello(envelope: Envelope): ControlLineOutcome {
    if (this.handshaked) {
      return this.rejectMalformed(
        envelope.id,
        'control_handshake_duplicate',
        'The handshake already completed.'
      );
    }
    const provided = envelope.body['nonce'];
    if (typeof provided !== 'string') {
      this.closed = true;
      return {
        reply: this.error(envelope.id, 'control_handshake_failed', 'Handshake nonce missing.'),
        close: true
      };
    }
    const candidate = Buffer.from(provided, 'utf8');
    const match = candidate.length === this.nonce.length && timingSafeEqual(candidate, this.nonce);
    if (!match) {
      this.closed = true;
      this.log('handshake_mismatch');
      return {
        reply: this.error(envelope.id, 'control_handshake_failed', 'Handshake nonce mismatch.'),
        close: true
      };
    }
    this.handshaked = true;
    this.log('handshake_ok');
    return this.ok(envelope.id, { protocol: 1, host: this.options.hostInfo });
  }

  private async handleVaultGet(envelope: Envelope): Promise<ControlLineOutcome> {
    const keyId = this.readKeyId(envelope);
    if (typeof keyId !== 'string')
      return this.rejectMalformed(envelope.id, keyId.code, keyId.message);
    const createIfMissing = envelope.body['createIfMissing'];
    if (createIfMissing !== undefined && typeof createIfMissing !== 'boolean')
      return this.rejectMalformed(envelope.id, 'bad_request', 'createIfMissing must be a boolean.');
    const masterKey = await this.options.vault.get(keyId, createIfMissing === true);
    return this.ok(envelope.id, { keyId, masterKey });
  }

  private async handleVaultPut(envelope: Envelope): Promise<ControlLineOutcome> {
    const keyId = this.readKeyId(envelope);
    if (typeof keyId !== 'string')
      return this.rejectMalformed(envelope.id, keyId.code, keyId.message);
    const masterKey = envelope.body['masterKey'];
    if (!isMasterKey(masterKey)) {
      return this.rejectMalformed(
        envelope.id,
        'host_key_invalid_material',
        'masterKey must be canonical base64 of exactly 32 bytes.'
      );
    }
    await this.options.vault.put(keyId, masterKey);
    this.log('vault_put', keyId);
    return this.ok(envelope.id, { keyId });
  }

  private async handleVaultRemove(envelope: Envelope): Promise<ControlLineOutcome> {
    const keyId = this.readKeyId(envelope);
    if (typeof keyId !== 'string')
      return this.rejectMalformed(envelope.id, keyId.code, keyId.message);
    await this.options.vault.remove(keyId);
    this.log('vault_remove', keyId);
    return this.ok(envelope.id, { keyId });
  }

  private async handleManagedFile({ id, op, body }: Envelope): Promise<ControlLineOutcome> {
    const port = this.options.managedFiles;
    const { parts, action } = body;
    if (this.pendingFile && this.pendingFile.expires <= Date.now()) this.pendingFile = null;
    try {
      if (op === 'file.commitManaged') {
        // A confirmation belongs to this socket alone. Even a failed commit consumes it.
        const pending = this.pendingFile;
        this.pendingFile = null;
        if (
          pending &&
          body.token === pending.token &&
          Object.keys(body).every((field) => ['id', 'op', 'v', 'token'].includes(field))
        ) {
          const { status } = await pending.commit();
          return this.ok(id, { status });
        }
      } else if (
        port &&
        !this.pendingFile &&
        (action === 'open' || action === 'reveal' || action === 'export' || action === 'share') &&
        port.actions().includes(action) &&
        Array.isArray(parts) &&
        parts.length > 0 &&
        parts.length <= 33 &&
        parts.every(
          (part): part is string =>
            typeof part === 'string' && part.length > 0 && part.length <= 255
        ) &&
        (body.workspace === undefined || action !== 'export') &&
        Object.keys(body).every((field) =>
          ['id', 'op', 'v', 'parts', 'action', 'workspace'].includes(field)
        )
      ) {
        const commit = await port.prepare(
          {
            parts,
            action,
            ...(body.workspace !== undefined
              ? { workspace: desktopWorkspaceFileSchema.parse(body.workspace) }
              : {})
          },
          () => !this.closed
        );
        if (!commit) return this.ok(id, { status: 'cancelled' });
        if (!this.closed) {
          const token = randomBytes(32).toString('hex');
          this.pendingFile = { token, commit, expires: Date.now() + FILE_COMMIT_TIMEOUT_MS };
          return this.ok(id, { status: 'prepared', token });
        }
      }
    } catch {
      this.log('managed_file_unavailable', op);
    }
    return {
      reply: this.error(id, 'managed_file_unavailable', 'The file could not be delivered.'),
      close: false
    };
  }

  private handleFileResolve(envelope: Envelope): ControlLineOutcome {
    const token = envelope.body['token'];
    if (typeof token !== 'string' || !token.startsWith('fsel_')) {
      return this.rejectMalformed(envelope.id, 'file_token_invalid', 'File token is malformed.');
    }
    const resolved = this.options.files.resolve(token);
    if (resolved === null) {
      return this.ok(envelope.id, null);
    }
    const { path, name, original, parent, pending, scopedGrant } = resolved;
    return this.ok(envelope.id, {
      path,
      name,
      ...(original && { original, parent, pending, scopedGrant })
    });
  }

  private readKeyId(envelope: Envelope): string | { code: string; message: string } {
    const keyId = envelope.body['keyId'];
    if (typeof keyId !== 'string' || !CONTROL_KEY_ID_PATTERN.test(keyId)) {
      return { code: 'host_key_id_invalid', message: 'keyId is malformed.' };
    }
    return keyId;
  }

  private rejectMalformed(id: string | null, code: string, message: string): ControlLineOutcome {
    this.malformed += 1;
    this.log('request_rejected', code);
    if (this.malformed >= MAX_MALFORMED_LINES) {
      this.closed = true;
      return { reply: this.error(id, code, message), close: true };
    }
    return { reply: this.error(id, code, message), close: false };
  }

  private ok(id: string | null, result: unknown): ControlLineOutcome {
    return {
      reply: JSON.stringify({ v: 1, id, ok: true, result }),
      close: false
    };
  }

  private error(id: string | null, code: string, message: string): string {
    return JSON.stringify({ v: 1, id, ok: false, error: { code, message } });
  }

  private vaultError(id: string | null, error: unknown): string {
    const code =
      typeof error === 'object' &&
      error !== null &&
      typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : 'host_key_storage_failed';
    if (VAULT_ERROR_CODES.has(code)) {
      return this.error(id, code, VAULT_MESSAGES[code] ?? 'Key operation failed.');
    }
    return this.error(
      id,
      'host_key_storage_failed',
      VAULT_MESSAGES['host_key_storage_failed'] ?? 'Key operation failed.'
    );
  }

  private extractId(input: unknown): string | null {
    if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
      const id = (input as Record<string, unknown>)['id'];
      if (typeof id === 'string' && id.length <= MAX_ID_LENGTH) return id;
    }
    return null;
  }

  private log(event: string, detail?: string): void {
    this.options.log?.(event, detail);
  }
}

const VAULT_MESSAGES: Readonly<Record<string, string>> = {
  host_key_not_found: 'No key is stored under that key id.',
  host_key_unavailable: 'The OS keychain is not available on this host.',
  host_key_decrypt_failed: 'The stored key could not be decrypted by the OS keychain.',
  host_key_invalid_material: 'Key material is invalid.',
  host_key_storage_failed: 'The OS keychain operation failed.'
};

/** Canonical base64 of exactly 32 bytes — the only accepted master key shape. */
export function isMasterKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 44 || !MASTER_KEY_PATTERN.test(value)) {
    return false;
  }
  const raw = Buffer.from(value, 'base64');
  return raw.length === 32 && raw.toString('base64') === value;
}

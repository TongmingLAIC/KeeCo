import type { MeetingLaunchReceipt } from '@keeco/contracts';
import type { SystemCalendarPort } from '@keeco/contracts';
import type { HostNetworkResolver } from '@keeco/contracts';
import type { AgendaReminderBatch, AgendaReminderReceipt } from '@keeco/contracts';
/**
 * Private host-control listener (Unix domain socket, or a named pipe on
 * Windows) inside the 0700 run directory.
 *
 * Security properties:
 * - The listener path lives in `<dataRoot>/run`; the directory is chmod 0700,
 *   the nonce file is chmod 0600, and the socket itself is chmod 0600 (on
 *   platforms where socket permissions apply).
 * - The handshake nonce is passed by file path on argv, never as a value.
 * - Requests are newline-delimited JSON capped at 64 KiB, handled in order.
 * - Any non-handshake first line, nonce mismatch or repeated malformed line
 *   closes the connection.
 */

import { randomBytes } from 'node:crypto';
import { chmod, mkdir, rm, writeFile, lstat } from 'node:fs/promises';
import { createServer, createConnection, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import {
  HostControlSession,
  type ControlFileSelectionPort,
  type ControlVaultPort
} from './control-core.js';
import { CONTROL_MAX_LINE_BYTES, type ControlHostInfo } from './protocol.js';

export interface HostControlServerOptions {
  socketPath: string;
  noncePath: string;
  vault: ControlVaultPort;
  files: ControlFileSelectionPort;
  openManagedDocument?: import('@keeco/contracts').OpenDesktopManagedFile;
  managedFiles?: import('./control-core.js').ManagedFilePort;
  nativeBrowser?: import('@keeco/contracts').NativeBrowserPort;
  chooseProject?: () => Promise<string | null>;
  resolveSystemProxy?: HostNetworkResolver;
  onBatteryPower?: () => boolean;
  openMeeting?: (url: string, meetingCode?: string) => Promise<MeetingLaunchReceipt | void>;
  systemCalendar?: SystemCalendarPort;
  syncAgendaReminders?: (batch: AgendaReminderBatch) => Promise<AgendaReminderReceipt>;
  hostInfo: ControlHostInfo;
  platform: string;
  log: (event: string, detail?: string) => void;
}

const SOCKET_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

export class HostControlServer {
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private readonly options: HostControlServerOptions;
  private closed = false;
  private errorHandler: ((error: NodeJS.ErrnoException) => void) | null = null;

  private constructor(options: HostControlServerOptions, server: Server) {
    this.options = options;
    this.server = server;
  }

  get socketPath(): string {
    return this.options.socketPath;
  }

  get noncePath(): string {
    return this.options.noncePath;
  }

  static async start(options: HostControlServerOptions): Promise<HostControlServer> {
    // Windows named pipes live in a flat kernel namespace, not a directory.
    if (options.platform !== 'win32') {
      await mkdir(dirname(options.socketPath), { recursive: true, mode: 0o700 });
      await chmod(dirname(options.socketPath), 0o700).catch(() => undefined);
    }
    await mkdir(dirname(options.noncePath), { recursive: true, mode: 0o700 });

    const nonce = randomBytes(32).toString('hex');
    const server = createServer();
    const instance = new HostControlServer(options, server);
    instance.attach(nonce);

    const listen = () =>
      new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = (): void => {
          server.off('error', onError);
          instance.watchServerErrors();
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(options.socketPath);
      });
    try {
      await listen();
    } catch (error) {
      if (options.platform === 'win32' || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE')
        throw error;
      // Never unlink another live host's socket or overwrite its nonce. Only
      // recover an unchanged dead Unix socket left by an unclean exit.
      const stale = await lstat(options.socketPath);
      if (!stale.isSocket()) throw error;
      const dead = await new Promise<boolean>((resolve) => {
        const probe = createConnection(options.socketPath);
        probe.once('connect', () => {
          probe.destroy();
          resolve(false);
        });
        probe.once('error', (cause: NodeJS.ErrnoException) =>
          resolve(cause.code === 'ECONNREFUSED')
        );
        probe.setTimeout(1000, () => {
          probe.destroy();
          resolve(false);
        });
      });
      const current = await lstat(options.socketPath);
      if (!dead || current.ino !== stale.ino || current.dev !== stale.dev) throw error;
      await rm(options.socketPath);
      await listen();
    }
    await writeFile(options.noncePath, nonce, { mode: 0o600 });
    await chmod(options.noncePath, 0o600).catch(() => undefined);

    if (options.platform !== 'win32') {
      await chmod(options.socketPath, 0o600).catch(() => undefined);
    }
    options.log('host_control_listening');
    return instance;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.errorHandler !== null) {
      this.server.off('error', this.errorHandler);
      this.errorHandler = null;
    }
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
    await rm(this.options.noncePath, { force: true }).catch(() => undefined);
    if (this.options.platform !== 'win32') {
      await rm(this.options.socketPath, { force: true }).catch(() => undefined);
    }
  }

  /**
   * A post-listen server error (accept-side `EMFILE`, a descriptor fault) must
   * not terminate the host: the control channel is not an application
   * authority. Log the code and keep serving — never the message text, which
   * can contain the socket path.
   */
  private watchServerErrors(): void {
    this.errorHandler = (error: NodeJS.ErrnoException): void => {
      this.options.log('host_control_error', error.code ?? 'unknown');
    };
    this.server.on('error', this.errorHandler);
  }

  private attach(nonce: string): void {
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      const session = new HostControlSession({
        nonce,
        vault: this.options.vault,
        files: this.options.files,
        ...(this.options.openManagedDocument
          ? { openManagedDocument: this.options.openManagedDocument }
          : {}),
        ...(this.options.managedFiles ? { managedFiles: this.options.managedFiles } : {}),
        ...(this.options.resolveSystemProxy
          ? { resolveSystemProxy: this.options.resolveSystemProxy }
          : {}),
        ...(this.options.onBatteryPower ? { onBatteryPower: this.options.onBatteryPower } : {}),
        ...(this.options.chooseProject ? { chooseProject: this.options.chooseProject } : {}),
        ...(this.options.openMeeting ? { openMeeting: this.options.openMeeting } : {}),
        ...(this.options.systemCalendar ? { systemCalendar: this.options.systemCalendar } : {}),
        ...(this.options.syncAgendaReminders
          ? { syncAgendaReminders: this.options.syncAgendaReminders }
          : {}),
        ...(this.options.nativeBrowser ? { nativeBrowser: this.options.nativeBrowser } : {}),
        hostInfo: this.options.hostInfo,
        log: this.options.log
      });
      let buffer = '';
      let queue: Promise<void> = Promise.resolve();

      socket.setEncoding('utf8');
      socket.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => socket.destroy());
      socket.on('error', () => undefined);
      socket.on('close', () => {
        session.close();
        this.sockets.delete(socket);
      });

      socket.on('data', (chunk: string) => {
        buffer += chunk;
        if (buffer.length > CONTROL_MAX_LINE_BYTES * 2 && !buffer.includes('\n')) {
          socket.destroy();
          return;
        }
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          queue = queue
            .then(async () => {
              const outcome = await session.handleLine(line);
              if (outcome.reply !== null) socket.write(`${outcome.reply}\n`);
              if (outcome.close) socket.end();
            })
            .catch(() => {
              socket.destroy();
            });
          newline = buffer.indexOf('\n');
        }
        if (Buffer.byteLength(buffer, 'utf8') > CONTROL_MAX_LINE_BYTES) {
          socket.destroy();
        }
      });
    });
  }
}

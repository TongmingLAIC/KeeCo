import type {
  NativeRunningSession,
  NativeRunningObservation
} from '../../libraries/external-protocol.js';
export type {
  NativeRunningSession,
  NativeRunningObservation
} from '../../libraries/external-protocol.js';
import { execFile } from 'node:child_process';
import { userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import type { ExternalAgentLibrary, ExternalAgentProvider } from '@keeco/contracts';

import { ownedStatusSocket } from './native-status-socket.js';
import { readCodexDesktopRunning, readZCodeRunning } from './native-desktop-running.js';

const execute = promisify(execFile);
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const reference = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(value);
// eslint-disable-next-line no-control-regex -- Native paths must not contain control characters.
const PATH_CONTROL = /[\x00-\x1f]/;
const pathOf = (value: unknown) =>
  typeof value === 'string' &&
  value.length <= 4096 &&
  isAbsolute(value) &&
  !PATH_CONTROL.test(value)
    ? value
    : null;
const titleOf = (value: unknown, fallback: string) =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, 300) : fallback;

/** Supported Claude CLI projection. History timestamps and PID existence are not task states. */
export function claudeRunningSessions(value: unknown): NativeRunningSession[] {
  if (!Array.isArray(value)) throw new Error('native_status_schema');
  const sessions = new Map<string, NativeRunningSession>();
  for (const item of value) {
    const row = record(item);
    if (
      !['interactive', 'background'].includes(String(row.kind)) ||
      (row.kind === 'interactive' && row.status === undefined) ||
      (row.kind === 'background' && row.state === undefined) ||
      (row.status !== undefined && !['busy', 'waiting', 'idle'].includes(String(row.status))) ||
      (row.state !== undefined &&
        !['working', 'blocked', 'done', 'failed', 'stopped'].includes(String(row.state)))
    )
      throw new Error('native_status_schema');
    const active =
      row.kind === 'background'
        ? row.state === 'working' && row.status !== 'waiting'
        : row.status === 'busy';
    if (!active) continue;
    if (!reference(row.sessionId)) throw new Error('native_status_schema');
    sessions.set(row.sessionId, {
      externalRef: row.sessionId,
      title: titleOf(row.name, 'Claude Code'),
      projectPath: pathOf(row.cwd)
    });
  }
  return [...sessions.values()];
}

/** Attaches only to the documented control socket of an existing server. Never starts/resumes work. */
export async function readCodexRunning(
  socketPath: string,
  signal: AbortSignal
): Promise<NativeRunningSession[]> {
  const target = await ownedStatusSocket(socketPath);
  signal.throwIfAborted();
  const ws = new WebSocket(`ws+unix://${target}:/`, {
    handshakeTimeout: 2500,
    maxPayload: 2 * 1024 * 1024
  });
  let sequence = 0;
  const pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();
  const fail = () => {
    for (const job of pending.values()) job.reject(new Error('native_status_disconnected'));
    pending.clear();
  };
  const abort = () => {
    fail();
    ws.terminate();
  };
  ws.on('error', fail);
  ws.on('close', fail);
  ws.on('message', (data) => {
    try {
      const message = record(JSON.parse(data.toString()));
      const job = pending.get(Number(message.id));
      if (!job) return;
      pending.delete(Number(message.id));
      if (message.error) job.reject(new Error('native_status_protocol'));
      else job.resolve(record(message.result));
    } catch {
      fail();
      ws.terminate();
    }
  });
  signal.addEventListener('abort', abort, { once: true });
  const request = (method: string, params: object = {}) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      signal.throwIfAborted();
      if (ws.readyState !== WebSocket.OPEN) return reject(new Error('native_status_disconnected'));
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  try {
    await new Promise<void>((resolve, reject) => {
      const failed = () => {
        cleanup();
        reject(new Error('native_status_disconnected'));
      };
      const opened = () => {
        cleanup();
        resolve();
      };
      const cleanup = () => {
        ws.off('open', opened);
        ws.off('error', failed);
        ws.off('close', failed);
        signal.removeEventListener('abort', failed);
      };
      ws.once('open', opened);
      ws.once('error', failed);
      ws.once('close', failed);
      signal.addEventListener('abort', failed, { once: true });
      if (signal.aborted) failed();
    });
    await request('initialize', { clientInfo: { name: 'keeco_status', version: '1.0.0' } });
    ws.send(JSON.stringify({ method: 'initialized', params: {} }));
    const ids = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await request('thread/loaded/list', {
        limit: 100,
        ...(cursor ? { cursor } : {})
      });
      if (!Array.isArray(page.data) || page.data.some((id) => !reference(id)))
        throw new Error('native_status_schema');
      for (const id of page.data as string[]) ids.add(id);
      if (ids.size > 5000) throw new Error('native_status_limit');
      cursor = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
      if (cursor && cursors.has(cursor)) throw new Error('native_status_cursor');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    const sessions: NativeRunningSession[] = [];
    // Bounded parallel reads, no turn payloads, subscriptions or ownership changes.
    const entries = [...ids];
    for (let i = 0; i < entries.length; i += 8) {
      const rows = await Promise.all(
        entries.slice(i, i + 8).map(async (id) => {
          const result = await request('thread/read', { threadId: id, includeTurns: false });
          const thread = record(result.thread);
          const status = record(thread.status);
          if (
            thread.id !== id ||
            !['active', 'idle', 'notLoaded', 'systemError'].includes(String(status.type))
          )
            throw new Error('native_status_schema');
          if (status.type !== 'active') return null;
          if (!Array.isArray(status.activeFlags)) throw new Error('native_status_schema');
          if (
            status.activeFlags.includes('waitingOnApproval') ||
            status.activeFlags.includes('waitingOnUserInput')
          )
            return null;
          return {
            externalRef: id,
            title: titleOf(thread.name ?? thread.preview, 'Codex'),
            projectPath: pathOf(thread.cwd)
          };
        })
      );
      sessions.push(...rows.filter((row): row is NativeRunningSession => row !== null));
    }
    return sessions;
  } finally {
    signal.removeEventListener('abort', abort);
    fail();
    ws.terminate();
  }
}

/** Local desktop only; short cached snapshots share concurrent readers and expire on disconnect. */
export class NativeRunningAgents {
  private readonly stop = new AbortController();
  private readonly cache = new Map<
    ExternalAgentProvider,
    { expires: number; value: Promise<NativeRunningObservation> }
  >();
  constructor(
    private readonly options: {
      claudeExecutable: () => Promise<string | undefined>;
      homeDirectory?: string;
      library?: (provider: ExternalAgentProvider) => Promise<ExternalAgentLibrary>;
    }
  ) {}
  async close() {
    this.stop.abort();
    await Promise.allSettled([...this.cache.values()].map((entry) => entry.value));
    this.cache.clear();
  }
  read(provider: ExternalAgentProvider): Promise<NativeRunningObservation> {
    const cached = this.cache.get(provider);
    if (cached && cached.expires > Date.now()) return cached.value;
    const value = this.observe(provider);
    const entry = { expires: Infinity, value };
    this.cache.set(provider, entry);
    void value.finally(() => {
      entry.expires = Date.now() + 4000;
    });
    return value;
  }
  private async observe(provider: ExternalAgentProvider): Promise<NativeRunningObservation> {
    if (provider !== 'claude-code' && provider !== 'codex' && provider !== 'zcode')
      return {
        provider,
        state: provider === 'deepseek-harness' ? 'connection-required' : 'unsupported',
        sessions: []
      };
    const home = this.options.homeDirectory ?? userInfo().homedir;
    const signal = AbortSignal.any([
      this.stop.signal,
      AbortSignal.timeout(provider === 'codex' ? 20_000 : 8000)
    ]);
    const library = (source: ExternalAgentProvider) =>
      new Promise<ExternalAgentLibrary>((resolve, reject) => {
        const abort = () => reject(new Error('native_status_aborted'));
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) {
          signal.removeEventListener('abort', abort);
          abort();
          return;
        }
        const reading =
          this.options.library?.(source) ?? Promise.reject(new Error('native_status_inventory'));
        reading.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
      });
    try {
      let sessions: NativeRunningSession[];
      if (provider === 'claude-code') {
        const executable = await this.options.claudeExecutable();
        if (!executable) throw new Error('native_status_unavailable');
        const result = await execute(executable, ['agents', '--json'], {
          cwd: home,
          timeout: 7000,
          maxBuffer: 2 * 1024 * 1024,
          signal,
          env: {
            HOME: home,
            USERPROFILE: home,
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            APPDATA: process.env.APPDATA,
            LOCALAPPDATA: process.env.LOCALAPPDATA
          },
          windowsHide: true
        });
        sessions = claudeRunningSessions(JSON.parse(result.stdout));
      } else if (provider === 'zcode') {
        sessions = await readZCodeRunning(
          join(home, '.zcode', 'server', 'run', 'control.sock'),
          signal
        );
        if (sessions.length && this.options.library) {
          const catalog = await library('zcode').catch(() => null);
          for (const session of sessions) {
            const entry = catalog?.sessions.find(
              (item) => item.externalRef === session.externalRef
            );
            if (entry) session.title = entry.title;
          }
        }
      } else {
        const sources = await Promise.allSettled([
          readCodexRunning(
            join(home, '.codex', 'app-server-control', 'app-server-control.sock'),
            signal
          ),
          (async () => {
            // Verify the existing endpoint before opening an inventory reader.
            const path = join(home, '.codex', 'ipc', 'ipc.sock');
            await ownedStatusSocket(path);
            const catalog = await library('codex');
            if (!catalog || catalog.state !== 'ready' || catalog.truncated)
              throw new Error('native_status_inventory');
            return readCodexDesktopRunning(
              path,
              catalog.sessions.map((item) => item.externalRef),
              signal
            );
          })()
        ]);
        if (sources.every((source) => source.status === 'rejected'))
          throw new Error('native_status_unavailable');
        const merged = new Map<string, NativeRunningSession>();
        for (const source of sources)
          if (source.status === 'fulfilled')
            for (const session of source.value) merged.set(session.externalRef, session);
        sessions = [...merged.values()];
      }
      signal.throwIfAborted();
      return {
        provider,
        state: 'ready',
        coverage: provider === 'claude-code' ? 'local-sessions' : 'connected-instance',
        sessions
      };
    } catch {
      // Never return cached active work after an unsuccessful fresh observation.
      return { provider, state: 'unavailable', sessions: [] };
    }
  }
}

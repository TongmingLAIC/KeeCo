import { NativeHistoryCollector, nativeMessageText } from './native-history.js';
import { nativeDisplayText } from './native-display-text.js';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { userInfo } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import type {
  ExternalAgentLibrary,
  ExternalAgentProvider,
  NativeAgentHistory
} from '@keeco/contracts';

const LIMIT = 500;
const EDGE_BYTES = 64 * 1024;
// eslint-disable-next-line no-control-regex -- Reject control characters in native paths.
const PATH_CONTROL = /[\u0000-\u001f]/;
type Row = Record<string, unknown>;
type MetadataRows = { sessions: Row[]; projects: Row[]; truncated?: boolean };

function text(value: unknown, limit: number): string {
  return nativeDisplayText(value, limit);
}
function projectPath(value: unknown): string | null {
  return typeof value === 'string' &&
    value.length <= 4096 &&
    !PATH_CONTROL.test(value) &&
    isAbsolute(value)
    ? value
    : null;
}
function date(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const milliseconds = value < 100_000_000_000 ? value * 1000 : value;
  return milliseconds <= 8_640_000_000_000_000 ? new Date(milliseconds).toISOString() : null;
}
function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

/**
 * On-demand desktop inventory, preferring explicitly mounted protocol clients.
 * Fallback index adapters use fixed metadata locations; callers cannot supply
 * paths or SQL. Index readers do not expose credentials or message bodies and
 * are not advertised as A2A or native resume support.
 */
export class DesktopExternalAgentLibrary {
  private closed = false;
  private readonly pending = new Map<ExternalAgentProvider, Promise<ExternalAgentLibrary>>();
  constructor(
    private readonly home = userInfo().homedir,
    private readonly protocols: Partial<
      Record<
        ExternalAgentProvider,
        {
          read(): Promise<ExternalAgentLibrary>;
          history?(ref: string, omitTurns?: readonly string[]): Promise<NativeAgentHistory>;
          close?(): Promise<void>;
        }
      >
    > = {},
    private readonly metadata: readonly ExternalAgentProvider[] = []
  ) {}

  async history(
    provider: ExternalAgentProvider,
    ref: string,
    omitTurns?: readonly string[]
  ): Promise<NativeAgentHistory> {
    if (this.closed) throw new Error('native_catalog_plugin_closed');
    const protocol = this.protocols[provider];
    try {
      if (provider === 'claude-code' && this.metadata.includes(provider))
        return await this.claudeHistory(ref);
      if (!protocol?.history) return { state: 'unsupported', messages: [], truncated: false };
      return await protocol.history(ref, omitTurns);
    } catch {
      return { state: 'unavailable', messages: [], truncated: false };
    }
  }

  read(provider: ExternalAgentProvider): Promise<ExternalAgentLibrary> {
    if (this.closed) return Promise.reject(new Error('native_catalog_plugin_closed'));
    const pending = this.pending.get(provider);
    if (pending) return pending;
    const reading = (this.protocols[provider]?.read() ?? this.load(provider)).finally(() =>
      this.pending.delete(provider)
    );
    this.pending.set(provider, reading);
    return reading;
  }

  async close() {
    this.closed = true;
    await Promise.allSettled(Object.values(this.protocols).map((protocol) => protocol.close?.()));
    await Promise.allSettled(this.pending.values());
  }

  private async checked(path: string) {
    const info = await lstat(path);
    if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory()))
      throw new Error('unsupported_metadata_path');
    if (process.platform !== 'win32' && info.uid !== userInfo().uid)
      throw new Error('metadata_owner_mismatch');
    const base = await realpath(this.home);
    const actual = await realpath(path);
    const rel = relative(base, actual);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
      throw new Error('metadata_outside_home');
    return info;
  }

  private async sql(
    path: string,
    tables: string[],
    sessionsSql: string,
    projectsSql?: string
  ): Promise<MetadataRows> {
    await this.checked(path);
    for (const suffix of ['-wal', '-shm']) {
      try {
        await this.checked(path + suffix);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
    const db = new DatabaseSync(path, {
      readOnly: true,
      allowExtension: false,
      enableDoubleQuotedStringLiterals: false
    });
    try {
      db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 100');
      // Reject a view masquerading as a known native metadata table.
      for (const table of tables) {
        const entry = db.prepare('SELECT type FROM sqlite_master WHERE name = ?').get(table);
        if (entry?.type !== 'table') throw new Error('unsupported_metadata_schema');
      }
      return {
        sessions: db.prepare(sessionsSql).all(),
        projects: projectsSql ? db.prepare(projectsSql).all() : []
      };
    } finally {
      db.close();
    }
  }

  private async load(provider: ExternalAgentProvider): Promise<ExternalAgentLibrary> {
    const result: ExternalAgentLibrary = {
      provider,
      state: 'ready',
      source: 'local-metadata',
      readOnly: true,
      canResume: false,
      truncated: false,
      projects: [],
      sessions: []
    };
    if (!this.metadata.includes(provider)) return { ...result, state: 'unsupported' };
    try {
      let rows: MetadataRows;
      switch (provider) {
        case 'codex':
          rows = await this.sql(
            join(this.home, '.codex/state_5.sqlite'),
            ['threads', 'projects', 'project_roots'],
            `SELECT id AS ref, title, cwd AS path, updated_at AS updated
             FROM threads WHERE archived = 0 AND source NOT LIKE '%"subagent"%'
             ORDER BY updated_at DESC, id LIMIT ${LIMIT + 1}`,
            `SELECT r.path, p.name FROM projects p JOIN project_roots r ON r.project_id = p.id
             ORDER BY p.updated_at_ms DESC, r.position LIMIT ${LIMIT + 1}`
          );
          break;
        case 'workbuddy':
          rows = await this.sql(
            join(this.home, '.workbuddy/workbuddy.db'),
            ['sessions', 'workspaces'],
            `SELECT id AS ref, COALESCE(NULLIF(custom_title, ''), title) AS title,
                    cwd AS path, updated_at AS updated
             FROM sessions WHERE deleted_at IS NULL
             ORDER BY updated_at DESC, id LIMIT ${LIMIT + 1}`,
            `SELECT path FROM workspaces ORDER BY last_opened_at DESC LIMIT ${LIMIT + 1}`
          );
          break;
        case 'zcode':
          rows = await this.sql(
            join(this.home, '.zcode/v2/tasks-index.sqlite'),
            ['tasks'],
            `SELECT task_id AS ref, title, workspace_path AS path, updated_at AS updated
             FROM tasks WHERE deleted = 0 AND archived = 0
             ORDER BY updated_at DESC, task_id LIMIT ${LIMIT + 1}`
          );
          break;
        case 'claude-code':
          rows = await this.claude();
          break;
        default:
          return { ...result, state: 'unsupported' };
      }
      result.truncated =
        rows.truncated === true || rows.sessions.length > LIMIT || rows.projects.length > LIMIT;
      const projects = new Map<string, { path: string; name: string }>();
      for (const row of rows.projects.slice(0, LIMIT)) {
        const path = projectPath(row.path);
        if (path) projects.set(path, { path, name: text(row.name, 200) || basename(path) || path });
      }
      for (const row of rows.sessions.slice(0, LIMIT)) {
        const externalRef = text(row.ref, 256);
        if (!externalRef) continue;
        const path = projectPath(row.path);
        if (path && !projects.has(path)) projects.set(path, { path, name: basename(path) || path });
        result.sessions.push({
          externalRef,
          title: text(row.title, 300) || `未命名会话 · ${externalRef.slice(0, 8)}`,
          projectPath: path,
          updatedAt: date(row.updated)
        });
      }
      result.projects = [...projects.values()];
      result.sessions.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
      return result;
    } catch (error) {
      return { ...result, state: missing(error) ? 'not-found' : 'unavailable' };
    }
  }

  /** Explicit read-only compatibility for Claude's local transcript format.
   * This is conversation content only; never a source for execution status. */
  private async claudeHistory(ref: string): Promise<NativeAgentHistory> {
    if (!/^[a-zA-Z0-9-]{1,256}$/.test(ref)) throw new Error('invalid_native_reference');
    const root = join(this.home, '.claude/projects');
    await this.checked(root);
    const directories = (await readdir(root, { withFileTypes: true })).filter((entry) =>
      entry.isDirectory()
    );
    if (directories.length > LIMIT) throw new Error('native_history_search_limit');
    const candidates: string[] = [];
    for (const directory of directories) {
      const parent = join(root, directory.name);
      await this.checked(parent);
      const path = join(parent, `${ref}.jsonl`);
      try {
        await this.checked(path);
        candidates.push(path);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    }
    if (candidates.length !== 1) throw new Error('native_history_not_found');
    const handle = await open(candidates[0]!, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await handle.stat();
      if (!info.isFile() || (process.platform !== 'win32' && info.uid !== userInfo().uid))
        throw new Error('native_history_owner_mismatch');
      const limit = 4 * 1024 * 1024;
      const offset = Math.max(0, info.size - limit);
      const buffer = Buffer.alloc(Math.min(info.size, limit));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
      if (offset) lines.shift();
      const history = new NativeHistoryCollector();
      const seen = new Set<string>();
      for (const line of lines) {
        let row: Row;
        try {
          row = JSON.parse(line) as Row;
        } catch {
          continue;
        }
        if (
          !row ||
          row.sessionId !== ref ||
          row.isSidechain ||
          row.isMeta ||
          !['user', 'assistant'].includes(String(row.type))
        )
          continue;
        if (typeof row.uuid !== 'string' || seen.has(row.uuid)) continue;
        seen.add(row.uuid);
        const message = row.message as Row | undefined;
        if (!message || typeof message !== 'object') continue;
        history.add(row.type === 'user' ? 'input' : 'agent', nativeMessageText(message.content));
      }
      return history.result(offset > 0);
    } finally {
      await handle.close();
    }
  }

  private async claude(): Promise<MetadataRows> {
    const root = join(this.home, '.claude/projects');
    await this.checked(root);
    const directories = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));
    const sessions: Row[] = [];
    let truncated = directories.length > LIMIT;
    // Bounded metadata scan. Never descend into subagent transcripts, file history
    // or attachments. Parse only the transcript edges, retaining metadata fields.
    for (const directory of directories.slice(0, LIMIT)) {
      const parent = join(root, directory.name);
      await this.checked(parent);
      const files = (await readdir(parent, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && /^[a-zA-Z0-9-]+\.jsonl$/.test(entry.name))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const file of files) {
        if (sessions.length >= LIMIT) {
          truncated = true;
          break;
        }
        const path = join(parent, file.name);
        await this.checked(path);
        const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const info = await handle.stat();
          const row: Row = {
            ref: file.name.slice(0, -6),
            updated: info.mtimeMs
          };
          for (const offset of new Set([0, Math.max(0, info.size - EDGE_BYTES)])) {
            const buffer = Buffer.alloc(EDGE_BYTES);
            const { bytesRead } = await handle.read(buffer, 0, EDGE_BYTES, offset);
            const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
            if (offset > 0) lines.shift();
            for (const line of lines) {
              let entry: Row;
              try {
                entry = JSON.parse(line) as Row;
              } catch {
                continue;
              }
              if (!entry || entry.sessionId !== row.ref) continue;
              if (entry.isSidechain === true) continue;
              if (projectPath(entry.cwd)) row.path = entry.cwd;
              if (entry.type === 'relocated' && projectPath(entry.relocatedCwd))
                row.path = entry.relocatedCwd;
              if (entry.type === 'custom-title') row.title = text(entry.customTitle, 300);
              if (entry.type === 'summary' && !row.title) row.title = text(entry.summary, 300);
            }
          }
          sessions.push(row);
        } finally {
          await handle.close();
        }
      }
    }
    return { sessions, projects: [], truncated };
  }
}

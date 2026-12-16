import { userInfo } from 'node:os';
import { basename, isAbsolute } from 'node:path';
import type { ExternalAgentLibrary, NativeAgentHistory } from '@keeco/contracts';
import { discoverCodexExecutable } from './codex.js';
import { AgentRpc, object, type RpcObject } from './rpc.js';
import { CodexPresentation } from './codex-presentation.js';
import { nativeDisplayText } from './native-display-text.js';

type CatalogRpc = Pick<AgentRpc, 'request' | 'notify' | 'close'>;
const LIMIT = 500;
/** An independent App Server rewrites unloaded in-progress turns to interrupted.
 * Without a completion timestamp this is not confirmation from the executing owner. */
export function codexObservedTurnStatus(turn: RpcObject): string {
  return turn.status === 'interrupted' && !Number.isFinite(turn.completedAt)
    ? 'unknown'
    : String(turn.status);
}
// eslint-disable-next-line no-control-regex -- Reject control characters in resource paths.
const PATH_CONTROL = /[\u0000-\u001f]/;
// Native display strings are data, never HTML or executable instructions.
const display = (value: unknown, limit = 300) => nativeDisplayText(value, limit);
const pathOf = (value: unknown) =>
  typeof value === 'string' &&
  value.length <= 4096 &&
  isAbsolute(value) &&
  !PATH_CONTROL.test(value)
    ? value
    : null;

/** Owned, read-only protocol client. Never resumes a thread or requests a model turn. */
export class CodexNativeLibrary {
  private closed = false;
  private readonly active = new Set<CatalogRpc>();
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.active].map((rpc) => rpc.close()));
  }
  constructor(private readonly connect?: () => Promise<CatalogRpc>) {}

  private async open(): Promise<CatalogRpc> {
    if (this.closed) throw new Error('native_catalog_plugin_closed');
    const rpc = await this.connectClient();
    if (this.closed) {
      await rpc.close();
      throw new Error('native_catalog_plugin_closed');
    }
    this.active.add(rpc);
    return rpc;
  }

  private async connectClient(): Promise<CatalogRpc> {
    if (this.connect) return this.connect();
    const executable = await discoverCodexExecutable(process.env.PATH);
    if (!executable) throw new Error('native_codex_not_installed');
    const home = userInfo().homedir;
    return new AgentRpc(
      {
        command: executable,
        args: ['app-server', '--listen', 'stdio://'],
        cwd: home,
        // Let Codex own its login and configuration. Do not inherit KeeCo model keys.
        env: {
          HOME: home,
          USERPROFILE: home,
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot
        }
      },
      30_000
    );
  }

  async history(threadId: string, omitTurns: readonly string[] = []): Promise<NativeAgentHistory> {
    const rpc = await this.open();
    try {
      await rpc.request('initialize', {
        clientInfo: { name: 'keeco_catalog', version: '1' },
        capabilities: { experimentalApi: true }
      });
      rpc.notify('initialized');
      // No resume call: observing history never starts execution or restores permissions.
      await rpc.request('thread/read', { threadId, includeTurns: false });
      // Read lifecycle independently of items. A failed command is not a failed turn.
      const turnPage = await rpc.request('thread/turns/list', {
        threadId,
        limit: 100,
        sortDirection: 'desc',
        itemsView: 'summary'
      });
      if (!Array.isArray(turnPage.data)) throw new Error('native_history_invalid');
      const entries: unknown[] = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await rpc.request('thread/items/list', {
          threadId,
          limit: 100,
          sortDirection: 'desc',
          ...(cursor ? { cursor } : {})
        });
        if (!Array.isArray(page.data)) throw new Error('native_history_invalid');
        entries.push(...page.data.slice(0, 100));
        cursor =
          typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
        if (cursor && cursors.has(cursor)) throw new Error('native_catalog_repeated_cursor');
        if (cursor) cursors.add(cursor);
      } while (cursor && entries.length < 500);
      const omitted = new Set(omitTurns);
      const messages: NativeAgentHistory['messages'] = [];
      const activities: NonNullable<NativeAgentHistory['activities']> = [];
      const turns = new Map<string, CodexPresentation>();
      let truncated = !!cursor || !!turnPage.nextCursor;
      let remaining = 200_000;
      let remainingText = 200_000;
      let fullyStructured = true;
      // Spend the bounded payload budget on the newest facts first. Old large
      // output must never starve the current turn's final answer on every poll.
      for (const entry of entries) {
        if (omitted.has(String(object(entry).turnId))) continue;
        const item = object(object(entry).item);
        const turnId = object(entry).turnId;
        if (typeof turnId === 'string' && turnId.length <= 512 && remaining > 0) {
          const turn = turns.get(turnId) ?? new CodexPresentation(threadId, turnId);
          turns.set(turnId, turn);
          const changes = turn.item(item, !['inProgress', 'running'].includes(String(item.status)));
          for (const change of changes) {
            const bytes = JSON.stringify(change).length;
            if (bytes > remaining) {
              truncated = true;
              continue;
            }
            activities.unshift(change);
            remaining -= bytes;
          }
        }
        const role =
          item.type === 'userMessage' ? 'input' : item.type === 'agentMessage' ? 'agent' : null;
        if (!role) continue;
        const value =
          role === 'agent'
            ? item.text
            : Array.isArray(item.content)
              ? item.content
                  .filter((part) => part && typeof part === 'object' && part.type === 'text')
                  .map((part) => part.text)
                  .filter((text) => typeof text === 'string')
                  .join('\n')
              : '';
        if (typeof value !== 'string' || !value) continue;
        if (typeof turnId !== 'string' || typeof item.id !== 'string' || !item.id)
          fullyStructured = false;
        if (remainingText <= 0) {
          truncated = true;
          break;
        }
        const text = value.slice(0, Math.min(remainingText, 40_000));
        truncated ||= text.length < value.length;
        remainingText -= text.length;
        messages.unshift({ role, text, index: 0 });
      }
      messages.forEach((message, index) => {
        message.index = index;
      });
      for (const raw of turnPage.data) {
        const source = object(raw);
        if (typeof source.id !== 'string' || omitted.has(source.id)) continue;
        const turn = turns.get(source.id) ?? new CodexPresentation(threadId, source.id);
        activities.push(
          ...turn.turn(codexObservedTurnStatus(source), truncated ? 'partial' : 'current')
        );
      }
      return {
        state: 'ready',
        observation: {
          mode: 'snapshot',
          state: truncated ? 'partial' : 'current',
          refreshAfterMs: turnPage.data.some((raw) =>
            ['inProgress', 'unknown'].includes(codexObservedTurnStatus(object(raw)))
          )
            ? 2000
            : 5000
        },
        messages,
        ...(activities.length && fullyStructured ? { activities } : {}),
        truncated
      };
    } finally {
      this.active.delete(rpc);
      await rpc.close();
    }
  }

  async read(): Promise<ExternalAgentLibrary> {
    const rpc = await this.open();
    try {
      const initialized = await rpc.request('initialize', {
        clientInfo: { name: 'keeco_catalog', version: '1' },
        capabilities: { experimentalApi: true }
      });
      rpc.notify('initialized');
      const page = async (method: string, params: RpcObject) => {
        const rows: RpcObject[] = [];
        const cursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const response = await rpc.request(method, {
            ...params,
            limit: Math.min(100, LIMIT - rows.length),
            ...(cursor ? { cursor } : {})
          });
          if (!Array.isArray(response.data)) throw new Error('native_catalog_invalid_response');
          rows.push(...response.data.slice(0, LIMIT - rows.length).map(object));
          if (
            response.nextCursor !== undefined &&
            response.nextCursor !== null &&
            typeof response.nextCursor !== 'string'
          )
            throw new Error('native_catalog_invalid_cursor');
          cursor =
            typeof response.nextCursor === 'string' && response.nextCursor
              ? response.nextCursor
              : undefined;
          if (cursor && cursors.has(cursor)) throw new Error('native_catalog_repeated_cursor');
          if (cursor) cursors.add(cursor);
        } while (cursor && rows.length < LIMIT);
        return { rows, truncated: !!cursor };
      };
      // A failure is visible, never silently replaced by a private database reader.
      const projects = await page('project/list', {});
      const threads = await page('thread/list', {
        archived: false,
        sortKey: 'updated_at',
        modelProviders: [],
        useStateDbOnly: true,
        sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown']
      });
      const paths = new Map<string, { path: string; name: string }>();
      for (const project of projects.rows) {
        for (const root of Array.isArray(project.roots) ? project.roots : []) {
          const path = pathOf(object(root).path);
          if (path)
            paths.set(path, { path, name: display(project.name, 120) || basename(path) || path });
        }
      }
      const sessions: ExternalAgentLibrary['sessions'] = [];
      for (const thread of threads.rows) {
        const externalRef = display(thread.id, 256);
        if (!externalRef || thread.ephemeral === true) continue;
        const path = pathOf(thread.cwd);
        if (path && !paths.has(path)) paths.set(path, { path, name: basename(path) || path });
        const updated = typeof thread.updatedAt === 'number' ? thread.updatedAt * 1000 : NaN;
        sessions.push({
          externalRef,
          title:
            display(thread.name) ||
            display(thread.preview) ||
            `未命名会话 · ${externalRef.slice(0, 8)}`,
          projectPath: path,
          updatedAt:
            Number.isFinite(updated) && updated > 0 && updated <= 8.64e15
              ? new Date(updated).toISOString()
              : null
        });
      }
      return {
        provider: 'codex',
        state: 'ready',
        source: 'native-protocol',
        readOnly: true,
        canResume: false,
        protocol: {
          name: 'codex-app-server',
          version: display(initialized.userAgent, 160),
          verifiedMethods: ['project/list', 'thread/list']
        },
        truncated: projects.truncated || threads.truncated,
        projects: [...paths.values()],
        sessions
      };
    } finally {
      this.active.delete(rpc);
      await rpc.close();
    }
  }
}

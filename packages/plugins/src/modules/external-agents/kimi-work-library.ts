import { execFile } from 'node:child_process';
import { access, readFile, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative } from 'node:path';
import { userInfo } from 'node:os';
import { promisify } from 'node:util';
import type { ExternalAgentLibrary, NativeAgentHistory } from '@keeco/contracts';
import { record } from './desktop-rpc.js';
import { NativeHistoryCollector, nativeMessageText } from './native-history.js';

declare module '@keeco/cordis' {
  interface Context {
    kimiWorkLibrary: Pick<KimiWorkNativeLibrary, 'read' | 'history'>;
  }
}

const execute = promisify(execFile);
const LIMIT = 500;
export const kimiWorkShare = (home: string) =>
  join(home, 'Library/Application Support/kimi-desktop/daimon-share');

/** Native inspect CLI resolves provenance; only its selected wire transcript is read.
 * Never starts the daemon, a prompt, a configured tool or a background channel. */
export class KimiWorkNativeLibrary {
  private readonly signal = new AbortController();
  constructor(
    private readonly home = userInfo().homedir,
    private readonly applications = '/Applications'
  ) {}
  async close() {
    this.signal.abort();
  }
  private async inspect(args: string[]) {
    this.signal.signal.throwIfAborted();
    const share = kimiWorkShare(this.home);
    const config = join(share, 'daimon/config.json');
    const cli = join(
      this.applications,
      'Kimi.app/Contents/Resources/resources/daimon-bundle/app/daimon/dist/src/runner/cli.js'
    );
    await access(config);
    await access(cli);
    const result = await execute(
      process.execPath,
      [cli, '--config', config, 'inspect', 'session', ...args, '--json'],
      {
        env: { HOME: this.home, PATH: process.env.PATH, KIMI_SHARE_DIR: share },
        timeout: 15_000,
        maxBuffer: 16 * 1024 * 1024,
        signal: this.signal.signal
      }
    );
    const value = record(JSON.parse(result.stdout));
    if (value.status !== 'ok') throw new Error('native_catalog_unavailable');
    return value;
  }
  async read(): Promise<ExternalAgentLibrary> {
    const base: ExternalAgentLibrary = {
      provider: 'kimi-work',
      state: 'unavailable',
      source: 'native-protocol',
      readOnly: true,
      canResume: false,
      truncated: false,
      sessions: [],
      projects: []
    };
    try {
      const value = await this.inspect(['list', '--limit', String(LIMIT)]);
      if (!Array.isArray(value.sessions)) throw new Error('native_catalog_invalid_response');
      const refs = new Set<string>(),
        paths = new Set<string>();
      for (const raw of value.sessions.slice(0, LIMIT)) {
        const row = record(raw),
          conversation = record(row.conversation);
        const ref = conversation.conversationKey;
        if (typeof ref !== 'string' || !ref || ref.length > 4096 || refs.has(ref)) continue;
        refs.add(ref);
        const cwd = conversation.workspacePath;
        const path =
          typeof cwd === 'string' &&
          cwd.length <= 4096 &&
          isAbsolute(cwd) &&
          ![...cwd].some((character) => character.charCodeAt(0) < 32)
            ? cwd
            : null;
        if (path) paths.add(path);
        const title =
          conversation.titleStatus === 'generated'
            ? conversation.title
            : conversation.firstUserText;
        const updated = Date.parse(String(row.effectiveUpdatedAt ?? ''));
        base.sessions.push({
          externalRef: ref,
          projectPath: path,
          title:
            typeof title === 'string' && title.trim()
              ? [...title.slice(0, 300)]
                  .map((character) => (character.charCodeAt(0) < 32 ? ' ' : character))
                  .join('')
              : '未命名会话',
          updatedAt: Number.isFinite(updated) ? new Date(updated).toISOString() : null
        });
      }
      return {
        ...base,
        state: 'ready',
        truncated: Number(record(value.resolution).matchedSessionCount) > base.sessions.length,
        projects: [...paths].map((path) => ({ path, name: basename(path) || path })),
        protocol: {
          name: 'kimi-daimon-inspect',
          version: 'unversioned',
          verifiedMethods: ['inspect session list']
        }
      };
    } catch (error) {
      return {
        ...base,
        sessions: [],
        state: record(error).code === 'ENOENT' ? 'not-found' : 'unavailable'
      };
    }
  }
  async history(ref: string): Promise<NativeAgentHistory> {
    const list = await this.inspect(['list', '--limit', String(LIMIT)]);
    const source = (Array.isArray(list.sessions) ? list.sessions.map(record) : []).find(
      (row) => record(row.conversation).conversationKey === ref
    );
    if (!source || typeof source.kernelSessionId !== 'string')
      throw new Error('native_session_not_found');
    if (typeof source.recordsPath !== 'string') throw new Error('native_session_not_found');
    // Inspect exposes an explicit transcript reference. It must remain inside
    // this app's session owner, including after symlink resolution.
    const root = await realpath(
      join(kimiWorkShare(this.home), 'daimon/runtime/kimi-code/home/sessions')
    );
    const path = await realpath(source.recordsPath);
    const child = relative(root, path);
    if (!child || child.startsWith('..') || isAbsolute(child) || basename(path) !== 'wire.jsonl')
      throw new Error('native_history_reference_invalid');
    const file = await stat(path);
    if (!file.isFile() || file.size > 32 * 1024 * 1024) throw new Error('native_history_too_large');
    return kimiWorkTranscript(await readFile(path, 'utf8'));
  }
}

/** Wire 1.4 contains runtime prompts, tools and reasoning too; expose only authored text. */
export function kimiWorkTranscript(wire: string): NativeAgentHistory {
  const history = new NativeHistoryCollector();
  const lines = wire.split('\n').filter((line) => line.trim());
  const metadata = record(JSON.parse(lines[0] ?? '{}'));
  if (metadata.type !== 'metadata' || metadata.protocol_version !== '1.4')
    return { state: 'unsupported', messages: [], truncated: false };
  let answer = '';
  const seen = new Set<string>();
  const flush = () => {
    if (answer) history.add('agent', answer);
    answer = '';
  };
  for (const line of lines) {
    const event = record(JSON.parse(line));
    if (event.type === 'context.append_loop_event') {
      const item = record(event.event);
      if (typeof item.uuid !== 'string' || seen.has(item.uuid)) continue;
      seen.add(item.uuid);
      if (item.type === 'step.begin') flush();
      const part = record(item.part);
      if (item.type === 'content.part' && part.type === 'text' && typeof part.text === 'string')
        answer += part.text;
      continue;
    }
    if (event.type !== 'context.append_message') continue;
    const message = record(event.message);
    if (message.role === 'user' && record(message.origin).kind === 'user') {
      flush();
      history.add('input', nativeMessageText(message.content));
    }
  }
  flush();
  return history.result();
}

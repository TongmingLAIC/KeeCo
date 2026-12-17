import { randomBytes } from 'node:crypto';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { spawnProtocolProcess } from '@keeco/agent-runtime';
import { desktopAgentInstallation } from './desktop-connection.js';
import { DesktopExternalAgentLibrary } from './library.js';
import { workbuddyHttp } from './workbuddy-http.js';
import { DesktopAgentRpc, record } from './desktop-rpc.js';
import { NativeHistoryCollector } from './native-history.js';

/** Read history through the native ACP server with no model or file operations. */
export class WorkBuddyNativeLibrary {
  private readonly catalog = new DesktopExternalAgentLibrary(undefined, {}, ['workbuddy']);
  private readonly abort = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  read() {
    return this.catalog.read('workbuddy');
  }
  async close() {
    this.abort.abort();
    await this.catalog.close();
    await Promise.allSettled(this.pending);
  }
  history(ref: string) {
    const job = this.load(ref);
    this.pending.add(job);
    void job.finally(() => this.pending.delete(job)).catch(() => {});
    return job;
  }
  private async load(ref: string) {
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(60_000)]);
    signal.throwIfAborted();
    const source = (await this.read()).sessions.find((row) => row.externalRef === ref);
    if (!source?.projectPath) throw new Error('native_session_not_found');
    const installed = await desktopAgentInstallation('workbuddy');
    if (!installed.verified) throw new Error('native_workbuddy_version_unsupported');
    if (!installed.resourceRoot) throw new Error('native_workbuddy_resource_root_missing');
    const resourceRoot: string = installed.resourceRoot;
    const home = userInfo().homedir;
    const password = randomBytes(32).toString('hex');
    const owner = spawnProtocolProcess({
      command: join(resourceRoot, '../MacOS/Electron'),
      args: [
        join(resourceRoot, 'app.asar/cli/bin/codebuddy'),
        '--serve',
        '--acp',
        '--acp-transport',
        'streamable-http',
        '--host',
        '127.0.0.1',
        '--tools',
        '',
        '--strict-mcp-config',
        '--mcp-config',
        '{"mcpServers":{}}',
        '--settings',
        '{"disableAllHooks":true,"hooks":{},"disableWorkflows":true}'
      ],
      cwd: source.projectPath,
      env: {
        HOME: home,
        PATH: process.env.PATH,
        ELECTRON_RUN_AS_NODE: '1',
        CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1',
        CODEBUDDY_CONFIG_DIR: join(home, '.workbuddy'),
        WORKBUDDY_CONFIG_DIR: join(home, '.workbuddy'),
        CODEBUDDY_GATEWAY_AUTH: 'password',
        CODEBUDDY_GATEWAY_PASSWORD: password,
        DISABLE_TELEMETRY: '1',
        CODEBUDDY_DISABLE_PLUGIN_INSTALLS: '1',
        CODEBUDDY_DISABLE_EXTENDED_PLUGIN_HOOKS: '1',
        CODEBUDDY_CODE_DISABLE_AUTO_MEMORY: '1',
        CODEBUDDY_DISABLE_WORKFLOWS: '1'
      }
    });
    let transport: Awaited<ReturnType<typeof workbuddyHttp>> | undefined;
    let rpc: DesktopAgentRpc | undefined;
    try {
      const endpoint = await new Promise<string>((resolve, reject) => {
        let output = '';
        const stop = () => {
          cleanup();
          reject(new Error('native_history_startup_failed'));
        };
        const accept = (chunk: Buffer) => {
          output = (output + chunk.toString()).slice(-16_384);
          const match = output.match(/Endpoint\s+(http:\/\/127\.0\.0\.1:\d+)/);
          if (match) {
            cleanup();
            resolve(match[1]!);
          }
        };
        const cleanup = () => {
          signal.removeEventListener('abort', stop);
          owner.child.removeListener('close', stop);
          owner.child.removeListener('error', stop);
          owner.child.stdout.removeListener('data', accept);
          owner.child.stdout.resume();
          owner.child.stderr.resume();
        };
        signal.addEventListener('abort', stop, { once: true });
        owner.child.once('close', stop);
        owner.child.once('error', stop);
        owner.child.stdout.on('data', accept);
        owner.child.stderr.resume();
        if (signal.aborted) stop();
      });
      transport = await workbuddyHttp(`${endpoint}/api/v1/acp`, signal, password);
      rpc = new DesktopAgentRpc(transport, true, (method) =>
        method === 'session/request_permission' ? { outcome: { outcome: 'cancelled' } } : undefined
      );
      const history = new NativeHistoryCollector();
      let finishReplay!: () => void;
      const replay = new Promise<void>((resolve) => {
        finishReplay = resolve;
      });
      rpc.notifications.add((method, params) => {
        if (method !== 'session/update' || params.sessionId !== ref) return;
        const update = record(params.update);
        history.acp(update);
        if (record(update._meta)['codebuddy.ai/historyReplay'] === 'end') finishReplay();
      });
      const init = record(
        await rpc.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'KeeCo', version: '1' }
        })
      );
      if (init.protocolVersion !== 1 || record(init.agentCapabilities).loadSession !== true)
        return { state: 'unsupported' as const, messages: [], truncated: false };
      await rpc.request(
        'session/load',
        { sessionId: ref, cwd: source.projectPath, mcpServers: [] },
        30_000
      );
      // The RPC response and replay notifications travel on separate HTTP
      // streams. Wait for the native end marker before closing the reader.
      await new Promise<void>((resolve, reject) => {
        const stop = () => {
          cleanup();
          reject(new Error('native_history_replay_incomplete'));
        };
        const timer = setTimeout(stop, 5000);
        const cleanup = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', stop);
        };
        signal.addEventListener('abort', stop, { once: true });
        void replay.then(() => {
          cleanup();
          resolve();
        });
        if (signal.aborted) stop();
      });
      return history.result();
    } finally {
      rpc?.fail();
      transport?.close();
      await owner.close().then((result) => {
        if (!result.released) throw new Error('external_agent_cleanup_unconfirmed');
      });
    }
  }
}

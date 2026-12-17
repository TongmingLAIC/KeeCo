import { userInfo } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import type { ExternalAgentLibrary } from '@keeco/contracts';
import { desktopAgentInstallation } from './desktop-connection.js';
import { AgentRpc, object } from './rpc.js';
// eslint-disable-next-line no-control-regex -- Reject malformed native paths before associating resources.
const PATH_CONTROL = /[\u0000-\u001f]/;

/** ZCode's native protocol supplies its session inventory without an inference request. */
export class ZCodeNativeLibrary {
  private closed = false;
  private readonly active = new Set<AgentRpc>();
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.active].map((rpc) => rpc.close()));
  }
  async read(): Promise<ExternalAgentLibrary> {
    const installed = await desktopAgentInstallation('zcode');
    if (!installed.verified) throw new Error('native_zcode_version_unsupported');
    if (!installed.resourceRoot) throw new Error('native_zcode_resource_root_missing');
    const resourceRoot: string = installed.resourceRoot;
    if (this.closed) throw new Error('native_catalog_plugin_closed');
    const home = userInfo().homedir;
    const rpc = new AgentRpc(
      {
        command: process.execPath,
        args: [join(resourceRoot, 'glm/zcode.cjs'), 'app-server', '--stdio'],
        cwd: home,
        env: {
          HOME: home,
          PATH: process.env.PATH,
          ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: join(
            resourceRoot,
            'config/provider/zcode-builtin.json'
          ),
          ZCODE_MODEL_TELEMETRY_ENABLED: '0'
        }
      },
      20_000
    );
    this.active.add(rpc);
    try {
      await rpc.request('runtime/capabilities', {});
      const page = await rpc.request('session/list', { limit: 501 });
      if (!Array.isArray(page.sessions)) throw new Error('native_catalog_invalid_response');
      const projects = new Map<string, { path: string; name: string }>();
      const sessions: ExternalAgentLibrary['sessions'] = [];
      for (const entry of page.sessions.slice(0, 500)) {
        const session = object(entry);
        if (
          typeof session.sessionId !== 'string' ||
          !session.sessionId ||
          session.sessionId.length > 256
        )
          continue;
        const workspace = object(session.workspace ?? {});
        const path =
          typeof workspace.workspacePath === 'string' &&
          workspace.workspacePath.length <= 4096 &&
          isAbsolute(workspace.workspacePath) &&
          !PATH_CONTROL.test(workspace.workspacePath)
            ? workspace.workspacePath
            : null;
        if (path && !projects.has(path)) projects.set(path, { path, name: basename(path) || path });
        const updated = typeof session.updatedAt === 'number' ? session.updatedAt : NaN;
        sessions.push({
          externalRef: session.sessionId,
          title:
            typeof session.title === 'string' && session.title.trim()
              ? session.title.slice(0, 300)
              : `未命名会话 · ${session.sessionId.slice(0, 8)}`,
          projectPath: path,
          updatedAt:
            Number.isFinite(updated) && updated > 0 && updated <= 8.64e15
              ? new Date(updated).toISOString()
              : null
        });
      }
      return {
        provider: 'zcode',
        state: 'ready',
        source: 'native-protocol',
        readOnly: true,
        canResume: false,
        protocol: {
          name: 'zcode-app-server',
          version: installed.version ?? '',
          verifiedMethods: ['runtime/capabilities', 'session/list']
        },
        truncated: page.sessions.length > 500,
        projects: [...projects.values()],
        sessions
      };
    } finally {
      this.active.delete(rpc);
      await rpc.close();
    }
  }
}

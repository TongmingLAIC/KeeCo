import { createNativeAcpHost } from './native-acp.js';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DEFAULT_MAX_TOKENS } from '@keeco/contracts/language-protocol';
import {
  IsolatedStdioHost,
  STDIO_PROFILE_ID,
  STDIO_PROFILE_VERSION,
  type OwnedStdioProcess,
  type IsolatedStdioHostOptions
} from '@keeco/agent-runtime';
import { DesktopAgentRpc } from './desktop-rpc.js';
import { createWorkbuddyNativeHost } from './workbuddy-native.js';
import {
  desktopProtocol,
  type DesktopProvider,
  type DesktopPermissionRequest
} from './desktop-protocols.js';

export interface DesktopHostInput {
  onActivity?: (event: import('./agent-presentation.js').PresentationEvent) => void;
  modelRelay?: Awaited<ReturnType<typeof import('./model-relay.js').externalModelRelay>>;
  /** Authoritative catalog reference; never accepted from tool arguments. */
  nativeSessionRef?: string;
  nativeConfiguration?: boolean;
  nativeAcp?: import('./native-acp-config.js').NativeAcpLaunch;
  fileIO?: {
    read(path: string, line?: unknown, limit?: unknown): Promise<string>;
    write(path: string, content: string): Promise<void>;
  };
  protectProject?: boolean;
  provider: DesktopProvider;
  executable: string;
  executableSha256: string;
  entrypoint: string;
  resourceRoot: string;
  home: string;
  cwd: string;
  model: string;
  apiCredentials?: { baseUrl: string; apiKey: string };
  scope: { tenantId: string; workspaceId: string; ownerId: string; connectionId: string };
  timeoutMs: number;
  signal: AbortSignal;
  writable?: boolean;
  requestPermission?: (request: DesktopPermissionRequest) => Promise<boolean>;
}
export async function createDesktopAgentHost(
  input: DesktopHostInput,
  diagnostics?: IsolatedStdioHostOptions
) {
  if (input.nativeAcp) return createNativeAcpHost(input);
  if (input.nativeConfiguration) return createWorkbuddyNativeHost(input);
  if (!input.apiCredentials) throw new Error('external_agent_model_configuration_required');
  const host = new IsolatedStdioHost(diagnostics);
  if (!host.capabilities.osIsolation) throw new Error('external_agent_isolation_unavailable');
  const env: Record<string, string> = {
    XDG_CONFIG_HOME: join(input.home, 'config'),
    XDG_DATA_HOME: join(input.home, 'data'),
    XDG_CACHE_HOME: join(input.home, 'cache')
  };
  let args: string[];
  let port: number | undefined;
  const modelUrl = 'http://keeco-model.invalid/v1';
  await mkdir(input.home, { recursive: true, mode: 0o700 });
  if (input.provider === 'zcode') {
    // Public placeholder only. Actual credentials are injected by the host's
    // authenticated, per-launch model relay; never persisted by the peer.
    const path = join(input.home, 'providers.json');
    await writeFile(
      path,
      JSON.stringify({
        schemaVersion: 1,
        config: {
          providerConfigRules: {
            providerRules: [
              {
                providerId: 'keeco',
                config: {
                  group: 'standard-personal',
                  access: { type: 'api-key', apiKey: 'host-managed' },
                  api: { type: 'openai-chat-completions', baseUrl: modelUrl },
                  personalModelIds: [input.model]
                }
              }
            ]
          },
          modelConfigRules: {
            providerModelRules: [
              {
                providerId: 'keeco',
                modelId: input.model,
                config: {
                  properties: { supportsToolCall: true },
                  optionSpecs: { reasoningLevel: { values: ['disabled'], map: '{}' } }
                }
              }
            ],
            manualProviderModelRules: []
          },
          defaultModelSelection: {
            providerId: 'keeco',
            modelId: input.model,
            options: { reasoningLevel: 'disabled' }
          }
        }
      }),
      { mode: 0o600 }
    );
    Object.assign(env, {
      NODE_USE_ENV_PROXY: '1',
      ZCODE_DATA_BASE_DIR: input.home,
      ZCODE_MODEL_TELEMETRY_ENABLED: '0',
      ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: join(
        input.resourceRoot,
        'config/provider/zcode-builtin.json'
      ),
      ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: path,
      ZCODE_MODEL_RETRY_MAX_RETRIES: '0'
    });
    args = [input.entrypoint, 'app-server', '--stdio'];
  } else {
    const lease = createServer();
    port = await new Promise<number>((resolve, reject) => {
      lease.once('error', reject);
      lease.listen(0, '127.0.0.1', () => {
        const address = lease.address();
        if (address && typeof address !== 'string') resolve(address.port);
        else reject(new Error('external_agent_port_unavailable'));
      });
    });
    await new Promise<void>((resolve) => lease.close(() => resolve()));
    Object.assign(env, {
      ELECTRON_RUN_AS_NODE: '1',
      CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1',
      CODEBUDDY_CONFIG_DIR: input.home,
      WORKBUDDY_CONFIG_DIR: input.home,
      CODEBUDDY_API_KEY: 'host-managed',
      CODEBUDDY_BASE_URL: modelUrl,
      CODEBUDDY_GATEWAY_AUTH: 'password',
      CODEBUDDY_GATEWAY_PASSWORD: randomBytes(32).toString('hex'),
      DISABLE_TELEMETRY: '1',
      CODEBUDDY_CODE_ENABLE_TELEMETRY: '0',
      CODEBUDDY_DISABLE_PLUGIN_INSTALLS: '1',
      CODEBUDDY_DISABLE_EXTENDED_PLUGIN_HOOKS: '1',
      CODEBUDDY_CODE_DISABLE_AUTO_MEMORY: '1',
      CODEBUDDY_DISABLE_WORKFLOWS: '1'
    });
    await writeFile(
      join(input.home, 'models.json'),
      JSON.stringify({
        models: [
          {
            id: input.model,
            name: input.model,
            url: `${modelUrl}/chat/completions`,
            apiKey: 'host-managed',
            supportsToolCall: true,
            maxInputTokens: 128000,
            maxOutputTokens: DEFAULT_MAX_TOKENS
          }
        ],
        availableModels: [input.model]
      }),
      { mode: 0o600 }
    );
    await writeFile(
      join(input.home, 'settings.json'),
      JSON.stringify({
        model: input.model,
        permissions: input.writable
          ? { ask: ['Write', 'Edit'], deny: ['Bash', 'Agent', 'Task', 'NotebookEdit'] }
          : { deny: ['*'] },
        hooks: {},
        enabledPlugins: {},
        disableWorkflows: true
      }),
      { mode: 0o600 }
    );
    args = [
      input.entrypoint,
      '-p',
      '--a2a',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--model',
      input.model,
      '--permission-mode',
      input.writable ? 'default' : 'dontAsk',
      '--tools',
      input.writable ? 'Read,Glob,Grep,TodoWrite,Write,Edit' : 'Read,Glob,Grep,TodoWrite',
      '--strict-mcp-config',
      '--mcp-config',
      '{"mcpServers":{}}',
      '--port',
      String(port),
      '--host',
      '127.0.0.1'
    ];
  }
  let child: OwnedStdioProcess | undefined;
  let rpc: DesktopAgentRpc | undefined;
  try {
    child = await host.spawn({
      executable: input.executable,
      executableSha256: input.executableSha256,
      args,
      allowedEnv: env,
      privateUnixSockets: input.provider === 'zcode',
      modelRelay: {
        ...input.apiCredentials,
        model: input.model,
        allowedTools: [
          'Read',
          'Glob',
          'Grep',
          'TodoWrite',
          ...(input.writable ? ['Write', 'Edit'] : [])
        ]
      },
      principal: {
        tenantId: input.scope.tenantId,
        workspaceId: input.scope.workspaceId,
        subject: `user:${input.scope.ownerId}`,
        connectionId: input.scope.connectionId
      },
      workspace: {
        root: input.cwd,
        ...(input.protectProject ? { protectProject: true } : {}),
        extraWriteRoots: [input.home],
        extraReadRoots: [dirname(dirname(input.resourceRoot))]
      },
      profile: {
        id: STDIO_PROFILE_ID,
        version: STDIO_PROFILE_VERSION,
        network: { egressHosts: [new URL(input.apiCredentials.baseUrl).origin] }
      },
      ...(port
        ? {
            loopbackServicePorts: [port],
            runtimeExecutables: [
              join(
                input.resourceRoot,
                '../Frameworks/Electron Framework.framework/Electron Framework'
              )
            ]
          }
        : {}),
      signal: input.signal
    });
    rpc = new DesktopAgentRpc(child, input.provider === 'workbuddy', (method, params) => {
      if (method === 'session/requestRuntimePreferences')
        return {
          nativeSearchEnhancementsEnabled: false,
          memoryEnabled: false,
          subagentRuntimeConfigEnabled: false
        };
      if (method === 'interaction/requestPermission')
        return (
          protocol?.requestPermission?.(params) ?? {
            decision: 'deny',
            reason: 'KeeCo does not grant this operation'
          }
        );
      if (method === 'interaction/requestProviderRuntimeHeaders') return { headersApplied: false };
      return undefined;
    });
    const protocol = desktopProtocol(input.provider, rpc, input);
    return {
      protocol,
      async verify() {
        if (!port) return;
        const response = await fetch(`http://127.0.0.1:${port}/api/v1/sessions`, {
          signal: AbortSignal.timeout(3000),
          redirect: 'manual'
        });
        await response.body?.cancel();
        // The internal service must not expose an anonymous success response.
        if (![401, 403].includes(response.status))
          throw new Error('external_agent_internal_auth_required');
      },
      async close() {
        rpc!.fail();
        await host.close();
        const outcome = await child!.close();
        if (!outcome.released) throw new Error('external_agent_cleanup_unconfirmed');
      }
    };
  } catch (error) {
    rpc?.fail();
    await host.close();
    if (child && !(await child.close()).released)
      throw Object.assign(new Error('external_agent_cleanup_unconfirmed'), {
        code: 'EXTERNAL_UNKNOWN'
      });
    throw error;
  }
}
export type DesktopHostFactory = typeof createDesktopAgentHost;

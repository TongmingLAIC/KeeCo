import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, rm, realpath } from 'node:fs/promises';
import { constants, createReadStream } from 'node:fs';
import { isAbsolute, join, dirname, resolve, relative } from 'node:path';
import {
  nodeDiscoveryIo,
  nodeDiscoverySystem,
  parsePathDirectories,
  probeExecutable,
  SCAN_BUDGET_MS
} from './executable-discovery.js';
import { userInfo } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { newEntityId } from '@keeco/ids';
import { nativeDesktopProfile, workspaceFilesFromGrant } from '@keeco/agent-runtime';
import { approvedWorkspaceFileIO } from './approved-files.js';
import { workspaceMcp } from './workspace-mcp.js';
import { externalMemoryInstructions, type ExternalAgentMemoryFactory } from './memory-port.js';
import type { ExternalFileApprover } from './file-permission.js';
import type { ProjectAccess } from './project-grants.js';
import { AgentRpc, object, textField, type RpcObject } from './rpc.js';
import type { ExternalAgentStore, ExternalCall } from './store.js';
import type { StoredExternalActivity } from './store.js';
import { CodexPresentation } from './codex-presentation.js';
import { ActivityPublisher } from './activity-publisher.js';

export const CODEX_PLUGIN_VERSION = '0.1.0';
export const CODEX_RUN_CAPABILITY = 'external.codex.run';
export const CODEX_STATUS_CAPABILITY = 'external.codex.status';
export const CODEX_RECONCILE_CAPABILITY = 'external.codex.reconcile';
export interface CodexConnectionConfig {
  executable: string;
  nativeConfiguration?: boolean;
  home: string;
  workspaceRoot: string;
  model?: string | undefined;
  credentialStore?: 'keyring';
  apiCredentials?: { apiKey: string; baseUrl: string };
  /** Script entry parsed from an npm-style shim; detection evidence, never executed here. */
  resolvedTarget?: string | undefined;
  writable: boolean;
  timeoutMs: number;
}
export interface CodexInvocation {
  memory?: ExternalAgentMemoryFactory;
  present?(activity: StoredExternalActivity): Promise<void>;
  nativeSessionRef?: string;
  project?: ProjectAccess;
  approveFile?: ExternalFileApprover;
  executionScope?: { tenantId: string; workspaceId: string };
  ownerId: string;
  sessionId: string;
  runId: string;
  callId: string;
  prompt: string;
  /** Revalidates the same sealed Run, session and account capability. */
  authorize(): Promise<void>;
  signal: AbortSignal;
}
export interface CodexRpc {
  request(method: string, params: RpcObject): Promise<RpcObject>;
  notify(method: string, params?: RpcObject): void;
  subscribe(listener: (method: string, params: RpcObject) => void): () => void;
  onFailure(listener: (error: Error) => void): () => void;
  close(): Promise<void>;
}
/** Account inspection is read-only; tolerate native startup readiness races. */
export async function readCodexAccount(
  rpc: Pick<CodexRpc, 'request'>,
  signal?: AbortSignal
): Promise<RpcObject> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await rpc.request('account/read', { refreshToken: false });
    } catch (error) {
      if (attempt >= 2) throw error;
      await delay(250 * (attempt + 1), undefined, { signal });
    }
  }
}
export type CodexRpcFactory = (input: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}) => CodexRpc;

export async function discoverCodexExecutable(searchPath = ''): Promise<string | null> {
  const found = await probeCodex(searchPath);
  if (!found.found || !found.executable) return null;
  try {
    return await realpath(found.executable);
  } catch {
    // A candidate found by the initial probe can disappear before realpath.
    return null;
  }
}

/** Read-only probe (PATH + PATHEXT + package-manager conventions + locator). */
async function probeCodex(searchPath = '') {
  const system = nodeDiscoverySystem();
  return probeExecutable(
    {
      name: 'codex',
      directories: parsePathDirectories(searchPath, system),
      ...(system.platform === 'darwin'
        ? {
            extraCandidates: [
              '/Applications/Codex.app/Contents/Resources/codex',
              '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
            ]
          }
        : {}),
      budgetMs: SCAN_BUDGET_MS
    },
    nodeDiscoveryIo(),
    system
  );
}

/** Discovery does not launch a runtime or grant an account capability. */
export async function desktopCodexConfig(
  configured: CodexConnectionConfig | null | undefined,
  dataRoot: string,
  searchPath = ''
): Promise<CodexConnectionConfig | null> {
  if (configured !== undefined) return configured;
  const found = await probeCodex(searchPath);
  if (!found.found || !found.executable) return null;
  let executable = found.executable;
  try {
    executable = await realpath(found.executable);
  } catch {
    // A candidate found by the initial probe can disappear before realpath.
  }
  return {
    executable,
    ...(found.resolvedTarget ? { resolvedTarget: found.resolvedTarget } : {}),
    home: join(dataRoot, 'external-agents', 'codex', 'profile'),
    workspaceRoot: join(dataRoot, 'external-agents', 'codex', 'workspaces'),
    writable: false,
    timeoutMs: 180_000
  };
}
const digestOf = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function executableDigest(path: string): Promise<string> {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}
const unknownOutcome = () =>
  Object.assign(new Error('external_agent_outcome_unknown'), { code: 'EXTERNAL_UNKNOWN' });
function isolatedEnvironment(home: string, source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { CODEX_HOME: home };
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'WINDIR', 'LANG'])
    if (source[key]) env[key] = source[key];
  return env;
}
export function codexLaunchArgs(
  config: Pick<CodexConnectionConfig, 'credentialStore' | 'apiCredentials'>
) {
  return [
    ...(config.credentialStore ? ['-c', 'cli_auth_credentials_store="keyring"'] : []),
    ...(config.apiCredentials
      ? [
          '-c',
          'model_provider="keeco"',
          '-c',
          'model_providers.keeco.name="KeeCo configured service"',
          '-c',
          `model_providers.keeco.base_url=${JSON.stringify(config.apiCredentials.baseUrl)}`,
          '-c',
          'model_providers.keeco.env_key="KEECO_CODEX_API_KEY"',
          '-c',
          'model_providers.keeco.wire_api="responses"'
        ]
      : []),
    'app-server',
    '--listen',
    'stdio://'
  ];
}
/** Resolve only the native auxiliary shipped in the same application bundle. */
async function nativeToolHost(executable: string): Promise<string> {
  if (!executable.includes('.app/')) throw new Error('external_agent_native_tool_host_required');
  const app = executable.slice(0, executable.indexOf('.app/') + 4);
  for (const candidate of [
    join(dirname(executable), 'codex-code-mode-host'),
    resolve(dirname(executable), '../../../bin/codex-code-mode-host')
  ]) {
    const actual = await realpath(candidate).catch(() => null);
    if (actual?.startsWith(app + '/')) {
      await access(actual, constants.X_OK);
      return actual;
    }
  }
  throw new Error('external_agent_native_tool_host_required');
}

/** Official App Server compatibility adapter; does not modify the external runtime. */
export class CodexConnection {
  private closed = false;
  private readonly jobs = new Set<Promise<unknown>>();
  private readonly stop = new AbortController();
  private readonly config: Readonly<CodexConnectionConfig>;
  private readonly environment: NodeJS.ProcessEnv;
  constructor(
    config: CodexConnectionConfig,
    private readonly store: ExternalAgentStore,
    // Cold MCP discovery can exceed the transport default before the first turn.
    private readonly factory: CodexRpcFactory = (input) => new AgentRpc(input, 30_000),
    environment: NodeJS.ProcessEnv = {}
  ) {
    for (const path of [config.executable, config.home, config.workspaceRoot])
      if (!isAbsolute(path)) throw new Error('external_agent_absolute_paths_required');
    if (
      !Number.isInteger(config.timeoutMs) ||
      config.timeoutMs < 1000 ||
      config.timeoutMs > 600_000
    )
      throw new Error('external_agent_invalid_timeout');
    this.config = Object.freeze({
      ...config,
      ...(config.apiCredentials
        ? { apiCredentials: Object.freeze({ ...config.apiCredentials }) }
        : {})
    });
    this.environment = isolatedEnvironment(config.home, {
      ...environment,
      ...(config.nativeConfiguration ? { HOME: userInfo().homedir } : {})
    });
  }

  async status(): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error('external_agent_plugin_closed');
    let installed = false;
    try {
      await access(this.config.executable, constants.X_OK);
      installed = true;
    } catch {
      /* unavailable */
    }
    return {
      provider: 'codex',
      protocol: 'codex-app-server',
      pluginVersion: CODEX_PLUGIN_VERSION,
      installed,
      runtimeSupported: installed && process.platform !== 'win32',
      ...(installed && process.platform === 'win32'
        ? { runtimeNote: '本平台暂不支持受控委托执行；请使用其他接入方式或等待平台支持。' }
        : {}),
      platform: process.platform,
      authenticated: 'not_checked',
      writable: this.config.writable,
      profileDirectory: this.config.home,
      executable: this.config.executable,
      control: 'protocol-and-configured-workspace',
      readBoundary: 'runtime-native-not-full-filesystem-isolation',
      approvals: 'privilege-escalation-denied',
      memory: 'host-approved-memory-tools-when-connected'
    };
  }

  run(input: CodexInvocation): Promise<Record<string, unknown>> {
    if (input.nativeSessionRef && (!input.project || !this.config.nativeConfiguration))
      return Promise.reject(new Error('native_session_authorization_required'));
    const job = input.nativeSessionRef
      ? this.store.coordinate(`native:codex:${input.nativeSessionRef}`, () => this.perform(input))
      : this.perform(input);
    this.jobs.add(job);
    void job.finally(() => this.jobs.delete(job)).catch(() => {});
    return job;
  }

  /** Read only the persisted thread/turn references for this account/session.
   * Never lists unrelated external history, resumes a turn or resends a prompt. */
  reconcile(input: Omit<CodexInvocation, 'prompt'>): Promise<Record<string, unknown>> {
    const signal = AbortSignal.any([
      input.signal,
      this.stop.signal,
      AbortSignal.timeout(this.config.timeoutMs)
    ]);
    const job = this.store.coordinate(`${input.ownerId}:${input.sessionId}`, async () => {
      if (this.closed) throw new Error('external_agent_plugin_closed');
      signal.throwIfAborted();
      await input.authorize();
      const pending = await this.store.uncertain(input.ownerId, input.sessionId);
      if (!pending.length) return { checked: 0, unresolved: 0 };
      const home = await realpath(this.config.home);
      const root = await realpath(this.config.workspaceRoot);
      const executable = await realpath(this.config.executable);
      const binaryDigest = await executableDigest(executable);
      const toolHostDigest = input.project
        ? await executableDigest(await nativeToolHost(executable))
        : undefined;
      const binding = digestOf({
        ...this.config,
        home,
        root,
        executable,
        binaryDigest,
        ...(toolHostDigest ? { toolHostDigest } : {}),
        version: CODEX_PLUGIN_VERSION,
        nativeSessionRef: input.nativeSessionRef ?? null,
        project: input.project ? { id: input.project.id, path: input.project.path } : null
      });
      const rpc = this.factory({
        command: executable,
        args: codexLaunchArgs(this.config),
        cwd: root,
        env: {
          ...isolatedEnvironment(home, this.environment),
          ...(this.config.apiCredentials
            ? { KEECO_CODEX_API_KEY: this.config.apiCredentials.apiKey }
            : {})
        }
      });
      let checked = 0;
      let unresolved = 0;
      try {
        await rpc.request('initialize', {
          clientInfo: { name: 'keeco', title: 'KeeCo', version: CODEX_PLUGIN_VERSION },
          capabilities: { experimentalApi: false }
        });
        rpc.notify('initialized');
        for (const call of pending) {
          signal.throwIfAborted();
          await input.authorize();
          if (call.binding !== binding || !call.threadId || !call.turnId) {
            unresolved++;
            continue;
          }
          try {
            const result = await rpc.request('thread/read', {
              threadId: call.threadId,
              includeTurns: true
            });
            const thread = object(result.thread);
            if (thread.id !== call.threadId || !Array.isArray(thread.turns)) {
              unresolved++;
              continue;
            }
            const turn = thread.turns.map(object).find((entry) => entry.id === call.turnId);
            if (!turn || !['completed', 'failed', 'interrupted'].includes(String(turn.status))) {
              unresolved++;
              continue;
            }
            await input.authorize();
            const presentation = new CodexPresentation(call.threadId, call.turnId);
            for (const activity of await this.store.activities(input.sessionId)) {
              if (activity.externalCallId === call.id)
                presentation.items.set(activity.value.itemRef, activity.value);
            }
            const changes = (Array.isArray(turn.items) ? turn.items : []).flatMap((item) =>
              presentation.item(object(item))
            );
            changes.push(
              ...presentation.finish(turn.status as 'completed' | 'failed' | 'interrupted')
            );
            for (const value of changes) {
              if (value.kind === 'input') continue;
              const saved = await this.store.saveActivity(input.sessionId, call.id, value);
              await input.present?.(saved);
            }
            await this.store.update(call.id, {
              state: turn.status as 'completed' | 'failed' | 'interrupted',
              output: presentation.output()
            });
            checked++;
          } catch {
            unresolved++;
          }
        }
        await input.authorize();
        return { checked, unresolved, provenance: 'external-agent-reported', retried: false };
      } finally {
        await rpc.close();
      }
    });
    this.jobs.add(job);
    void job.finally(() => this.jobs.delete(job)).catch(() => {});
    return job;
  }

  private async perform(input: CodexInvocation): Promise<Record<string, unknown>> {
    const revoked = new AbortController();
    if (input.project) {
      const authorize = input.authorize,
        project = input.project;
      input = {
        ...input,
        authorize: async () => {
          try {
            await authorize();
            await project.validate();
          } catch (error) {
            revoked.abort();
            throw error;
          }
        }
      };
      if (!input.executionScope || !input.approveFile) throw new Error('project_grant_unavailable');
    }
    if (this.closed) throw new Error('external_agent_plugin_closed');
    if (process.platform === 'win32')
      throw new Error(
        'external_agent_process_cleanup_unavailable: 本平台暂不支持受控委托执行；先调 external.codex.status 查看 runtimeSupported。'
      );
    const signal = AbortSignal.any([
      input.signal,
      revoked.signal,
      this.stop.signal,
      AbortSignal.timeout(this.config.timeoutMs)
    ]);
    // Account/session originate from trusted authority, never model arguments.
    const entity = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    if (
      ![input.ownerId, input.sessionId, input.runId].every((id) => entity.test(id)) ||
      !input.callId
    )
      throw new Error('external_agent_identity_required');
    if (!input.prompt.trim() || Buffer.byteLength(input.prompt) > 128 * 1024)
      throw new Error('external_agent_prompt_limit');
    signal.throwIfAborted();
    await input.authorize();
    // One peer turn per owned session. Queued calls revalidate after acquiring it.
    return this.store.coordinate(`${input.ownerId}:${input.sessionId}`, async () => {
      signal.throwIfAborted();
      await input.authorize();
      await mkdir(this.config.home, { recursive: true, mode: 0o700 });
      await mkdir(this.config.workspaceRoot, { recursive: true, mode: 0o700 });
      const home = await realpath(this.config.home);
      const root = await realpath(this.config.workspaceRoot);
      // Refuse the user's normal Codex home: no existing credentials or private
      // transcripts are imported. The official login command owns this profile.
      const ordinaryHome = await realpath(join(userInfo().homedir, '.codex')).catch(() =>
        join(userInfo().homedir, '.codex')
      );
      if (
        (!this.config.nativeConfiguration && home === ordinaryHome) ||
        home === root ||
        (!relative(root, home).startsWith('..') && !isAbsolute(relative(root, home)))
      )
        throw new Error('external_agent_dedicated_home_required');
      const executable = await realpath(this.config.executable);
      const binaryDigest = await executableDigest(executable);
      const toolHost = input.project ? await nativeToolHost(executable) : undefined;
      const toolHostDigest = toolHost ? await executableDigest(toolHost) : undefined;
      const binding = digestOf({
        ...this.config,
        home,
        root,
        executable,
        binaryDigest,
        ...(toolHostDigest ? { toolHostDigest } : {}),
        version: CODEX_PLUGIN_VERSION,
        nativeSessionRef: input.nativeSessionRef ?? null,
        project: input.project ? { id: input.project.id, path: input.project.path } : null
      });
      const digest = digestOf({ binding, prompt: input.prompt });
      const prior = await this.store.find(input.runId, input.callId);
      if (prior) {
        if (
          prior.ownerId !== input.ownerId ||
          prior.sessionId !== input.sessionId ||
          prior.digest !== digest
        )
          throw new Error('external_agent_call_conflict');
        if (prior.state !== 'completed') throw unknownOutcome();
        return this.result(prior, true, input.project?.path);
      }
      if ((await this.store.uncertain(input.ownerId, input.sessionId)).length)
        throw unknownOutcome();
      const call: ExternalCall = {
        id: newEntityId(),
        ownerId: input.ownerId,
        sessionId: input.sessionId,
        runId: input.runId,
        callId: input.callId,
        digest,
        binding,
        state: 'prepared',
        threadId: null,
        turnId: null,
        output: null
      };
      await this.store.insert(call);
      let rpc: CodexRpc | undefined;
      let dispatched = false;
      let terminal = false;
      let stage = 'prepare';
      let executionHome: string | undefined;
      let files: ReturnType<typeof workspaceFilesFromGrant> | undefined;
      let mcp: Awaited<ReturnType<typeof workspaceMcp>> | undefined;
      try {
        const cwd = input.project?.path ?? join(root, input.ownerId, input.sessionId);
        await mkdir(cwd, { recursive: true, mode: 0o700 });
        const actualCwd = await realpath(cwd);
        if (actualCwd !== cwd) throw new Error('external_agent_workspace_symlink_refused');
        signal.throwIfAborted();
        await input.authorize();
        let launch = { command: executable, args: codexLaunchArgs(this.config) };
        if (input.project) {
          executionHome = await realpath(await mkdtemp(join(root, 'native-')));
          const sandbox = await nativeDesktopProfile({
            directory: executionHome,
            project: cwd,
            executable,
            runtimeExecutable: toolHost!,
            allowRuntimeChildren: true,
            readRoots: [executable, toolHost!],
            stateRoots: [home],
            socketRoot: executionHome
          });
          launch = { command: sandbox.command, args: [...sandbox.args, ...launch.args] };
          files = workspaceFilesFromGrant({
            sessionId: input.sessionId,
            turnId: call.id,
            principal: { ...input.executionScope!, subject: `user:${input.ownerId}` },
            workspaceRoot: cwd,
            allow: ['read', 'write'],
            maxReadBytes: 65536,
            maxWriteBytes: 65536
          });
          const original = input.authorize;
          mcp = await workspaceMcp(
            approvedWorkspaceFileIO(
              {
                ...input,
                provider: 'codex',
                writable: true,
                authorize: async () => {
                  if (!dispatched || terminal) throw new Error('external_agent_not_running');
                  await original();
                }
              },
              cwd,
              call,
              signal,
              files
            ),
            signal,
            input.memory?.(call.id, signal)
          );
        }
        if (!mcp && input.memory)
          mcp = await workspaceMcp(undefined, signal, input.memory(call.id, signal));
        // Minimal environment: host provider keys and KeeCo secrets never pass.
        stage = 'launch';
        rpc = this.factory({
          ...launch,
          cwd,
          env: {
            ...isolatedEnvironment(home, this.environment),
            ...(mcp ? { KEECO_WORKSPACE_TOKEN: mcp.secret, TMPDIR: executionHome } : {}),
            ...(this.config.apiCredentials
              ? { KEECO_CODEX_API_KEY: this.config.apiCredentials.apiKey }
              : {})
          }
        });
        stage = 'initialize';
        await rpc.request('initialize', {
          clientInfo: { name: 'keeco', title: 'KeeCo', version: CODEX_PLUGIN_VERSION },
          capabilities: { experimentalApi: false }
        });
        rpc.notify('initialized');
        stage = 'account';
        const account = await readCodexAccount(rpc, signal);
        if (!account.account && account.requiresOpenaiAuth !== false && !this.config.apiCredentials)
          throw new Error('external_agent_login_required');
        const threadId =
          input.nativeSessionRef ??
          (await this.store.thread(input.ownerId, input.sessionId, binding));
        stage = 'history';
        if (input.nativeSessionRef) {
          const native = object(
            (await rpc.request('thread/read', { threadId, includeTurns: false })).thread
          );
          if (native.cwd !== cwd) throw new Error('native_session_project_changed');
        }
        const disabledServers: Record<string, false> = {};
        if (mcp) {
          // Native configuration metadata gives configured aliases, including
          // names shadowed by plugin discovery. Never read/copy credential fields.
          const effective = await rpc.request('config/read', { cwd, includeLayers: false });
          const aliases = Object.keys(object(object(effective.config).mcp_servers ?? {}));
          if (aliases.length > 100) throw new Error('external_agent_mcp_inventory_unavailable');
          for (const name of aliases) {
            if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error('external_agent_mcp_server_name');
            if (name !== 'keeco_workspace') disabledServers[`mcp_servers.${name}.enabled`] = false;
          }
        }
        if (mcp) {
          // MCP managers are process-scoped in this App Server version. Apply the
          // same native configuration overrides at launch, before restoring a thread.
          await rpc.close();
          const flags = Object.entries({
            ...disabledServers,
            'features.plugins': false,
            'features.apps': false,
            'features.hooks': false,
            'features.shell_snapshot': false,
            ...(input.project
              ? { 'features.shell_tool': false, 'features.unified_exec': false }
              : {}),
            'mcp_servers.keeco_workspace.url': mcp.url,
            'mcp_servers.keeco_workspace.bearer_token_env_var': 'KEECO_WORKSPACE_TOKEN',
            'mcp_servers.keeco_workspace.enabled': true,
            'mcp_servers.keeco_workspace.enabled_tools': mcp.toolNames,
            // Route only these host-owned tools to KeeCo. This admits the MCP
            // request, not the write: approvedWorkspaceFileIO still waits for
            // the exact durable KeeCo decision and revalidates its directory grant.
            'mcp_servers.keeco_workspace.tools.read_file.approval_mode': 'approve',
            'mcp_servers.keeco_workspace.tools.write_file.approval_mode': 'approve',
            'mcp_servers.keeco_workspace.tools.read_memory.approval_mode': 'approve',
            'mcp_servers.keeco_workspace.tools.write_memory.approval_mode': 'approve',
            'mcp_servers.keeco_workspace.tool_timeout_sec': 180
          }).flatMap(([name, value]) => ['-c', `${name}=${JSON.stringify(value)}`]);
          const appIndex = launch.args.indexOf('app-server');
          if (appIndex < 0) throw new Error('external_agent_launch_invalid');
          rpc = this.factory({
            ...launch,
            args: [...launch.args.slice(0, appIndex), ...flags, ...launch.args.slice(appIndex)],
            cwd,
            env: {
              ...isolatedEnvironment(home, this.environment),
              KEECO_WORKSPACE_TOKEN: mcp.secret,
              TMPDIR: executionHome,
              ...(this.config.apiCredentials
                ? { KEECO_CODEX_API_KEY: this.config.apiCredentials.apiKey }
                : {})
            }
          });
          await rpc.request('initialize', {
            clientInfo: { name: 'keeco', version: CODEX_PLUGIN_VERSION },
            capabilities: { experimentalApi: false }
          });
          rpc.notify('initialized');
        }
        const params: RpcObject = {
          cwd,
          approvalPolicy: 'on-request',
          sandbox: this.config.writable && !input.project ? 'workspace-write' : 'read-only',
          config: { 'sandbox_workspace_write.network_access': false },
          ...(mcp
            ? {
                developerInstructions: [
                  input.project
                    ? 'Project files must be read and modified through keeco_workspace MCP tools. KeeCo obtains user approval for each exact write. Do not use shell, apply_patch, other MCP tools, or retry denied writes. Continue the original conversation using its existing model.'
                    : '',
                  input.memory ? externalMemoryInstructions : ''
                ]
                  .filter(Boolean)
                  .join('\n')
              }
            : {}),
          ...(this.config.model ? { model: this.config.model } : {})
        };
        stage = 'resume';
        const response = await rpc.request(
          threadId ? 'thread/resume' : 'thread/start',
          threadId
            ? { ...params, threadId, ...(input.nativeSessionRef ? { excludeTurns: true } : {}) }
            : params
        );
        // Confirm effective policy instead of assuming the server accepted it.
        const sandbox = object(response.sandbox);
        if (
          response.cwd !== cwd ||
          response.approvalPolicy !== 'on-request' ||
          sandbox.type !==
            (this.config.writable && !input.project ? 'workspaceWrite' : 'readOnly') ||
          sandbox.networkAccess !== false
        )
          throw new Error('external_agent_policy_mismatch');
        call.threadId = textField(object(response.thread).id);
        if (threadId && call.threadId !== threadId)
          throw new Error('external_agent_thread_mismatch');
        stage = 'mcp';
        if (mcp) {
          const deadline = Date.now() + 20_000;
          for (;;) {
            signal.throwIfAborted();
            const inventory = await rpc.request('mcpServerStatus/list', {
              threadId: call.threadId,
              limit: 100
            });
            if (inventory.nextCursor || !Array.isArray(inventory.data))
              throw new Error('external_agent_mcp_inventory_unavailable');
            const servers = inventory.data.map(object);
            if (
              servers.some(
                (server) =>
                  server.name !== 'keeco_workspace' &&
                  server.runtimeStatus !== 'disabled' &&
                  !(
                    (server.runtimeStatus === null ||
                      server.runtimeStatus === 'failed' ||
                      server.runtimeStatus === 'cancelled') &&
                    disabledServers[`mcp_servers.${server.name}.enabled`] === false &&
                    Object.keys(object(server.tools)).length === 0
                  )
              )
            )
              throw new Error(
                `external_agent_mcp_unmanaged_server_${servers
                  .filter((server) => server.name !== 'keeco_workspace')
                  .map(
                    (server) =>
                      `${String(server.name).replace(/[^a-z]/g, '_')}_${String(server.runtimeStatus).replace(/[^a-z]/g, '_')}_${Object.keys(object(server.tools)).length ? 'tools' : 'empty'}`
                  )
                  .join('_')}`
              );
            const server = servers.find((server) => server.name === 'keeco_workspace');
            if (!server) throw new Error('external_agent_mcp_server_missing');
            const catalog = await rpc.request('mcpServerStatus/list', {
              threadId: call.threadId,
              serverName: 'keeco_workspace',
              detail: 'toolsAndAuthOnly',
              limit: 100
            });
            const selected = Array.isArray(catalog.data)
              ? catalog.data.map(object).find((entry) => entry.name === 'keeco_workspace')
              : undefined;
            const tools = object(selected?.tools ?? {});
            const names = new Set([
              ...Object.keys(tools),
              ...Object.values(tools).map((tool) => String(object(tool).name))
            ]);
            if (
              mcp.toolNames.every(
                (name) => names.has(name) || names.has(`mcp__keeco_workspace__${name}`)
              )
            )
              break;
            if (
              ['failed', 'authenticationRequired', 'cancelled', 'disabled'].includes(
                String(server.runtimeStatus)
              )
            )
              throw new Error('external_agent_mcp_start_failed');
            if (Date.now() >= deadline)
              throw new Error(
                `external_agent_mcp_tools_unavailable_${String(server.runtimeStatus).replace(/[^a-z]/g, '_')}_${Object.keys(tools).length ? 'catalog' : 'empty'}`
              );
            await delay(100, undefined, { signal });
          }
        }
        if (object(object(response.thread).status ?? {}).type === 'active')
          throw new Error('external_agent_thread_busy');
        const turns = object(response.thread).turns;
        if (Array.isArray(turns) && turns.some((turn) => object(turn).status === 'inProgress'))
          throw new Error('external_agent_thread_busy');
        await this.store.bindThread(input.ownerId, input.sessionId, binding, call.threadId);
        await this.store.update(call.id, { threadId: call.threadId });
        signal.throwIfAborted();
        await input.authorize();
        // Persist before crossing the irreversible send boundary.
        await this.store.update(call.id, { state: 'dispatched' });
        dispatched = true;
        stage = 'turn';
        const result = await this.turn(rpc, call, input, signal, cwd);
        terminal = true;
        call.state = result.state;
        call.output = result.output;
        await this.store.update(call.id, { state: call.state, output: call.output });
        await input.authorize();
        if (call.state !== 'completed') throw new Error(`external_agent_${call.state}`);
        return this.result(call, false, input.project?.path);
      } catch (error) {
        if (!terminal)
          await this.store.update(call.id, { state: dispatched ? 'unknown' : 'failed' });
        if (dispatched && !terminal) throw unknownOutcome();
        if (input.project) {
          const code =
            error instanceof Error && /^external_agent_[a-z_]+$/.test(error.message)
              ? error.message
              : 'failed';
          // eslint-disable-next-line preserve-caught-error -- Peer diagnostics may contain private configuration; retain only the classified stage.
          throw new Error(`external_agent_codex_${stage}_${code}`);
        }
        throw error;
      } finally {
        files?.access.revoke();
        try {
          await this.closeCall(rpc, call.id);
        } finally {
          await mcp?.close();
          if (executionHome) await rm(executionHome, { recursive: true, force: true });
        }
      }
    });
  }

  private async closeCall(rpc: CodexRpc | undefined, id: string): Promise<void> {
    try {
      await rpc?.close();
    } catch {
      await this.store.update(id, { state: 'unknown' });
      throw unknownOutcome();
    }
  }

  private async turn(
    rpc: CodexRpc,
    call: ExternalCall,
    input: CodexInvocation,
    signal: AbortSignal,
    cwd: string
  ): Promise<{ state: 'completed' | 'failed' | 'interrupted'; output: string }> {
    let resolve!: (value: {
      state: 'completed' | 'failed' | 'interrupted';
      output: string;
    }) => void;
    let reject!: (error: Error) => void;
    const done = new Promise<{ state: 'completed' | 'failed' | 'interrupted'; output: string }>(
      (yes, no) => {
        resolve = yes;
        reject = no;
      }
    );
    void done.catch(() => {});
    let output = '';
    let finished = false;
    const early: [string, RpcObject][] = [];
    let presentation: CodexPresentation | undefined;
    const publisher = new ActivityPublisher(
      this.store,
      input.sessionId,
      call.id,
      input.present,
      () => reject(new Error('external_agent_presentation_failed'))
    );
    const collect = (values: import('@keeco/contracts').ExternalAgentActivity[]) => {
      // KeeCo already owns this turn's submitted input; peer echoes are not new messages.
      publisher.push(values);
    };
    const flush = () => {
      return publisher.flush();
    };
    const consume = (method: string, params: RpcObject) => {
      if (params.threadId !== call.threadId || finished) return;
      if (!call.turnId) {
        if (early.length >= 128) {
          reject(new Error('external_agent_event_limit'));
          return;
        }
        early.push([method, params]);
        return;
      }
      const turn = method === 'turn/completed' ? object(params.turn) : null;
      if ((turn?.id ?? params.turnId) !== call.turnId) return;
      presentation ??= new CodexPresentation(call.threadId!, call.turnId);
      collect(presentation.consume(method, params));
      if (turn) {
        const state = turn.status;
        if (state !== 'completed' && state !== 'failed' && state !== 'interrupted') {
          reject(new Error('external_agent_invalid_terminal'));
          return;
        }
        for (const item of Array.isArray(turn.items) ? turn.items : [])
          collect(presentation.item(object(item)));
        collect(presentation.finish(state));
        output = presentation.output();
        if (Buffer.byteLength(output) > 1024 * 1024) {
          reject(new Error('external_agent_output_limit'));
          return;
        }
        finished = true;
        resolve({ state, output });
      }
    };
    const off = rpc.subscribe((method, params) => {
      try {
        consume(method, params);
      } catch {
        reject(new Error('external_agent_invalid_event'));
      }
    });
    const offFailure = rpc.onFailure(reject);
    let cancelling = false;
    let cancelTimer: NodeJS.Timeout | undefined;
    const cancel = () => {
      if (finished || cancelling) return;
      cancelling = true;
      // An interrupt ACK is not a terminal outcome.
      cancelTimer = setTimeout(() => reject(unknownOutcome()), 3000);
      if (call.turnId)
        void rpc
          .request('turn/interrupt', { threadId: call.threadId, turnId: call.turnId })
          .catch(() => reject(unknownOutcome()));
    };
    signal.addEventListener('abort', cancel, { once: true });
    let checking = false;
    const check = setInterval(() => {
      if (checking || finished) return;
      checking = true;
      void input
        .authorize()
        .catch(cancel)
        .finally(() => {
          checking = false;
        });
    }, 1000);
    try {
      signal.throwIfAborted();
      const started = await rpc.request('turn/start', {
        threadId: call.threadId,
        input: [{ type: 'text', text: input.prompt, text_elements: [] }],
        cwd,
        approvalPolicy: 'on-request',
        sandboxPolicy:
          this.config.writable && !input.project
            ? {
                type: 'workspaceWrite',
                writableRoots: [cwd],
                networkAccess: false,
                excludeTmpdirEnvVar: true,
                excludeSlashTmp: true
              }
            : { type: 'readOnly', networkAccess: false }
      });
      call.turnId = textField(object(started.turn).id);
      await this.store.update(call.id, { turnId: call.turnId });
      for (const [method, params] of early) consume(method, params);
      if (signal.aborted || cancelling) {
        cancelling = false;
        cancel();
      }
      const result = await done;
      await flush();
      return result;
    } finally {
      clearInterval(check);
      clearTimeout(cancelTimer);
      signal.removeEventListener('abort', cancel);
      off();
      offFailure();
      if (!finished && presentation) collect(presentation.finish('unknown'));
      await publisher.close();
    }
  }

  private result(
    call: ExternalCall,
    duplicate: boolean,
    workspaceDirectory?: string
  ): Record<string, unknown> {
    return {
      provider: 'codex',
      pluginVersion: CODEX_PLUGIN_VERSION,
      externalCallId: call.id,
      state: call.state,
      output: call.output ?? '',
      workspaceDirectory:
        workspaceDirectory ?? join(this.config.workspaceRoot, call.ownerId, call.sessionId),
      duplicate,
      provenance: 'external-agent-reported',
      memoryWrite: 'not-inferred-from-agent-output'
    };
  }
  async close(): Promise<void> {
    this.closed = true;
    this.stop.abort();
    await Promise.allSettled([...this.jobs]);
  }
}

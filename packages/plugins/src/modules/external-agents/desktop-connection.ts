import {
  EXTERNAL_AGENT_GATEWAY_CONTENT_POLICY,
  EXTERNAL_AGENT_MODEL_CONTENT_POLICY
} from '@keeco/contracts';
import { currentHostPlatform } from '@keeco/connections';
import { meetsMinimumVersion } from './compatibility.js';
import { externalModelRelay, type ExternalModelAccess } from './model-relay.js';
import { approvedWorkspaceFileIO } from './approved-files.js';
import { windowsDesktopAppInstallation } from './executable-discovery.js';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, mkdir, mkdtemp, rm, realpath, readFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { userInfo } from 'node:os';
import { newEntityId } from '@keeco/ids';
import { probePlatformIsolation, workspaceFilesFromGrant } from '@keeco/agent-runtime';
import type { ExternalAgentStore, ExternalCall } from './store.js';
import { AgentPresentation } from './agent-presentation.js';
import { ActivityPublisher } from './activity-publisher.js';
import { createDesktopAgentHost, type DesktopHostFactory } from './desktop-host.js';
import type { DesktopProvider } from './desktop-protocols.js';
import type { OpenCodeInvocation } from './opencode.js';
import {
  fileSnapshot,
  prepareFilePermission,
  type ExternalFileApprover
} from './file-permission.js';
export type DesktopAgentInvocation = OpenCodeInvocation & {
  modelAccess?: (identifier: string) => Promise<ExternalModelAccess>;
  nativeSessionRef?: string;
  approveFile?: ExternalFileApprover;
  project?: import('./project-grants.js').ProjectAccess;
};
export type { ExternalFileApproval, ExternalFileApprover } from './file-permission.js';
export interface DesktopAgentConnectionConfig {
  modelSource?: 'local' | 'keeco';
  nativeConfiguration?: boolean;
  nativeAcp?: import('./native-acp-config.js').NativeAcpLaunch;
  provider: DesktopProvider;
  executable: string;
  entrypoint: string;
  resourceRoot: string;
  home: string;
  workspaceRoot: string;
  /** Validated historical directory locator; never an identity or credential. */
  profileDirectoryKey?: string;
  model?: string | undefined;
  apiCredentials?: { apiKey: string; baseUrl: string };
  writable: boolean;
  timeoutMs: number;
  egressHosts: readonly string[];
}
export async function desktopAgentInstallation(
  provider: DesktopProvider,
  applicationsRoot = '/Applications',
  options: { windowsRegistry?: boolean } = {}
) {
  const name = provider === 'zcode' ? 'ZCode' : 'WorkBuddy';
  const expected = provider === 'zcode' ? '3.15.3' : '5.8.3';
  const resourceRoot = join(applicationsRoot, `${name}.app/Contents/Resources`);
  // Windows installs register in the uninstall registry (any directory), not a
  // .app bundle; probe the installer's own record when enabled.
  if (currentHostPlatform() === 'win32' && options.windowsRegistry !== false) {
    const registered = await windowsDesktopAppInstallation(name, expected);
    if (registered) return registered;
    return { installed: false, verified: false, version: null, expected, resourceRoot };
  }
  try {
    const info = await readFile(join(resourceRoot, '../Info.plist'), 'utf8');
    const version = info.match(
      /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/
    )?.[1];
    return {
      installed: true,
      verified: meetsMinimumVersion(version, expected),
      version,
      expected,
      resourceRoot
    };
  } catch {
    return { installed: false, verified: false, resourceRoot };
  }
}
export async function desktopAgentConfig(
  provider: DesktopProvider,
  configured: DesktopAgentConnectionConfig | null | undefined,
  root: string
): Promise<DesktopAgentConnectionConfig | null> {
  if (configured !== undefined) return configured;
  if (currentHostPlatform() !== 'darwin') return null;
  const resourceRoot = `/Applications/${provider === 'zcode' ? 'ZCode' : 'WorkBuddy'}.app/Contents/Resources`;
  const executable =
    provider === 'zcode' ? process.execPath : '/Applications/WorkBuddy.app/Contents/MacOS/Electron';
  const entrypoint = join(
    resourceRoot,
    provider === 'zcode' ? 'glm/zcode.cjs' : 'app.asar/cli/bin/codebuddy'
  );
  try {
    await access(provider === 'zcode' ? entrypoint : join(resourceRoot, 'app.asar'));
    // Application floor only; the actual protocol and restrictions are checked on connection.
    if (!(await desktopAgentInstallation(provider)).verified) return null;
    return {
      provider,
      executable,
      entrypoint,
      resourceRoot,
      home: join(root, 'external-agents', provider, 'profile'),
      workspaceRoot: join(root, 'external-agents', provider, 'workspaces'),
      writable: true,
      timeoutMs: 180_000,
      egressHosts: []
    };
  } catch {
    return null;
  }
}
const digestOf = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const unknownOutcome = (reason?: string) =>
  Object.assign(new Error(`external_agent_outcome_unknown${reason ? `:${reason}` : ''}`), {
    code: 'EXTERNAL_UNKNOWN'
  });
const safeFailureCode = (error: unknown) =>
  error instanceof Error && /^external_agent_[a-z0-9_]{1,100}$/.test(error.message)
    ? error.message
    : error instanceof Error && error.name === 'TimeoutError'
      ? 'native_timeout'
      : error instanceof Error && error.name === 'AbortError'
        ? 'native_cancelled'
        : error instanceof SyntaxError
          ? 'native_invalid_response'
          : error instanceof TypeError
            ? 'native_transport_failed'
            : 'native_failure';
const contains = (parent: string, child: string) => {
  const path = relative(parent, child);
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
};
export class DesktopAgentConnection {
  private readonly config: Readonly<DesktopAgentConnectionConfig>;
  private readonly store: ExternalAgentStore;
  private readonly stop = new AbortController();
  private readonly jobs = new Set<Promise<unknown>>();
  private closed = false;

  constructor(
    config: DesktopAgentConnectionConfig,
    store: ExternalAgentStore,
    private readonly factory: DesktopHostFactory = createDesktopAgentHost
  ) {
    if (
      config.profileDirectoryKey &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        config.profileDirectoryKey
      )
    )
      throw new Error('external_agent_profile_reference_invalid');
    if (![config.executable, config.home, config.workspaceRoot].every(isAbsolute))
      throw new Error('external_agent_absolute_paths_required');
    if (
      !Number.isInteger(config.timeoutMs) ||
      config.timeoutMs < 1000 ||
      config.timeoutMs > 600_000
    )
      throw new Error('external_agent_invalid_timeout');
    if (
      config.egressHosts.length > 16 ||
      config.egressHosts.some((origin) => {
        const url = URL.parse(origin);
        return (
          !url ||
          !['https:', 'http:'].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.pathname !== '/' ||
          url.search ||
          url.hash
        );
      })
    )
      throw new Error('external_agent_egress_origins_required');
    this.config = Object.freeze({
      ...config,
      ...(config.apiCredentials
        ? { apiCredentials: Object.freeze({ ...config.apiCredentials }) }
        : {}),
      egressHosts: Object.freeze([...config.egressHosts])
    });
    this.store = store.forProvider(config.provider);
  }

  async status(ownerId?: string): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error('external_agent_plugin_closed');
    if (
      ownerId &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ownerId)
    )
      throw new Error('external_agent_identity_required');
    const installed = await access(this.config.executable, constants.X_OK).then(
      () => true,
      () => false
    );
    return {
      provider: this.config.provider,
      modelContentPolicy:
        this.config.modelSource === 'keeco'
          ? EXTERNAL_AGENT_GATEWAY_CONTENT_POLICY
          : EXTERNAL_AGENT_MODEL_CONTENT_POLICY,
      protocol: this.config.nativeAcp
        ? this.config.provider === 'openclaw'
          ? 'a2a-1.0'
          : 'acp-v1'
        : this.config.provider === 'workbuddy'
          ? this.config.nativeConfiguration
            ? 'acp-v1-native-broker'
            : 'a2a-1.0-stdio'
          : 'zcode-protocol-v1',
      pluginVersion: '0.1.0',
      ...(this.config.provider === 'openclaw'
        ? { nativeResumeProtocol: 'openclaw-cli-local' }
        : {}),
      installed,
      runtimeSupported: installed && probePlatformIsolation().osIsolation,
      authenticated: 'not_checked',
      modelConfigured: !!this.config.model,
      egressHosts: this.config.egressHosts,
      profileDirectory: ownerId
        ? join(this.config.home, this.config.profileDirectoryKey ?? ownerId)
        : null,
      profileRoot: this.config.home,
      executable: this.config.executable,
      writable: this.config.writable,
      control: this.config.nativeConfiguration
        ? 'host-file-approval-readonly-peer'
        : 'os-isolated-protocol',
      approvals: this.config.writable ? 'keeco-file-approval' : 'default-deny',
      memory: 'explicit-task-context-only'
    };
  }
  private track<T>(job: Promise<T>): Promise<T> {
    this.jobs.add(job);
    void job.finally(() => this.jobs.delete(job)).catch(() => {});
    return job;
  }
  run(input: DesktopAgentInvocation): Promise<Record<string, unknown>> {
    if (
      input.nativeSessionRef &&
      (!input.project ||
        !this.config.nativeConfiguration ||
        (this.config.provider !== 'workbuddy' && !this.config.nativeAcp))
    )
      return Promise.reject(new Error('native_session_resume_unsupported'));
    // This key intentionally spans accounts importing the same native conversation.
    return this.track(
      input.nativeSessionRef
        ? this.store.coordinate(`native:${this.config.provider}:${input.nativeSessionRef}`, () =>
            this.perform(input)
          )
        : this.perform(input)
    );
  }
  reconcile(input: Omit<DesktopAgentInvocation, 'prompt'>): Promise<Record<string, unknown>> {
    return this.track(
      this.store.coordinate(`${input.ownerId}:${input.sessionId}`, async () => {
        if (this.closed) throw new Error('external_agent_plugin_closed');
        input.signal.throwIfAborted();
        await input.authorize();
        const pending = await this.store.uncertain(input.ownerId, input.sessionId);
        await input.authorize();
        return {
          provider: this.config.provider,
          checked: 0,
          unresolved: pending.length,
          retried: false,
          reason: pending.length ? 'peer-process-terminal-query-unavailable' : null
        };
      })
    );
  }

  private async perform(input: DesktopAgentInvocation): Promise<Record<string, unknown>> {
    if (input.project) {
      const original = input.authorize;
      const project = input.project;
      input = {
        ...input,
        authorize: async () => {
          await original();
          await project.validate();
        }
      };
    }
    if (this.closed) throw new Error('external_agent_plugin_closed');
    const entity = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    if (
      ![input.ownerId, input.sessionId, input.runId].every((id) => entity.test(id)) ||
      !input.callId ||
      !input.executionScope?.tenantId ||
      !input.executionScope.workspaceId
    )
      throw new Error('external_agent_identity_required');
    if (!input.prompt.trim() || Buffer.byteLength(input.prompt) > 128 * 1024)
      throw new Error('external_agent_prompt_limit');
    if (
      !(
        this.config.nativeConfiguration &&
        (this.config.provider === 'workbuddy' || this.config.nativeAcp)
      ) &&
      (!this.config.model || !this.config.apiCredentials)
    )
      throw new Error('external_agent_model_configuration_required');
    const signal = AbortSignal.any([
      input.signal,
      this.stop.signal,
      AbortSignal.timeout(this.config.timeoutMs)
    ]);
    signal.throwIfAborted();
    await input.authorize();
    const scope = { ...input.executionScope };
    return this.store.coordinate(`${input.ownerId}:${input.sessionId}`, async () => {
      signal.throwIfAborted();
      await input.authorize();
      await mkdir(this.config.home, { recursive: true, mode: 0o700 });
      await mkdir(this.config.workspaceRoot, { recursive: true, mode: 0o700 });
      const homeRoot = await realpath(this.config.home),
        root = await realpath(this.config.workspaceRoot);
      const userHome = userInfo().homedir;
      for (const ordinary of [
        join(userHome, '.zcode'),
        join(userHome, '.codebuddy'),
        join(userHome, 'Library/Application Support/ZCode'),
        join(userHome, 'Library/Application Support/WorkBuddy')
      ]) {
        const path = await realpath(ordinary).catch(() => ordinary);
        if (contains(homeRoot, path) || contains(path, homeRoot))
          throw new Error('external_agent_dedicated_home_required');
      }
      if (contains(homeRoot, root) || contains(root, homeRoot))
        throw new Error('external_agent_dedicated_home_required');
      const home = join(homeRoot, this.config.profileDirectoryKey ?? input.ownerId);
      await mkdir(home, { recursive: true, mode: 0o700 });
      if ((await realpath(home)) !== home)
        throw new Error('external_agent_profile_symlink_refused');
      // Python locates its virtual environment through the invoked interpreter
      // path. Hashing still follows the symlink, but launching its realpath would
      // silently switch to the base interpreter and lose the installed packages.
      const executable = this.config.nativeAcp
        ? this.config.executable
        : await realpath(this.config.executable);
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(executable)) hash.update(chunk);
      const executableSha256 = hash.digest('hex');
      const runtimeHash = createHash('sha256');
      const runtimeFile =
        this.config.provider === 'workbuddy'
          ? join(this.config.resourceRoot, 'app.asar')
          : this.config.entrypoint;
      for await (const chunk of createReadStream(runtimeFile)) runtimeHash.update(chunk);
      const binding = digestOf({
        runtimeSha256: runtimeHash.digest('hex'),
        version: '0.1.0',
        ...this.config,
        home,
        root,
        executable,
        executableSha256,
        nativeSessionRef: input.nativeSessionRef ?? null,
        project: input.project ? { id: input.project.id, path: input.project.path } : null
      });
      const digest = digestOf({ binding, prompt: input.prompt, scope });
      const prior = await this.store.find(input.runId, input.callId);
      if (prior) {
        if (
          prior.ownerId !== input.ownerId ||
          prior.sessionId !== input.sessionId ||
          prior.digest !== digest
        )
          throw new Error('external_agent_call_conflict');
        if (prior.state !== 'completed') throw unknownOutcome();
        await input.authorize();
        signal.throwIfAborted();
        return this.result(prior, true, !!input.nativeSessionRef);
      }
      if ((await this.store.uncertain(input.ownerId, input.sessionId)).length)
        throw unknownOutcome();
      const cwd =
        input.project?.path ??
        join(root, this.config.profileDirectoryKey ?? input.ownerId, input.sessionId);
      if (!input.project) await mkdir(cwd, { recursive: true, mode: 0o700 });
      if ((await realpath(cwd)) !== cwd)
        throw new Error('external_agent_workspace_symlink_refused');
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
      const revoked = new AbortController();
      const active = AbortSignal.any([signal, revoked.signal]);
      let managed: Awaited<ReturnType<DesktopHostFactory>> | undefined;
      let modelRelay: Awaited<ReturnType<typeof externalModelRelay>> | undefined;

      let closeWork: Promise<void> | undefined;
      let dispatched = false;
      let terminalStored = false;
      const publisher = new ActivityPublisher(this.store, input.sessionId, call.id, input.present);
      let presentation: AgentPresentation | undefined;
      let released = false;
      let executionHome: string | undefined;
      let polling = false;
      let escalation: NodeJS.Timeout | undefined;
      const permissions = new Map<
        string,
        { digest: string; decision: Promise<boolean>; unchanged: () => Promise<boolean> }
      >();
      const approvedFiles = new Map<string, string>();
      const files = workspaceFilesFromGrant({
        sessionId: input.sessionId,
        turnId: call.id,
        principal: { ...scope, subject: `user:${input.ownerId}` },
        workspaceRoot: cwd,
        allow: ['read', 'write'],
        maxReadBytes: 64 * 1024,
        maxWriteBytes: 64 * 1024
      });

      const close = () =>
        (closeWork ??= (async () => {
          files.access.revoke();
          const outcomes = await Promise.allSettled([managed?.close(), modelRelay?.close()]);
          if (outcomes.some((outcome) => outcome.status === 'rejected')) throw unknownOutcome();
          released = true;
        })());
      const cancel = () => {
        void managed?.protocol.cancel().catch(() => {});
        escalation ??= setTimeout(() => {
          void close().catch(() => {});
        }, 1500);
      };
      const timer = setInterval(() => {
        if (polling) return;
        polling = true;
        void input
          .authorize()
          .catch(() => revoked.abort())
          .finally(() => {
            polling = false;
          });
      }, 1000);
      try {
        executionHome = await realpath(await mkdtemp(join(home, 'run-')));
        if (this.config.modelSource === 'keeco') {
          if (!this.config.model || !input.modelAccess)
            throw new Error('external_agent_model_authority_required');
          modelRelay = await externalModelRelay(
            await input.modelAccess(this.config.model),
            input.authorize,
            active
          );
        }
        const fileIO = approvedWorkspaceFileIO(
          { ...input, provider: this.config.provider, writable: this.config.writable },
          cwd,
          call,
          active,
          files,
          approvedFiles
        );
        // These resource events describe operations performed through KeeCo's own gate.
        // A2A peers need not expose internal tool telemetry to show these observations.
        if (this.config.provider === 'openclaw') {
          let resourceSequence = 0;
          const observe = async <T>(
            method: 'read' | 'write',
            path: string,
            operation: () => Promise<T>
          ): Promise<T> => {
            const id = `resource:${++resourceSequence}`;
            const report = (status: string, output?: unknown) => {
              if (!dispatched || !call.threadId) return;
              presentation ??= new AgentPresentation(call.threadId, call.turnId || call.id);
              publisher.push(
                presentation.resource({
                  id,
                  title: method === 'read' ? '读取文件' : '写入文件',
                  type: method === 'read' ? 'read' : 'edit',
                  input: { path },
                  status,
                  output
                })
              );
            };
            report('running');
            try {
              const result = await operation();
              report('completed', method === 'read' ? result : '写入完成');
              return result;
            } catch (error) {
              report('failed', '操作未完成');
              throw error;
            }
          };
          const read = fileIO.read.bind(fileIO),
            write = fileIO.write.bind(fileIO);
          fileIO.read = (path, line, limit) => observe('read', path, () => read(path, line, limit));
          fileIO.write = (path, text) => observe('write', path, () => write(path, text));
        }
        managed = await this.factory({
          onActivity: (event) => {
            if (!dispatched || !call.threadId) return;
            presentation ??= new AgentPresentation(call.threadId, call.turnId || call.id);
            publisher.push(presentation.event(event));
          },
          ...(modelRelay ? { modelRelay } : {}),
          provider: this.config.provider,
          ...(this.config.nativeAcp ? { nativeAcp: this.config.nativeAcp } : {}),
          ...(input.nativeSessionRef ? { nativeSessionRef: input.nativeSessionRef } : {}),
          executable,
          executableSha256,
          entrypoint: this.config.entrypoint,
          resourceRoot: this.config.resourceRoot,
          home: executionHome,
          cwd,
          protectProject: !!input.project,
          model: this.config.model ?? '',
          ...(this.config.apiCredentials ? { apiCredentials: this.config.apiCredentials } : {}),
          ...(this.config.nativeConfiguration ? { nativeConfiguration: true } : {}),
          fileIO,
          scope: { ...scope, ownerId: input.ownerId, connectionId: call.id },
          timeoutMs: this.config.timeoutMs,
          signal: active,
          writable: this.config.writable && !!input.approveFile,
          requestPermission: async (request) => {
            if (!this.config.writable || !input.approveFile || active.aborted) return false;
            const fingerprint = digestOf({ tool: request.toolName, input: request.input });
            const existing = permissions.get(request.toolCallId);
            if (existing) {
              if (existing.digest !== fingerprint) return false;
              try {
                await input.authorize();
                return (await existing.decision) && !active.aborted && (await existing.unchanged());
              } catch {
                return false;
              }
            }
            if (permissions.size >= 100) return false;
            // Install the pending decision before awaiting: some peers repeat a
            // permission request for one tool call. Reuse only the same preview,
            // while its original filesystem baseline is still unchanged.
            let unchanged = async () => false;
            const decision = (async () => {
              try {
                await input.authorize();
                const prepared = await prepareFilePermission(cwd, request.toolName, request.input);
                if (!prepared) return false;
                unchanged = prepared.unchanged;
                const approved = await input.approveFile!(
                  {
                    id: newEntityId(),
                    externalCallId: call.id,
                    provider: this.config.provider,
                    requestId: request.requestId,
                    toolCallId: request.toolCallId,
                    operation: prepared.operation,
                    path: prepared.relativePath,
                    workspace: cwd,
                    ...(input.project ? { projectGrantId: input.project.id } : {}),
                    before: prepared.content,
                    after: prepared.after
                  },
                  active
                );
                await input.authorize();
                active.throwIfAborted();
                if (!approved || !(await prepared.unchanged())) return false;
                if (!approvedFiles.has(prepared.relativePath))
                  approvedFiles.set(prepared.relativePath, prepared.digest);
                return true;
              } catch {
                return false;
              }
            })();
            permissions.set(request.toolCallId, {
              digest: fingerprint,
              decision,
              unchanged: () => unchanged()
            });
            return decision;
          }
        });
        active.addEventListener('abort', cancel, { once: true });
        active.throwIfAborted();
        const sessionId = await managed.protocol.prepare();
        if (input.nativeSessionRef && sessionId !== input.nativeSessionRef)
          throw new Error('native_session_reference_mismatch');
        await managed.verify();
        if (sessionId) {
          call.threadId = sessionId;
          await this.store.update(call.id, { threadId: sessionId });
        }
        await input.authorize();
        active.throwIfAborted();
        await this.store.update(call.id, { state: 'dispatched' });
        dispatched = true;
        const result = await managed.protocol.execute(
          input.prompt,
          call.id,
          async (taskId, contextId) => {
            call.turnId = taskId || null;
            call.threadId = contextId;
            await this.store.update(call.id, { turnId: call.turnId, threadId: call.threadId });
          }
        );
        await close();

        call.state = result.state;
        const changed: string[] = [];
        for (const [path, beforeDigest] of approvedFiles) {
          const observed = await fileSnapshot(cwd, path).catch(() => null);
          if (observed && observed.digest !== beforeDigest) changed.push(observed.path);
        }
        call.output =
          result.output +
          (changed.length
            ? `\n\nKeeCo 已观察到文件变更（${input.project ? '已授权项目目录' : '当前会话任务目录'}）：\n${changed.map((path) => `- ${path}`).join('\n')}`
            : '');
        presentation ??= new AgentPresentation(
          call.threadId ?? input.sessionId,
          call.turnId || call.id
        );
        const final = presentation.finish(result.state, call.output);
        publisher.push(final.changes);
        call.output = final.output;
        await this.store.update(call.id, { state: call.state, output: call.output });
        terminalStored = true;
        await input.authorize();
        active.throwIfAborted();
        return this.result(call, false, !!input.nativeSessionRef);
      } catch (error) {
        let uncertain =
          dispatched ||
          (error instanceof Error && 'code' in error && error.code === 'EXTERNAL_UNKNOWN');
        try {
          await close();
        } catch {
          uncertain = true;
        }
        // Never return peer output after authorization is revoked; retain the
        // already confirmed receipt rather than rewriting it as unknown.
        // eslint-disable-next-line preserve-caught-error -- Authorization errors may contain private context; retain only the safe classification.
        if (terminalStored) throw new Error('external_agent_result_authorization_revoked');
        if (!managed && uncertain) released = false;
        await this.store.update(call.id, { state: uncertain ? 'unknown' : 'failed' });
        if (uncertain) throw unknownOutcome(safeFailureCode(error));
        // Never expose peer diagnostics, paths to credentials or raw protocol errors.
        if (error instanceof Error && error.message.startsWith('external_agent_')) throw error;
        // eslint-disable-next-line preserve-caught-error -- Peer diagnostics can contain credentials; never retain their raw cause.
        throw new Error('external_agent_desktop_protocol_failed');
      } finally {
        clearInterval(timer);
        clearTimeout(escalation);
        active.removeEventListener('abort', cancel);
        if (presentation) publisher.push(presentation.finish('unknown').changes);
        try {
          if (executionHome && released) await rm(executionHome, { recursive: true, force: true });
        } finally {
          await publisher.close();
        }
      }
    });
  }
  private result(
    call: ExternalCall,
    duplicate: boolean,
    resumed: boolean
  ): Record<string, unknown> {
    return {
      provider: this.config.provider,
      modelContentPolicy:
        this.config.modelSource === 'keeco'
          ? EXTERNAL_AGENT_GATEWAY_CONTENT_POLICY
          : EXTERNAL_AGENT_MODEL_CONTENT_POLICY,
      protocol: this.config.nativeAcp
        ? this.config.provider === 'openclaw'
          ? resumed
            ? 'openclaw-cli-local'
            : 'a2a-1.0'
          : 'acp-v1'
        : this.config.provider === 'workbuddy'
          ? this.config.nativeConfiguration
            ? 'acp-v1-native-broker'
            : 'a2a-1.0-stdio'
          : 'zcode-protocol-v1',
      pluginVersion: '0.1.0',
      externalCallId: call.id,
      state: call.state,
      output: call.output ?? '',
      duplicate,
      workspaceDirectory: join(
        this.config.workspaceRoot,
        this.config.profileDirectoryKey ?? call.ownerId,
        call.sessionId
      ),
      provenance: 'external-agent-reported',
      memoryWrite: 'not-performed'
    };
  }
  async close(): Promise<void> {
    this.closed = true;
    this.stop.abort();
    await Promise.allSettled([...this.jobs]);
  }
}

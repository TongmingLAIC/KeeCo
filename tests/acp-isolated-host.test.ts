import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsIsolatedAgentHost, probePlatformIsolation } from '@keeco/agent-runtime';
import {
  AcpClientRole,
  InMemoryAcpProtocolStore,
  acpChildOfIsolatedProcess,
  acpHostFromOsIsolatedPort,
  assertOsIsolationCapable,
  isolatedStdioAcpHost,
  osIsolatedAcpHost,
  type AcpExternalAgentConfig,
  type AcpPeerIsolationProfile,
  type AcpPeerIsolationSpec,
  type AcpTransportPrincipal
} from '@keeco/protocol-acp';
import { executionPrincipalFromTransport, type AcpAuthorizationPort } from '@keeco/protocol-acp';

/**
 * P25c round 3, item 1: UNTRUSTED external agents go through the P07-L
 * OS-isolation host. These tests run REAL subprocesses inside macOS Seatbelt
 * (the fixture is first-party test software — it proves the HOST boundary,
 * exactly like P07-L's own fixtures). The dispatch's named provider path is
 * exercised directly: createOsIsolatedAgentHost → acpHostFromOsIsolatedPort
 * → AcpClientRole. Profile rejections come from the host's own
 * assertStdioProfile and are surfaced honestly; close is only a success on
 * CleanupResult.released === true.
 */

const CAPABILITIES = probePlatformIsolation();
const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/acp-host/echo-agent.mjs', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const NODE_MODULES = join(REPO_ROOT, 'node_modules');

const PRINCIPAL: AcpTransportPrincipal = {
  kind: 'user',
  id: 'user-alice',
  tenantId: 'tenant-a',
  workspaceId: 'ws-1'
};

const AUTHORIZATION: AcpAuthorizationPort = {
  async authenticate() {
    return PRINCIPAL;
  },
  async authorize() {
    return { allowed: true };
  },
  executionPrincipalOf: executionPrincipalFromTransport
};

interface Workspace {
  root: string;
  siblingMarker: string;
}

function makeWorkspace(): Workspace {
  const base = mkdtempSync(join(tmpdir(), 'acp-iso-'));
  const root = join(base, 'ws');
  mkdirSync(root);
  const siblingMarker = join(base, 'sibling-marker.txt');
  writeFileSync(siblingMarker, 'sibling-secret');
  writeFileSync(join(root, 'notes.txt'), 'workspace-notes');
  return { root, siblingMarker };
}

function peerWith(
  isolation: AcpPeerIsolationSpec,
  args: readonly string[] = []
): AcpExternalAgentConfig {
  return {
    peerId: 'untrusted-fixture',
    name: 'untrusted fixture agent',
    command: process.execPath,
    args: [FIXTURE_PATH, ...args],
    trust: 'untrusted',
    isolation
  };
}

/** Client role whose host is the dispatch's named path: createOsIsolatedAgentHost. */
function makeRoleWithOsIsolatedHost(
  peer: AcpExternalAgentConfig,
  workspace: Workspace
): AcpClientRole {
  const port = createOsIsolatedAgentHost({
    principal: {
      tenantId: PRINCIPAL.tenantId,
      workspaceId: PRINCIPAL.workspaceId,
      subject: `${PRINCIPAL.kind}:${PRINCIPAL.id}`,
      connectionId: 'test-connection'
    },
    workspace: {
      root: workspace.root,
      extraReadRoots: [NODE_MODULES]
    }
  });
  return new AcpClientRole({
    authorization: AUTHORIZATION,
    registry: { get: async (id) => (id === peer.peerId ? peer : null), list: async () => [] },
    protocolStore: new InMemoryAcpProtocolStore(),
    host: acpHostFromOsIsolatedPort(port),
    config: { clientInfo: { name: 'keeco-acp-client', version: '0.0.0' } }
  });
}

describe('untrusted external agents through the P07-L OS-isolated host (P25c r3 item 1)', () => {
  const workspaces: Workspace[] = [];
  const closers: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    for (const workspace of workspaces.splice(0))
      rmSync(join(workspace.root, '..'), { recursive: true, force: true });
  });

  it('refuses to label os-isolation without a verified platform adapter', () => {
    // Pure guard: a platform without a proven adapter must be refused by
    // the adapter layer, never downgraded to a pretend isolation.
    expect(() =>
      assertOsIsolationCapable({
        platform: 'linux',
        osIsolation: false,
        adapter: 'none',
        profiles: [],
        network: [],
        cpuLimits: false,
        memoryLimits: false,
        notes: []
      })
    ).toThrow(/没有经过验证的操作系统隔离适配器/);
  });

  describe.skipIf(!CAPABILITIES.osIsolation)(
    'inside macOS Seatbelt (real sandbox-exec subprocesses)',
    () => {
      it('completes a two-turn round trip through createOsIsolatedAgentHost and denies the sibling marker', async () => {
        const workspace = makeWorkspace();
        workspaces.push(workspace);
        const role = makeRoleWithOsIsolatedHost(
          peerWith({ workspaceRoot: workspace.root, extraReadRoots: [NODE_MODULES] }),
          workspace
        );
        closers.push(() => role.close());
        const connection = await role.connect({
          peerId: 'untrusted-fixture',
          principal: PRINCIPAL
        });
        const { sessionId } = await connection.newSession(workspace.root);

        const first = await connection.beginTurn({
          sessionId,
          turnKey: 'iso-1',
          promptText: 'hello-seatbelt'
        });
        const firstResult = await first.result;
        expect(firstResult.stopReason).toBe('end_turn');
        expect(firstResult.outputText).toBe('echo:1:hello-seatbelt');

        const second = await connection.beginTurn({
          sessionId,
          turnKey: 'iso-2',
          promptText: 'hello-again'
        });
        expect((await second.result).outputText).toBe('echo:2:hello-again');

        // Sibling of the workspace root: unreadable INSIDE the sandbox. A
        // separate connection because the probe mode changes the fixture argv.
        const probeRole = makeRoleWithOsIsolatedHost(
          peerWith({ workspaceRoot: workspace.root, extraReadRoots: [NODE_MODULES] }, [
            '--isolation-probe',
            workspace.siblingMarker
          ]),
          workspace
        );
        closers.push(() => probeRole.close());
        const probeConnection = await probeRole.connect({
          peerId: 'untrusted-fixture',
          principal: PRINCIPAL
        });
        const probeSession = await probeConnection.newSession(workspace.root);
        const probe = await probeConnection.beginTurn({
          sessionId: probeSession.sessionId,
          turnKey: 'probe-1',
          promptText: 'read-the-sibling'
        });
        const probeResult = await probe.result;
        // The OS denied the read (EPERM/EACCES) — the honest denial, not a
        // fabricated empty read and not the marker's content.
        expect(probeResult.outputText).toMatch(/^probe:denied:(EPERM|EACCES)/);
        // Host side: the marker is still there, untouched.
        expect(readFileSync(workspace.siblingMarker, 'utf8')).toBe('sibling-secret');
      });

      it('injects named credentials minimally and never inherits the host environment', async () => {
        const workspace = makeWorkspace();
        workspaces.push(workspace);
        const role = new AcpClientRole({
          authorization: AUTHORIZATION,
          registry: {
            get: async (id) =>
              id === 'untrusted-fixture'
                ? peerWith(
                    {
                      workspaceRoot: workspace.root,
                      extraReadRoots: [NODE_MODULES],
                      credentialRefs: ['FIXTURE_TOKEN']
                    },
                    ['--env-probe', 'FIXTURE_TOKEN']
                  )
                : null,
            list: async () => []
          },
          protocolStore: new InMemoryAcpProtocolStore(),
          // Full-surface adapter: named envRefs reach the CredentialInjector.
          host: isolatedStdioAcpHost({
            credentials: {
              resolve: async (names) =>
                names.includes('FIXTURE_TOKEN') ? { FIXTURE_TOKEN: 'injected-secret' } : {}
            }
          }),
          config: { clientInfo: { name: 'keeco-acp-client', version: '0.0.0' } }
        });
        closers.push(() => role.close());
        const connection = await role.connect({
          peerId: 'untrusted-fixture',
          principal: PRINCIPAL
        });
        const { sessionId } = await connection.newSession(workspace.root);
        const turn = await connection.beginTurn({
          sessionId,
          turnKey: 'env-1',
          promptText: 'show-me-the-environment'
        });
        const result = await turn.result;
        // The injector's named credential reached the child; PATH (and the
        // rest of the host environment) did not.
        expect(result.outputText).toBe('env:FIXTURE_TOKEN=injected-secret|path:absent');
      });

      it('forwards credentialRefs as envRefs through the thin OsIsolatedAgentHostPort', async () => {
        const workspace = makeWorkspace();
        workspaces.push(workspace);
        const port = createOsIsolatedAgentHost({
          principal: {
            tenantId: PRINCIPAL.tenantId,
            workspaceId: PRINCIPAL.workspaceId,
            subject: `${PRINCIPAL.kind}:${PRINCIPAL.id}`,
            connectionId: 'thin-port-env'
          },
          workspace: { root: workspace.root, extraReadRoots: [NODE_MODULES] },
          credentialRefs: ['FIXTURE_TOKEN'],
          credentials: {
            resolve: async (names) =>
              names.includes('FIXTURE_TOKEN') ? { FIXTURE_TOKEN: 'injected-secret' } : {}
          }
        });
        closers.push(() => port.close?.() ?? Promise.resolve());
        const role = new AcpClientRole({
          authorization: AUTHORIZATION,
          registry: {
            get: async (id) =>
              id === 'untrusted-fixture'
                ? peerWith(
                    {
                      workspaceRoot: workspace.root,
                      extraReadRoots: [NODE_MODULES],
                      credentialRefs: ['FIXTURE_TOKEN']
                    },
                    ['--env-probe', 'FIXTURE_TOKEN']
                  )
                : null,
            list: async () => []
          },
          protocolStore: new InMemoryAcpProtocolStore(),
          host: acpHostFromOsIsolatedPort(port),
          config: { clientInfo: { name: 'keeco-acp-client', version: '0.0.0' } }
        });
        closers.push(() => role.close());
        const connection = await role.connect({
          peerId: 'untrusted-fixture',
          principal: PRINCIPAL
        });
        const { sessionId } = await connection.newSession(workspace.root);
        const turn = await connection.beginTurn({
          sessionId,
          turnKey: 'thin-env-1',
          promptText: 'show-me-the-environment'
        });
        const result = await turn.result;
        expect(result.outputText).toBe('env:FIXTURE_TOKEN=injected-secret|path:absent');
      });

      it('refuses credentialRefs outside the thin port factory allowlist', async () => {
        const workspace = makeWorkspace();
        workspaces.push(workspace);
        const port = createOsIsolatedAgentHost({
          principal: {
            tenantId: PRINCIPAL.tenantId,
            workspaceId: PRINCIPAL.workspaceId,
            subject: `${PRINCIPAL.kind}:${PRINCIPAL.id}`,
            connectionId: 'thin-port-scope'
          },
          workspace: { root: workspace.root, extraReadRoots: [NODE_MODULES] },
          credentialRefs: ['FIXTURE_TOKEN'],
          credentials: {
            resolve: async () => ({ FIXTURE_TOKEN: 'injected-secret' })
          }
        });
        closers.push(() => port.close?.() ?? Promise.resolve());
        const role = new AcpClientRole({
          authorization: AUTHORIZATION,
          registry: {
            get: async (id) =>
              id === 'untrusted-fixture'
                ? peerWith({
                    workspaceRoot: workspace.root,
                    extraReadRoots: [NODE_MODULES],
                    credentialRefs: ['UNAPPROVED_SECRET']
                  })
                : null,
            list: async () => []
          },
          protocolStore: new InMemoryAcpProtocolStore(),
          host: acpHostFromOsIsolatedPort(port),
          config: { clientInfo: { name: 'keeco-acp-client', version: '0.0.0' } }
        });
        closers.push(() => role.close());
        await expect(
          role.connect({ peerId: 'untrusted-fixture', principal: PRINCIPAL })
        ).rejects.toMatchObject({ code: 'credential_scope' });
      });

      it('rejects network-open, cpu, memory and unknown profiles BY THE HOST and reports honestly', async () => {
        const workspace = makeWorkspace();
        workspaces.push(workspace);
        // Round-20 alignment (decision b): assert P07-L's ACTUAL contract
        // (docs/verification/P07-L.md §6/§8). network:'open' is categorically
        // refused; {egressHosts} is now a SUPPORTED egress-allowlist shape
        // that only accepts absolute http(s)://host[:port] URLs, so a bare
        // host is an invalid_args refusal carrying the precise reason —
        // relaying that verbatim IS the honest report (a generic
        // network_unsupported here would erase the actionable cause). The
        // legacy cpu/memoryBytes placeholder fields stay
        // resource_limit_unsupported; unknown profile ids stay
        // profile_unsupported.
        const cases: Array<{
          name: string;
          profile: AcpPeerIsolationProfile;
          code: string;
          message?: RegExp;
        }> = [
          {
            name: 'network open',
            profile: { network: 'open' },
            code: 'network_unsupported',
            message: /拒绝 network: open/
          },
          {
            name: 'egress host that is not an absolute http(s) URL',
            profile: { network: { egressHosts: ['example.com'] } },
            code: 'invalid_args',
            message: /network\.egressHosts\[0\] 必须是绝对 http\(s\):\/\/host\[:port\] URL/
          },
          {
            name: 'cpu quota',
            profile: { cpu: { shares: 1 } },
            code: 'resource_limit_unsupported'
          },
          {
            name: 'memory quota',
            profile: { memoryBytes: 1024 },
            code: 'resource_limit_unsupported'
          },
          {
            name: 'unknown profile id',
            profile: { id: 'linux-bwrap-v1' },
            code: 'profile_unsupported'
          }
        ];
        for (const testCase of cases) {
          const role = new AcpClientRole({
            authorization: AUTHORIZATION,
            registry: {
              get: async (id) =>
                id === 'untrusted-fixture'
                  ? peerWith({
                      workspaceRoot: workspace.root,
                      extraReadRoots: [NODE_MODULES],
                      profile: testCase.profile
                    })
                  : null,
              list: async () => []
            },
            protocolStore: new InMemoryAcpProtocolStore(),
            host: osIsolatedAcpHost(),
            config: { clientInfo: { name: 'keeco-acp-client', version: '0.0.0' } }
          });
          closers.push(() => role.close());
          const refusal = role.connect({ peerId: 'untrusted-fixture', principal: PRINCIPAL });
          await expect(refusal).rejects.toMatchObject({ code: testCase.code });
          if (testCase.message !== undefined)
            await expect(refusal).rejects.toThrow(testCase.message);
          expect(role.liveConnections()).toHaveLength(0);
        }
      });

      it('refuses registry env keys outside the approved allowlist', async () => {
        const workspace = makeWorkspace();
        workspaces.push(workspace);
        const role = new AcpClientRole({
          authorization: AUTHORIZATION,
          registry: {
            get: async (id) =>
              id === 'untrusted-fixture'
                ? {
                    ...peerWith({ workspaceRoot: workspace.root, extraReadRoots: [NODE_MODULES] }),
                    env: { UNAPPROVED_KEY: 'value' }
                  }
                : null,
            list: async () => []
          },
          protocolStore: new InMemoryAcpProtocolStore(),
          host: osIsolatedAcpHost({ allowedEnvKeys: ['APPROVED_KEY'] }),
          config: { clientInfo: { name: 'keeco-acp-client', version: '0.0.0' } }
        });
        closers.push(() => role.close());
        await expect(
          role.connect({ peerId: 'untrusted-fixture', principal: PRINCIPAL })
        ).rejects.toMatchObject({ code: 'env_refused' });
      });

      it('requires an approved workspace root for untrusted peers', async () => {
        const role = new AcpClientRole({
          authorization: AUTHORIZATION,
          registry: {
            get: async (id) =>
              id === 'untrusted-fixture'
                ? peerWith({ workspaceRoot: '', extraReadRoots: [NODE_MODULES] })
                : null,
            list: async () => []
          },
          protocolStore: new InMemoryAcpProtocolStore(),
          host: osIsolatedAcpHost(),
          config: { clientInfo: { name: 'keeco-acp-client', version: '0.0.0' } }
        });
        closers.push(() => role.close());
        await expect(
          role.connect({ peerId: 'untrusted-fixture', principal: PRINCIPAL })
        ).rejects.toMatchObject({ code: 'invalid_args' });
      });

      it('treats CleanupResult.released === false as an explicit close failure', async () => {
        // The adapter's killTree contract: released true resolves; anything
        // else THROWS — containment is never assumed.
        const healthy = acpChildOfIsolatedProcess({
          pid: 1,
          stdin: process.stdin,
          stdout: process.stdout,
          stderr: process.stderr,
          wait: async () => ({ code: 0, signal: null }),
          close: async () => ({
            released: true,
            parentExited: true,
            remainingPids: [],
            pipesClosed: true,
            reason: null
          })
        });
        await expect(healthy.killTree()).resolves.toBeUndefined();
        const leaked = acpChildOfIsolatedProcess({
          pid: 2,
          stdin: process.stdin,
          stdout: process.stdout,
          stderr: process.stderr,
          wait: async () => ({ code: null, signal: 'SIGKILL' }),
          close: async () => ({
            released: false,
            parentExited: true,
            remainingPids: [2],
            pipesClosed: true,
            reason: 'windows_tree_unproven'
          })
        });
        await expect(leaked.killTree()).rejects.toMatchObject({ code: 'cleanup_failed' });
      });
    }
  );
});

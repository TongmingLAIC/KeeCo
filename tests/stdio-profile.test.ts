import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  IsolatedStdioHost,
  IsolationPolicyError,
  STDIO_PROFILE_ID,
  STDIO_PROFILE_VERSION,
  probePlatformIsolation,
  stdioProfileId,
  verifiedAdapter,
  type PlatformIsolationCapabilities
} from '../packages/agent-runtime/src/execution/process-host.js';

const unverified = (platform: NodeJS.Platform): PlatformIsolationCapabilities => ({
  platform,
  osIsolation: false,
  adapter: 'none',
  profiles: [],
  network: [],
  cpuLimits: false,
  memoryLimits: false,
  notes: []
});

const seatbelt = (): PlatformIsolationCapabilities => ({
  platform: 'darwin',
  osIsolation: true,
  adapter: 'macos-seatbelt',
  profiles: ['macos-seatbelt-tool-v1', STDIO_PROFILE_ID],
  network: ['none'],
  cpuLimits: true,
  memoryLimits: false,
  resourceLimits: { cpuTime: true, memory: false, processCount: true, wallClock: true },
  notes: []
});

describe('stdio profile selection', () => {
  it('names the profile of the verified adapter and none for an unverified host', () => {
    expect(verifiedAdapter(seatbelt())).toBe('macos-seatbelt');
    expect(stdioProfileId(seatbelt())).toBe(STDIO_PROFILE_ID);
    for (const platform of ['win32', 'linux', 'darwin'] as const)
      expect(() => stdioProfileId(unverified(platform))).toThrow(IsolationPolicyError);
    expect(() => verifiedAdapter(unverified('win32'))).toThrow(
      /no verified OS isolation adapter on win32/
    );
  });

  it('agrees with the adapter this host actually verified', () => {
    const capabilities = probePlatformIsolation();
    if (!capabilities.osIsolation) {
      expect(() => stdioProfileId()).toThrow(IsolationPolicyError);
      return;
    }
    expect(stdioProfileId()).toBe(STDIO_PROFILE_ID);
    expect(capabilities.profiles).toContain(stdioProfileId());
    expect(new IsolatedStdioHost().capabilities.adapter).toBe(verifiedAdapter());
  });

  it('refuses a profile the host did not verify before anything is spawned', async () => {
    const host = new IsolatedStdioHost();
    const launch = (id: string) =>
      host.spawn({
        executable: process.execPath,
        args: ['--version'],
        profile: { id, version: STDIO_PROFILE_VERSION, network: 'none' },
        principal: {
          tenantId: 'tenant-a',
          workspaceId: 'ws-1',
          subject: 'test',
          connectionId: 'conn-1'
        },
        workspace: { root: tmpdir() }
      });
    try {
      // A profile of an adapter this host has not verified is never accepted by name.
      await expect(launch('windows-processcontainer-stdio-v1')).rejects.toMatchObject(
        probePlatformIsolation().osIsolation
          ? { code: 'profile_unsupported' }
          : { code: 'isolation_unavailable' }
      );
    } finally {
      await host.close();
    }
  });
});

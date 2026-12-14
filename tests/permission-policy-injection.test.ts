import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { RunRecord } from '@keeco/agent-runtime';
import { createRunToolApprovalPolicyCore } from '../packages/execution-plane/src/harness/approval-core.js';
import { createExternalResourceApproval } from '../apps/api/src/external-agent-approvals.js';
import { toolApprovalModes } from '@keeco/contracts';
import { permissionControl } from './helpers/permission-policy.js';

// Every authorization card comes from the permission plugin's decision. A host that composes
// no policy must not fall back to one compiled into its own libraries.
function runWith(mode: string): RunRecord {
  return {
    id: 'run',
    tenantId: 'tenant',
    status: 'running',
    barrier: { active: false },
    input: {},
    approvalPolicy: { mode }
  } as unknown as RunRecord;
}

const read = {
  runId: 'run',
  tenantId: 'tenant',
  toolName: 'project.files.read',
  capabilityId: 'project.files.read',
  arguments: { path: 'src/index.ts' },
  sideEffect: 'none',
  signal: new AbortController().signal
} as const;

describe('the run approval policy takes its decision from a composed permission policy', () => {
  const write = {
    ...read,
    toolName: 'project.files.write',
    capabilityId: 'project.files.write',
    sideEffect: 'external-unknown'
  } as const;
  const refused = {
    kind: 'deny',
    info: { name: 'CapabilityPolicyError', code: 'approval_policy_unavailable' }
  };

  // Nobody can confirm anything without the plugin, so nothing asks: a read proceeds and
  // anything else is refused with the reason stated.
  it.each(toolApprovalModes)(
    'without one, lets a read through and refuses a write with the reason (%s)',
    async (mode) => {
      const policy = createRunToolApprovalPolicyCore(
        { getRun: async () => runWith(mode) },
        { waiver: async () => null }
      );
      expect(await policy(read)).toEqual({ kind: 'allow' });
      expect(await policy(write)).toMatchObject({
        ...refused,
        reason: '未启用权限许可插件，需要确认的操作已被拒绝。'
      });
    }
  );

  it('without one, still refuses what the host itself refuses, and says why', async () => {
    const store = { getRun: async () => runWith('on_risk') };
    const missing = createRunToolApprovalPolicyCore(store, {
      waiver: async () => 'authorization-required'
    });
    expect(await missing(read)).toMatchObject({
      ...refused,
      reason: '此操作需要获得当前资源的授权。未启用权限许可插件，无法请求授权。'
    });
    const denied = createRunToolApprovalPolicyCore(store, {
      waiver: async () => 'authorization-denied'
    });
    expect(await denied(read)).toMatchObject({
      kind: 'deny',
      info: { code: 'CAPABILITY_POLICY_DENIED' }
    });
    const mandatory = createRunToolApprovalPolicyCore(store, { waiver: async () => null });
    expect(
      await mandatory({ ...read, mandatoryReason: '设备任务授权要求逐次批准此操作。' })
    ).toMatchObject({ ...refused, reason: '此操作必须由你逐次确认，但未启用权限许可插件。' });
    const finished = createRunToolApprovalPolicyCore(
      { getRun: async () => ({ ...runWith('on_risk'), status: 'succeeded' }) },
      { waiver: async () => null }
    );
    expect(await finished(read)).toEqual({ kind: 'deny', reason: 'approval_run_unavailable' });
  });

  it('without one, records no decision', async () => {
    const permissions = {
      recordToolDecision: vi.fn(),
      refreshAvailability: vi.fn(async () => undefined),
      definition: (id: string) => ({
        id,
        sideEffect: id === 'project.files.write' ? 'external-unknown' : 'none'
      })
    };
    const policy = createRunToolApprovalPolicyCore(
      { getRun: async () => runWith('on_risk') },
      { waiver: async () => null },
      permissions as never
    );
    expect(await policy(read)).toEqual({ kind: 'allow' });
    expect(await policy(write)).toMatchObject(refused);
    expect(permissions.recordToolDecision).not.toHaveBeenCalled();
  });

  it('decides with the policy a host composes', async () => {
    const policy = createRunToolApprovalPolicyCore(
      { getRun: async () => runWith('on_risk') },
      { waiver: async () => null },
      undefined,
      undefined,
      permissionControl
    );
    expect(await policy(read)).toMatchObject({ kind: 'allow' });
  });

  it('names the registered tool so the policy can class it, and never an aliased one', async () => {
    const store = { getRun: async () => runWith('on_demand') };
    const policy = createRunToolApprovalPolicyCore(
      store,
      { waiver: async () => null },
      undefined,
      undefined,
      permissionControl
    );
    const open = {
      ...read,
      toolName: 'browser.open',
      capabilityId: 'browser.open',
      arguments: { url: 'https://example.com' },
      sideEffect: 'external-unknown'
    } as const;
    expect(await policy(open)).toMatchObject({ kind: 'allow' });
    expect(
      await policy({ ...open, capabilityId: 'browser.act', toolName: 'browser.act' })
    ).toMatchObject({
      kind: 'ask'
    });
    expect(await policy({ ...open, toolName: 'plugin.native-other' })).toMatchObject({
      kind: 'ask'
    });
  });

  it('hands a level it does not recognize to the policy instead of judging it', async () => {
    const decide = vi.fn(permissionControl.decide);
    const policy = createRunToolApprovalPolicyCore(
      { getRun: async () => runWith('yolo') },
      { waiver: async () => null },
      undefined,
      undefined,
      { decide }
    );
    expect(await policy(read)).toMatchObject({ kind: 'ask' });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0]?.[0].mode).toBe('yolo');
  });
});

describe('no host library carries the plugin’s decision', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const libraries = [
    'packages/execution-plane/src',
    'packages/agent-runtime/src',
    'packages/plugin-platform/src',
    'packages/harness/src',
    'apps/api/src/external-agent-approvals.ts',
    'apps/api/src/external-agent-memory.ts'
  ];

  function sources(relative: string): string[] {
    if (/\.(ts|tsx|mts)$/.test(relative))
      return /\.test\.|\/dist\//.test(relative) ? [] : [relative];
    return readdirSync(join(root, relative), { withFileTypes: true }).flatMap((entry) =>
      sources(`${relative}/${entry.name}`)
    );
  }

  it('only host composition entries supply it', () => {
    const offenders = libraries
      .flatMap(sources)
      .filter((path) =>
        /\bpermissionControl\b[^;]*from '@keeco\/plugins\/permission-control'/.test(
          readFileSync(join(root, path), 'utf8')
        )
      );
    expect(offenders).toEqual([]);
  });

  it('only the permission core predicts with the plugin rule', () => {
    const users = libraries
      .flatMap(sources)
      .filter((path) =>
        /\b(toolPermissionRule|modeRequiresToolApproval|permissionDisposition)\b/.test(
          readFileSync(join(root, path), 'utf8')
        )
      );
    expect(users).toEqual(['packages/execution-plane/src/capability-permissions-core.ts']);
  });
});

describe('external-agent approvals', () => {
  it('raises no card without a composed policy and leaves storage untouched', async () => {
    const untouched = () => {
      throw new Error('storage must not be touched');
    };
    const run = Object.assign(runWith('full_access'), {
      binding: { closureDigest: 'digest' },
      budget: { runDeadlineMs: null },
      leaseGeneration: 1,
      createdAt: new Date(),
      input: { sessionContext: { sessionId: 'session' } }
    });
    const approve = createExternalResourceApproval(
      { coordinate: untouched, query: untouched, transaction: untouched } as never,
      {
        getRun: async () => run,
        revalidateSessionRun: async () => ({ ok: true })
      } as never,
      undefined
    );
    await expect(
      approve(
        run,
        {
          id: 'approval',
          externalCallId: 'call',
          provider: 'codex',
          toolName: 'external.codex.file.write',
          arguments: { path: 'src/index.ts' },
          reason: '仅批准所展示的这一次文件修改；不授予终端或其他目录权限。'
        },
        new AbortController().signal
      )
    ).resolves.toBe(false);
  });
});

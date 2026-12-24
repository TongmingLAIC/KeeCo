import { describe, expect, it, vi } from 'vitest';
import { toolApprovalModes, type ToolApprovalMode } from '@keeco/contracts';
import {
  permissionDisposition,
  toolPermissionRule
} from '../packages/plugins/src/modules/permission-control/rule.js';
import { toolClass } from '../packages/plugins/src/modules/permission-control/classification.js';
import { permissionControl } from './helpers/permission-policy.js';

type Effect = 'none' | 'idempotent' | 'external-unknown';
type Facts = Parameters<typeof permissionControl.decide>[0];

const levels: readonly ToolApprovalMode[] = toolApprovalModes;
const effects: readonly Effect[] = ['none', 'idempotent', 'external-unknown'];
const granted = { kind: 'granted' } as const;
const missing = { kind: 'missing', reason: '「示例能力」尚未授权给当前智能体。' } as const;
const denied = { kind: 'denied', reason: 'provider_disabled' } as const;

function facts(overrides: Partial<Facts> = {}): Facts {
  return {
    mode: 'on_risk',
    revision: 3,
    sideEffect: 'none',
    risk: 'read',
    authorization: granted,
    ...overrides
  };
}

describe('the permission plugin owns the level table', () => {
  it.each(levels)('asks for an authorized read only under 始终询问 (%s)', (mode) => {
    const rule = toolPermissionRule({ mode, sideEffect: 'none', authority: 'granted' });
    expect(rule).toBe(mode === 'always_ask' ? 'ask' : 'allow');
    expect(permissionDisposition(rule)).toBe(mode === 'always_ask' ? 'ask' : 'allow');
  });

  // 2026-11-24: on_risk fell through to "ask" for reads, so one task raised 14 cards for
  // project.files.list, project.files.glob, project.files.search and project.files.read.
  it.each([
    'project.files.list',
    'project.files.glob',
    'project.files.search',
    'project.files.read'
  ])('raises no card for %s under 危险操作时询问', async () => {
    const { rule, decision } = await permissionControl.decide(facts({ mode: 'on_risk' }));
    expect(rule).toBe('mode');
    expect(decision).toEqual({ kind: 'allow', approvalRevision: 3 });
  });

  it.each(levels)('never lets %s replace a missing authorization', async (mode) => {
    for (const sideEffect of effects) {
      expect(toolPermissionRule({ mode, sideEffect, authority: 'missing' })).toBe('delegation');
    }
    const { rule, decision } = await permissionControl.decide(
      facts({ mode, authorization: missing })
    );
    expect(rule).toBe('delegation');
    expect(decision).toMatchObject({
      kind: 'ask',
      requiresAuthorization: true,
      approvalReason: 'delegation-required'
    });
  });

  it.each(levels)('keeps an explicit refusal final under %s', async (mode) => {
    for (const sideEffect of effects) {
      expect(toolPermissionRule({ mode, sideEffect, authority: 'denied' })).toBe('authority');
    }
    const { rule, decision } = await permissionControl.decide(
      facts({ mode, authorization: denied })
    );
    expect(rule).toBe('authority');
    expect(decision).toEqual({ kind: 'deny', reason: 'provider_disabled' });
  });

  it.each(levels)(
    'asks for a sourced mandatory confirmation under %s without a review',
    async (mode) => {
      const review = vi.fn();
      const { rule, decision } = await permissionControl.decide(
        facts({
          mode,
          sideEffect: 'external-unknown',
          mandatoryReason: '此操作必须由你逐次确认。',
          review
        })
      );
      expect(rule).toBe('mandatory');
      expect(decision).toMatchObject({ kind: 'ask', approvalReason: 'mandatory-confirmation' });
      expect(review).not.toHaveBeenCalled();
    }
  );

  it.each(levels)('lets session-internal operations through under %s', (mode) => {
    for (const sideEffect of effects) {
      const rule = toolPermissionRule({ mode, sideEffect, sessionOwned: true });
      expect(rule).toBe('session-owned');
      expect(permissionDisposition(rule)).toBe('allow');
    }
  });

  it.each(levels)('reuses a task grant under %s unless the level asks every time', (mode) => {
    const rule = toolPermissionRule({
      mode,
      sideEffect: 'external-unknown',
      taskCoversOperation: true
    });
    expect(rule).toBe(mode === 'always_ask' ? 'ask' : 'task-grant');
    expect(permissionDisposition(rule)).toBe(mode === 'always_ask' ? 'ask' : 'allow');
  });
});

describe('effectful operations with authorization in place', () => {
  it.each(['idempotent', 'external-unknown'] as const)(
    'asks without consulting a reviewer under 始终询问 and 修改时询问 (%s)',
    async (sideEffect) => {
      for (const mode of ['always_ask', 'on_demand'] as const) {
        const review = vi.fn(async () => ({ choice: 'allow' as const, reason: 'reviewed' }));
        // An ask that comes from the level alone is audited as the level, not as a separate rule.
        const { rule, decision } = await permissionControl.decide(
          facts({ mode, sideEffect, review })
        );
        expect(rule).toBe('mode');
        expect(decision).toMatchObject({ kind: 'ask', approvalReason: 'operation-confirmation' });
        expect(review).not.toHaveBeenCalled();
      }
    }
  );

  it('leaves the decision to the reviewer under 危险操作时询问, and asks when nobody reviews', async () => {
    const unreviewed = await permissionControl.decide(facts({ sideEffect: 'external-unknown' }));
    expect(unreviewed.rule).toBe('review');
    expect(unreviewed.decision).toMatchObject({
      kind: 'ask',
      approvalReason: 'operation-confirmation'
    });

    for (const choice of ['allow', 'ask', 'deny'] as const) {
      const { rule, decision } = await permissionControl.decide(
        facts({
          sideEffect: 'external-unknown',
          review: async () => ({ choice, reason: 'reviewed' })
        })
      );
      expect(rule).toBe('review');
      expect(decision.kind).toBe(choice);
    }
  });

  it.each(effects)('proceeds under 完全访问 (%s)', async (sideEffect) => {
    const review = vi.fn();
    const { decision } = await permissionControl.decide(
      facts({ mode: 'full_access', sideEffect, review })
    );
    expect(decision).toEqual({ kind: 'allow', approvalRevision: 3 });
    expect(review).not.toHaveBeenCalled();
  });

  it('lists exactly the effects each level lets through without a person', () => {
    expect(
      levels.map((mode) => [
        mode,
        effects.filter((sideEffect) => toolPermissionRule({ mode, sideEffect }) === 'allow')
      ])
    ).toEqual([
      ['always_ask', []],
      ['on_demand', ['none']],
      ['on_risk', ['none']],
      ['full_access', ['none', 'idempotent', 'external-unknown']]
    ]);
  });
});

describe('a tool is asked about for what it can change', () => {
  const tools = {
    observe: 'browser.read',
    session: 'browser.open',
    personal: 'todos.create',
    workspace: 'shell.run',
    external: 'browser.act'
  } as const;
  const quiet = (mode: ToolApprovalMode) =>
    Object.entries(tools)
      .filter(
        ([, tool]) => toolPermissionRule({ mode, sideEffect: 'external-unknown', tool }) === 'allow'
      )
      .map(([changes]) => changes);

  it('lets a level through exactly the classes it covers, whatever effect the tool declares', () => {
    expect(levels.map((mode) => [mode, quiet(mode)])).toEqual([
      ['always_ask', []],
      ['on_demand', ['observe', 'session']],
      ['on_risk', ['observe', 'session']],
      ['full_access', ['observe', 'session', 'personal', 'workspace', 'external']]
    ]);
  });

  it.each([
    'agent.executePlan',
    'browser.open',
    'browser.close',
    'computer.close',
    'shell.stop',
    'session.delegation.cancel',
    'notifications.markRead'
  ])('does not interrupt the default level for %s', async (tool) => {
    const { decision } = await permissionControl.decide(
      facts({ mode: 'on_demand', sideEffect: 'external-unknown', tool })
    );
    expect(decision.kind).toBe('allow');
  });

  it('classes a tool it has no row for by the declared effect', () => {
    expect(toolClass('mcp.example.search', 'none')).toBe('observe');
    expect(toolClass('mcp.example.send', 'idempotent')).toBe('external');
    expect(toolClass(undefined, 'external-unknown')).toBe('external');
    expect(toolClass('constructor', 'none')).toBe('observe');
  });

  it('keeps a missing authorization and a mandatory confirmation above the class', () => {
    const tool = 'browser.open';
    expect(
      toolPermissionRule({ mode: 'on_demand', sideEffect: 'none', tool, mandatory: true })
    ).toBe('mandatory');
    expect(
      toolPermissionRule({ mode: 'on_demand', sideEffect: 'none', tool, authority: 'missing' })
    ).toBe('delegation');
  });
});

describe('levels are the plugin’s vocabulary', () => {
  it('fails closed on a level it does not know', async () => {
    const unknown = 'yolo' as ToolApprovalMode;
    for (const sideEffect of effects) {
      expect(permissionDisposition(toolPermissionRule({ mode: unknown, sideEffect }))).toBe('ask');
    }
    expect((await permissionControl.decide(facts({ mode: unknown }))).decision).toMatchObject({
      kind: 'ask'
    });
  });

  it('applies its own default when a run carries no level', () => {
    for (const sideEffect of effects) {
      expect(toolPermissionRule({ mode: undefined, sideEffect })).toBe(
        toolPermissionRule({ mode: 'on_demand', sideEffect })
      );
    }
  });
});

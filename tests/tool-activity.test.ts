import { describe, expect, it } from 'vitest';
import { buildExecutionBinding, InMemoryRunStore } from '@keeco/agent-runtime';
import { NativeAgentTools } from '@keeco/execution-plane';
import { deriveSessionActivity } from '@keeco/session';

const bind = (tool: Record<string, unknown>) =>
  buildExecutionBinding({
    principal: {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      subject: { kind: 'user', id: 'user' },
      source: 'http-session',
      delegatedBy: null
    },
    agent: null,
    model: null,
    skills: [],
    tools: [
      {
        capability: 'opaque.internal',
        capabilityVersion: '1.0.0',
        plugin: null,
        operations: [],
        ...tool
      }
    ],
    budget: { maxCalls: 20, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 },
    compilerVersion: 'activity-test',
    targetRequirements: {
      networkPolicy: null,
      deploymentTarget: null,
      sandboxProvider: null
    }
  });

describe('a tool states its own activity where it is defined', () => {
  it('reaches the capability description beside the side effect', () => {
    const native = new NativeAgentTools({ store: new InMemoryRunStore() });
    expect(native.describeCapability('workspace.files.read')).toMatchObject({
      activity: 'fileRead'
    });
    expect(native.describeCapability('workspace.files.write')).toMatchObject({
      activity: 'fileWrite'
    });
    expect(native.describeCapability('project.process.run')).toMatchObject({ activity: 'command' });
    // A tool that states none carries none; the host does not guess one from its id.
    expect(native.describeCapability('workspace.files.mkdir')?.activity).toBeUndefined();
  });

  it('is sealed with the run and refused when it names no known activity', () => {
    expect(bind({ activity: 'fileRead' }).tools[0]).toMatchObject({ activity: 'fileRead' });
    expect(bind({}).tools[0]?.activity).toBeUndefined();
    expect(() => bind({ activity: 'teleport' })).toThrow(/tool\.activity/);
    expect(() => bind({ operationActivities: { read: 'teleport' } })).toThrow(
      /operationActivities/
    );
  });

  it('decides the activity of a call without regard to the tool id', () => {
    expect(
      deriveSessionActivity({
        tool: 'opaque.internal',
        toolActivity: 'fileRead',
        detail: { parameters: { path: 'src/a.ts' } }
      })
    ).toMatchObject({ action: 'fileRead', target: 'src/a.ts' });
    // The declaration outranks what the id was once known to do.
    expect(
      deriveSessionActivity({ tool: 'workspace.files.read', toolActivity: 'command' }).action
    ).toBe('command');
    // A value that is no activity is no declaration.
    expect(
      deriveSessionActivity({ tool: 'workspace.files.read', toolActivity: 'teleport' }).action
    ).toBe('fileRead');
    expect(deriveSessionActivity({ tool: 'opaque.internal' }).action).toBe('tool');
  });
});

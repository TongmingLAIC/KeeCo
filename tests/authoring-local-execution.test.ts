import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { createLocalAuthoringBrowser } from '../apps/api/src/local-authoring-browser.js';
import { createLocalAuthoringComputer } from '../apps/api/src/local-authoring-computer.js';
import { createAuthoringCodingExecution } from '../packages/execution-plane/src/authoring-coding.js';
import type { AuthoringToolSession } from '../packages/execution-plane/src/authoring-execution.js';

// Explicit integration run: real containers/headless browser/native window,
// temporary in-memory stores and fixture directories, no daily business DB.
const actor = { tenantId: newEntityId(), userId: newEntityId(), sessionId: newEntityId() };
const subjectId = newEntityId();
const options = { authorize: async () => {}, subjectId: async () => subjectId };
const enabled = process.env.KEECO_AUTHORING_REAL_TESTS === '1';
describe.runIf(enabled)('real local authoring executors', () => {
  it('executes Coding in the installed container and returns actual stdout', async () => {
    const port = createAuthoringCodingExecution(options);
    const signal = AbortSignal.timeout(60_000);
    const session = await port.open({
      actor,
      policy: { tools: ['workspace.files.write', 'project.process.run'], maxToolCalls: 3 },
      signal
    });
    try {
      await session.invoke(
        'workspace.files.write',
        { path: 'main.js', text: 'console.log(6 * 7)' },
        'write',
        signal
      );
      const result = (await session.invoke(
        'project.process.run',
        { command: ['node', 'main.js'] },
        'run',
        signal
      )) as { exitCode: number; stdout: { text: string } };
      expect(result.exitCode).toBe(0);
      expect(JSON.stringify(result.stdout)).toContain('42');
    } finally {
      await session.close();
    }
  }, 65_000);

  it('edits a disposable Browser fixture through real observed references', async () => {
    const port = createLocalAuthoringBrowser(options),
      signal = AbortSignal.timeout(45_000);
    const session = await port.open({
      actor,
      policy: {
        tools: ['browser.open', 'browser.act', 'browser.observe'],
        maxToolCalls: 4,
        browserFixture: { html: '<!doctype html><label>Name<input aria-label="Name"></label>' }
      },
      signal
    });
    try {
      const opened = (await session.invoke('browser.open', {}, 'open', signal)) as {
        opened: boolean;
        observation: Observation;
      };
      expect(opened.opened).toBe(true);
      await edit(session, 'browser', opened.observation, signal);
      const observed = await session.invoke('browser.observe', {}, 'observe', signal);
      expect(JSON.stringify(observed)).toContain('authoring-verified');
    } finally {
      await session.close();
    }
  }, 50_000);

  it.runIf(process.env.KEECO_AUTHORING_NATIVE_TESTS === '1')(
    'uses an owned window on this Mac and refuses desktop takeover or global keys',
    async () => {
      const port = createLocalAuthoringComputer(options),
        signal = AbortSignal.timeout(90_000);
      const session = await port.open({
        actor,
        policy: {
          tools: ['computer.open', 'computer.act', 'computer.observe'],
          maxToolCalls: 4,
          computerFixture: { text: 'temporary fixture' }
        },
        signal
      });
      try {
        await expect(
          session.invoke('computer.open', { appRef: 'com.apple.finder' }, 'wrong-app', signal)
        ).rejects.toThrow('host_context');
        const opened = (await session.invoke('computer.open', {}, 'open', signal)) as {
          opened: boolean;
          observation: Observation;
        };
        if (!opened.opened) process.stderr.write(JSON.stringify(opened));
        expect(opened.opened, JSON.stringify(opened)).toBe(true);
        expect(JSON.stringify(opened.observation)).not.toContain('AXMenu');
        await expect(
          session.invoke(
            'computer.act',
            {
              action: {
                kind: 'activate',
                target: {
                  observationId: opened.observation.observationId,
                  revision: opened.observation.revision,
                  targetRef: 'outside-window'
                }
              }
            },
            'outside-target',
            signal
          )
        ).rejects.toThrow('out_of_scope');
        await expect(
          session.invoke(
            'computer.act',
            { action: { kind: 'key', keys: ['cmd+q'] } },
            'global-key',
            signal
          )
        ).rejects.toThrow('action_unavailable');
        await edit(session, 'computer', opened.observation, signal);
        const observed = await session.invoke('computer.observe', {}, 'observe', signal);
        expect(JSON.stringify(observed)).toContain('authoring-verified');
      } finally {
        await session.close();
      }
    },
    95_000
  );
});

type Observation = {
  observationId: string;
  revision: number;
  parts: {
    nodes?: {
      ref: string;
      role?: string;
      axRole?: string;
      name?: string;
      value?: string;
      children?: unknown[];
    }[];
  }[];
};
async function edit(
  session: AuthoringToolSession,
  family: 'browser' | 'computer',
  observation: Observation,
  signal: AbortSignal
) {
  const nodes = observation.parts.flatMap((part) => part.nodes ?? []);
  const target = nodes.find((node) =>
    /text(box|area)|AXTextArea/i.test(node.role ?? node.axRole ?? '')
  );
  expect(target, JSON.stringify(nodes)).toBeDefined();
  const result = (await session.invoke(
    `${family}.act`,
    {
      action: {
        kind: 'set_text',
        mode: 'replace',
        text: 'authoring-verified',
        target: {
          observationId: observation.observationId,
          revision: observation.revision,
          targetRef: target!.ref
        }
      }
    },
    'act',
    signal
  )) as { receipt: { execution: string; effect: string }; error?: unknown };
  expect(result.error).toBeUndefined();
  expect(result.receipt.execution).toBe('completed');
}

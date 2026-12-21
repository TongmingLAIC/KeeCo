import { describe, expect, it } from 'vitest';
import { deriveSessionActivity, withSessionActivity } from '@keeco/session';
import { officeSessionActivity } from '../packages/plugins/src/modules/office/session-activity.js';
import { sessionActivitySchema } from '@keeco/contracts';

it('reads a standard business verdict only from the settled event metadata', () => {
  const toolOutcome = { label: '需核对', summary: '结果已保存', tone: 'warning' };
  expect(
    deriveSessionActivity({
      tool: 'opaque',
      status: 'succeeded',
      toolActivity: 'resourceRead',
      toolOutcome
    })
  ).toMatchObject({ action: 'resourceRead', outcome: toolOutcome });
  expect(
    deriveSessionActivity({
      tool: 'opaque',
      status: 'failed',
      toolOutcome
    }).outcome
  ).toBeUndefined();
  expect(
    deriveSessionActivity({
      tool: 'opaque',
      status: 'succeeded',
      receipt: { parameters: { toolOutcome } }
    }).outcome
  ).toBeUndefined();
});
describe('server-owned activity facts', () => {
  it('uses only the approved origin as the download activity target', () => {
    const activity = (url: string) =>
      deriveSessionActivity({
        tool: 'device.downloads.start',
        status: 'succeeded',
        detail: JSON.stringify({
          parameters: JSON.stringify({ url, name: 'records.pdf' }),
          output: { status: 'completed' }
        })
      });
    const result = activity('https://Example.org/private-id/report.pdf');
    expect(result.target).toBe('https://example.org');
    expect(JSON.stringify(result)).not.toContain('private-id');
    for (const url of [
      'https://example.org/path?token=secret',
      'https://user:secret@example.org/x',
      'https://127.0.0.1/x'
    ])
      expect(activity(url).target).toBeUndefined();
    expect(
      deriveSessionActivity({
        tool: 'web.fetch',
        receipt: { parameters: { url: 'https://example.org/public/report.pdf' } }
      }).target
    ).toBe('https://example.org/public/report.pdf');
  });
  it('extracts action, target and query without relying on display strings', () => {
    const activity = deriveSessionActivity({
      tool: 'web.search',
      status: 'running',
      detail: JSON.stringify({
        parameters: JSON.stringify({ query: 'Session 流式输出', url: 'https://example.test' })
      })
    });
    expect(activity).toMatchObject({
      version: 1,
      action: 'search',
      target: 'https://example.test',
      query: 'Session 流式输出',
      source: 'call'
    });
    expect(sessionActivitySchema.safeParse(activity).success).toBe(true);
  });
  it('maps project discovery and reads to file activities in live and historical receipts', () => {
    for (const [tool, action] of [
      ['list', 'fileFind'],
      ['glob', 'fileFind'],
      ['search', 'fileFind'],
      ['read', 'fileRead']
    ]) {
      const activity = deriveSessionActivity({
        tool: 'workspace.files.' + tool,
        detail: {
          parameters: {
            prefix: 'src',
            pattern: '*.ts',
            path: tool === 'read' ? 'src/main.ts' : undefined
          }
        }
      });
      expect(activity).toMatchObject({ action, target: tool === 'read' ? 'src/main.ts' : 'src' });
    }
  });
  it('classifies native project changes and commands instead of generic tool use', () => {
    for (const [tool, action] of [
      ['project.files.write', 'fileWrite'],
      ['project.files.edit', 'fileWrite'],
      ['project.files.remove', 'fileWrite'],
      ['project.files.remove_node', 'fileWrite'],
      ['project.process.run', 'command'],
      ['project.shell.run', 'command']
    ] as const) {
      const activity = deriveSessionActivity({
        tool,
        status: 'succeeded',
        detail: JSON.stringify({ parameters: JSON.stringify({ path: 'src/main.ts' }) })
      });
      expect(activity).toMatchObject({ action, identity: tool, source: 'call' });
      expect(sessionActivitySchema.safeParse(activity).success).toBe(true);
    }
  });
  it('names the command a command call ran, given as one script or as an argv', () => {
    const run = (parameters: unknown) =>
      deriveSessionActivity({
        tool: 'project.shell.run',
        status: 'succeeded',
        detail: JSON.stringify({ parameters: JSON.stringify(parameters) })
      }).target;
    expect(run({ script: 'echo "=== pwd ===";  pwd' })).toBe('echo "=== pwd ==="; pwd');
    expect(run({ command: ['mvn', '-v'] })).toBe('mvn -v');
    expect(run({ command: ['mvn', 3] })).toBeUndefined();
    expect(run({ command: 'x'.repeat(300) })).toHaveLength(110);
    // An argument named command means nothing for a call that is not a command.
    expect(
      deriveSessionActivity({
        tool: 'skill_creator_create',
        detail: { parameters: { command: 'x' } }
      }).target
    ).toBeUndefined();
  });
  it('updates from pending input to settled output without converting prose into success', () => {
    const base = {
      tool: 'plugin.native-id',
      receipt: {
        parameters: { operation: 'text.normalize', arguments: { text: ' hello ' } },
        output: { text: 'hello' }
      }
    };
    expect(deriveSessionActivity({ ...base, status: 'running' }).result).toBeUndefined();
    expect(deriveSessionActivity({ ...base, status: 'succeeded' })).toMatchObject({
      action: 'normalize',
      result: 'hello'
    });
    expect(deriveSessionActivity({ ...base, status: 'failed' }).result).toBeUndefined();
  });
  it('retains adopted skill and plugin metadata and makes no execution claim', () => {
    expect(
      deriveSessionActivity({
        lastEventType: 'skill.applied',
        detail: JSON.stringify({
          skillId: 'private-id',
          revisionId: 'private-revision',
          adoption: 'prompt_context'
        })
      }).name
    ).toBeUndefined();
    expect(
      deriveSessionActivity({
        lastEventType: 'skill.applied',
        title: '载入技能 id',
        detail: JSON.stringify({
          skillId: 'id',
          name: '代码审查',
          description: '检查源码与流程',
          adoption: 'prompt_context'
        })
      })
    ).toMatchObject({
      action: 'skillLoad',
      name: '代码审查',
      description: '检查源码与流程',
      source: 'skill'
    });
    expect(
      deriveSessionActivity({
        detail: JSON.stringify({ pluginId: 'text-tools', adoption: 'execution_binding' })
      })
    ).toMatchObject({ action: 'pluginLoad', name: 'text-tools' });
  });
  it('does not guess shell semantics, expose model schemas or execute result markup', () => {
    expect(
      deriveSessionActivity({
        tool: 'exec_command',
        receipt: { parameters: { command: 'echo rm read search' }, output: 'success' }
      })
    ).toMatchObject({ action: 'command' });
    expect(
      deriveSessionActivity({
        tool: 'model.generate',
        status: 'succeeded',
        receipt: { output: { text: 'internal reply' } }
      }).result
    ).toBeUndefined();
    expect(
      deriveSessionActivity({
        tool: 'unknown',
        status: 'succeeded',
        receipt: { output: '<script>x</script>' }
      }).result
    ).toBe('<script>x</script>');
  });
  it('enriches historical snapshots without changing identity or lifecycle', () => {
    const item = {
      kind: 'call' as const,
      itemId: 'c',
      sessionId: 's',
      parentItemId: null,
      revision: 4,
      throughCursor: 'opaque',
      audience: 'members' as const,
      payload: {
        tool: 'files.read',
        status: 'succeeded',
        receipt: { parameters: { path: '/src/a.ts' } }
      }
    };
    expect(withSessionActivity(item)).toMatchObject({
      ...item,
      payload: { ...item.payload, activity: { action: 'fileRead', target: '/src/a.ts' } }
    });
    expect(item.payload).not.toHaveProperty('activity');
  });
});

it('preserves declared tool display without deriving labels from identifiers or arguments', () => {
  const toolDisplay = { provider: 'Skill Creator', operation: 'create' };
  expect(deriveSessionActivity({ tool: 'skill_creator_create', toolDisplay })).toMatchObject({
    identity: 'skill_creator_create',
    toolDisplay,
    action: 'tool'
  });
  expect(
    deriveSessionActivity({ tool: 'skill_creator_create', detail: { parameters: { toolDisplay } } })
      .toolDisplay
  ).toBeUndefined();
  expect(
    deriveSessionActivity({
      tool: 'skill_creator_create',
      toolDisplay: { provider: 42, operation: 'create' }
    }).toolDisplay
  ).toBeUndefined();
});
it('normalizes native and historical Office receipts to shared file activity', () => {
  const documentId = '01a151f6-5bb2-71f7-b355-2b64da0f55ed';
  const value = { documentId, sourceName: '开源创新实验场.pptx', version: 3 };
  for (const [tool, parameters, action] of [
    ['office.transact', {}, 'fileWrite'],
    ['office.use', { operation: 'transact', arguments: { documentId } }, 'fileWrite'],
    ['plugin.keeco-office', { operation: 'render', arguments: { documentId } }, 'fileRead']
  ] as const) {
    const activity = deriveSessionActivity(
      { tool, status: 'succeeded', receipt: { parameters, output: { isError: false, value } } },
      officeSessionActivity
    );
    expect(sessionActivitySchema.safeParse(activity).success).toBe(true);
    expect(activity).toMatchObject({ action, target: value.sourceName, targetId: documentId });
  }
  const proposal = deriveSessionActivity(
    {
      tool: 'office.use',
      status: 'succeeded',
      receipt: {
        parameters: { operation: 'transact', arguments: { documentId } },
        output: { ...value, proposalId: 'proposal', status: 'pending' }
      }
    },
    officeSessionActivity
  );
  expect(proposal.action).toBe('tool');
  const failed = deriveSessionActivity(
    { tool: 'office.transact', status: 'failed', receipt: { output: value } },
    officeSessionActivity
  );
  expect(failed.action).toBe('fileWrite');
  expect(failed.targetId).toBeUndefined();
  expect(failed.target).toBeUndefined();
});

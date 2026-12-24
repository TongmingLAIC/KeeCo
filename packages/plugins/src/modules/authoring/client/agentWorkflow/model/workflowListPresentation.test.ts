import { describe, expect, it } from 'vitest';
import {
  presentWorkflowActor,
  presentWorkflowAttention,
  presentWorkflowDescription,
  presentWorkflowDraft,
  presentWorkflowGraph,
  presentWorkflowGraphLines,
  presentWorkflowReleaseStatus,
  presentWorkflowUpdatedLine,
  presentWorkflowUsage,
  workflowMatchesDirectory,
  shortenWorkflowActorId,
  workflowMatchesKeyword,
  workflowUsersById
} from './workflowListPresentation';

describe('workflowListPresentation', () => {
  it('treats the factory placeholder as an empty goal', () => {
    expect(presentWorkflowDescription('描述这个工作流要完成的目标')).toBe('尚未填写目标');
    expect(presentWorkflowDescription('  ')).toBe('尚未填写目标');
    expect(presentWorkflowDescription('报销制度问答')).toBe('报销制度问答');
  });

  it('prefers display names and shortens raw actor ids', () => {
    const users = workflowUsersById([
      {
        id: 'C3TZ7Xkovw8H',
        email: 'lihua@example.com',
        displayName: '李华'
      }
    ]);
    expect(presentWorkflowActor('C3TZ7Xkovw8H', users)).toEqual({
      label: '李华',
      detail: 'lihua@example.com'
    });
    expect(presentWorkflowActor('C3TZ7Xkovw8H')).toEqual({
      label: 'C3TZ…vw8H'
    });
    expect(presentWorkflowActor(undefined).label).toBe('—');
    expect(shortenWorkflowActorId('short')).toBe('short');
  });

  it('resolves the current operator when the member directory is empty', () => {
    const users = workflowUsersById(undefined, {
      id: 'C3TZ7Xkovw8H',
      name: 'Current User',
      email: 'current.user@example.com'
    });
    expect(presentWorkflowActor('C3TZ7Xkovw8H', users)).toEqual({
      label: 'Current User',
      detail: 'current.user@example.com'
    });
  });

  it('uses email as the visible name when display name is empty', () => {
    const users = workflowUsersById([
      {
        id: 'user-1',
        email: 'ops@example.com',
        displayName: '  '
      }
    ]);
    expect(presentWorkflowActor('user-1', users)).toEqual({
      label: 'ops@example.com'
    });
  });

  it('hides start/end chips when the draft has authored nodes', () => {
    const graph = presentWorkflowGraph({
      nodeCount: 5,
      kinds: [
        { kind: 'ModelCall', count: 2 },
        { kind: 'Condition', count: 1 },
        { kind: 'Start', count: 1 },
        { kind: 'End', count: 1 }
      ]
    });
    expect(graph).toEqual({
      nodeCount: 5,
      empty: false,
      chips: [
        { kind: 'ModelCall', label: '大模型调用', count: 2 },
        { kind: 'Condition', label: '条件分支', count: 1 }
      ]
    });
  });

  it('marks a start/end-only draft as empty', () => {
    const graph = presentWorkflowGraph({
      nodeCount: 2,
      kinds: [
        { kind: 'Start', count: 1 },
        { kind: 'End', count: 1 }
      ]
    });
    expect(graph.empty).toBe(true);
    expect(graph.chips.map((chip) => chip.label)).toEqual(['开始', '结束']);
  });

  it('matches node labels and catalog facts in search', () => {
    const workflow = {
      id: 'wf-1',
      name: '第一个工作流',
      description: '描述这个工作流要完成的目标',
      version: 1,
      releaseStatus: 'not_released' as const,
      attention: 'issues' as const,
      issueCount: 2,
      usage: { total: 12, failed: 1, active: 0 },
      graph: {
        nodeCount: 3,
        kinds: [
          { kind: 'Start', count: 1 },
          { kind: 'ModelCall', count: 1 },
          { kind: 'End', count: 1 }
        ]
      }
    };
    expect(workflowMatchesKeyword(workflow, '大模型')).toBe(true);
    expect(workflowMatchesKeyword(workflow, '尚未填写')).toBe(true);
    expect(workflowMatchesKeyword(workflow, '未发布')).toBe(true);
    expect(workflowMatchesKeyword(workflow, '待处理')).toBe(true);
    expect(workflowMatchesKeyword(workflow, '审批')).toBe(false);
    const users = workflowUsersById([
      {
        id: 'user-1',
        email: 'lihua@example.com',
        displayName: '李华'
      }
    ]);
    expect(workflowMatchesKeyword(workflow, 'lihua@example.com', users)).toBe(false);
    expect(
      workflowMatchesKeyword({ ...workflow, createdBy: 'user-1' }, 'lihua@example.com', users)
    ).toBe(true);
  });

  it('presents release, attention, and usage without inventing counts', () => {
    expect(presentWorkflowReleaseStatus('stable')).toEqual({
      label: '正式版已发布',
      color: 'success'
    });
    expect(
      presentWorkflowAttention({ id: 'wf-1', name: 'A', version: 1, attention: 'empty' })
    ).toEqual({
      label: '尚未编排',
      color: 'warning'
    });
    expect(
      presentWorkflowAttention({
        id: 'wf-1',
        name: 'A',
        version: 1,
        attention: 'issues',
        issueCount: 3
      })
    ).toEqual({
      label: '3 项待处理',
      color: 'error'
    });
    expect(presentWorkflowUsage(undefined).label).toBe('—');
    expect(presentWorkflowUsage({ total: 0, failed: 0, active: 0 }).label).toBe('尚未使用');
    expect(presentWorkflowUsage({ total: 12, failed: 1, active: 0 })).toEqual({
      label: '12 次',
      detail: '1 次失败',
      color: 'error'
    });
  });

  it('names an unknown attention code instead of leaking it', () => {
    expect(
      presentWorkflowAttention({
        id: 'wf-1',
        name: 'A',
        version: 1,
        attention: 'future_attention' as never
      })
    ).toEqual({ label: '草稿状态未知' });
  });

  it('keeps saved drafts, checks, and node kinds as separate directory facts', () => {
    expect(presentWorkflowDraft({ version: 18 })).toEqual({
      lines: ['已保存 · 修订 18', '尚未检查']
    });
    expect(presentWorkflowDraft({ version: 9, attention: 'ready' })).toEqual({
      lines: ['检查通过']
    });
    expect(
      presentWorkflowGraphLines({
        nodeCount: 7,
        kinds: [
          { kind: 'Start', count: 1 },
          { kind: 'PluginCall', count: 1 },
          { kind: 'ModelCall', count: 1 },
          { kind: 'End', count: 1 }
        ]
      })
    ).toEqual({ count: '7 个', detail: '插件调用 / 大模型调用' });
    expect(
      presentWorkflowGraphLines({
        nodeCount: 2,
        kinds: [
          { kind: 'Start', count: 1 },
          { kind: 'End', count: 1 }
        ]
      }).count
    ).toBeUndefined();
    expect(presentWorkflowUpdatedLine('林晓', '11-05 10:42')).toBe('林晓 · 11-05 10:42');
    expect(
      workflowMatchesDirectory(
        {
          id: 'wf-1',
          name: '文档问答',
          version: 1,
          releaseStatus: 'stable',
          attention: 'issues',
          issueCount: 2
        },
        { keyword: '文档', release: 'stable', attention: 'issues' }
      )
    ).toBe(true);
    expect(
      workflowMatchesDirectory(
        { id: 'wf-1', name: '文档问答', version: 1, releaseStatus: 'not_released' },
        { keyword: '', release: 'all', attention: 'unchecked' }
      )
    ).toBe(true);
  });
});

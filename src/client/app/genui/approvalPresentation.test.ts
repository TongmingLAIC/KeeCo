/**
 * Pending approvals described in the user's terms.
 *
 * What is asserted: an approval names the action and the real target, lists
 * the concrete changes instead of raw parameters, explains the reason in the
 * terms of the mode that asked, and only actionable pending calls qualify.
 */

import { describe, expect, it } from 'vitest';
import { createdAutomationTaskId } from '@keeco/plugins/automation/client/sessionApproval';
import { describeApproval, describeApprovalResult, pendingApprovals } from './approvalPresentation';
import type { SessionItemView } from '../session/types';

const item = (itemId: string, payload: unknown, kind: SessionItemView['kind'] = 'call') =>
  ({
    itemId,
    sessionId: 's1',
    kind,
    parentItemId: null,
    revision: 1,
    throughCursor: 'cur-1',
    audience: 'members',
    payload
  }) as SessionItemView;

const digest = 'a'.repeat(64);

const officeEdit = (commands: unknown[], mode = 'on_demand') =>
  item('call:edit', {
    tool: 'office.use',
    status: 'intended',
    runId: 'run-1',
    callId: 'edit',
    approval: { status: 'pending', requestDigest: digest, mode },
    receipt: {
      parameters: { operation: 'transact', arguments: { documentId: 'doc-1', commands } }
    }
  });

const uploaded = item('call:upload', {
  tool: 'office.use',
  status: 'succeeded',
  receipt: { output: { documentId: 'doc-1', sourceName: '季度报告.docx' } }
});

describe('describeApproval', () => {
  it('shows the computed time, the calendar and the overlaps of a calendar change', () => {
    const parameters = {
      sourceId: 'source',
      eventId: 'event',
      changes: {
        time: {
          kind: 'timed',
          startsAt: '2026-12-23T02:00:00.000Z',
          endsAt: '2026-12-23T03:00:00.000Z',
          timeZone: 'Asia/Shanghai'
        }
      },
      onConflict: 'continue',
      prepared: {
        calendar: '飞书日历',
        external: true,
        title: '项目会',
        startsAt: '2026-12-23T01:00:00.000Z',
        endsAt: '2026-12-23T02:00:00.000Z',
        participants: ['Ada', 'Lin'],
        conflicts: [
          {
            eventId: 'other',
            title: '一对一',
            startsAt: '2026-12-23T02:30:00.000Z',
            endsAt: '2026-12-23T03:00:00.000Z'
          }
        ]
      }
    };
    const request = describeApproval(
      item('call:agenda', {
        tool: 'agenda.events.update',
        status: 'intended',
        runId: 'run-1',
        callId: 'agenda',
        approval: { status: 'pending', requestDigest: digest, mode: 'on_demand' },
        receipt: { parameters }
      }),
      []
    )!;
    expect(request).toMatchObject({ action: '修改日程', target: '项目会', more: 0 });
    const clock = (iso: string) =>
      new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    expect(request.changes[0]).toMatch(
      new RegExp(`${clock('2026-12-23T01:00:00Z')}.+→.+${clock('2026-12-23T02:00:00Z')}`)
    );
    expect(request.changes.slice(1)).toEqual([
      '参与人：Ada、Lin',
      '日历：飞书日历',
      expect.stringMatching(/^时间重叠：一对一 /)
    ]);
  });

  it('lists what a batch of todo changes asks for, and all of it when it is long', () => {
    const describeChanges = (updates: unknown[]) =>
      describeApproval(
        item('call:todos', {
          tool: 'todos.update',
          status: 'intended',
          runId: 'run-1',
          callId: 'todos',
          approval: { status: 'pending', requestDigest: digest, mode: 'always_ask' },
          receipt: { parameters: { updates } }
        }),
        []
      )!;
    const change = (title: string) => ({
      id: 'todo',
      title,
      expectedRevision: 1,
      completed: true,
      details: { due: { kind: 'date', value: '2026-12-25' }, tags: [] }
    });
    expect(describeChanges([change('周报')])).toMatchObject({
      action: '修改待办',
      target: '周报',
      changes: ['状态：已完成', '截止时间：2026-12-25', '标签：无'],
      more: 0
    });
    const batch = describeChanges(['甲', '乙', '丙', '丁', '戊'].map(change));
    expect(batch).toMatchObject({ target: '5 项待办', more: 1 });
    expect(batch.changes[0]).toBe('甲；状态：已完成；截止时间：2026-12-25；标签：无');
    expect(batch.fileContent).toContain('戊；状态：已完成');
  });

  it.each([
    ['office.create', '全景', 'pptx', '全景.pptx', []],
    ['office.use', '报告.docx', 'docx', '报告.docx', []],
    ['office.create', '报告.DOCX', 'docx', '报告.DOCX', []],
    ['office.create', '计划', 'xlsx', '计划.xlsx', []],
    ['office.create', '说明', 'markdown', '说明.md', []],
    ['office.create', '记录', 'text', '记录.txt', []],
    ['office.create', '文档', 'future', '文档', ['格式：FUTURE']],
    ['office.export', '报告', 'docx', '报告', ['格式：DOCX']]
  ])(
    'keeps file format visible without a redundant create row: %s %s %s',
    (tool, title, format, target, changes) => {
      const pending = item('create', {
        tool,
        status: 'intended',
        runId: 'run',
        callId: 'create',
        approval: { status: 'pending', requestDigest: digest },
        receipt: {
          parameters:
            tool === 'office.use'
              ? { operation: 'create', arguments: { title, format } }
              : { title, format }
        }
      });
      expect(describeApproval(pending, [])).toMatchObject({
        target,
        changes,
        requestDigest: digest
      });
    }
  );

  it('shows the entire script, working directory and exact allowed hosts for project shell approvals', () => {
    const script = 'echo first\n' + '# padding\n'.repeat(25) + 'echo last';
    const pending = item('shell', {
      tool: 'shell.run',
      status: 'intended',
      runId: 'run',
      callId: 'shell',
      approval: { status: 'pending', requestDigest: digest },
      receipt: {
        parameters: { projectId: 'project', cwd: 'src', httpsHosts: ['github.com'], script }
      }
    });
    expect(describeApproval(pending, [])).toMatchObject({
      target: 'src',
      fileContent: script,
      reason: '脚本将在当前会话的工作范围内执行，文件改动会直接保存。',
      changes: ['网络 · github.com'],
      more: 0
    });
  });
  it.each([
    ['operation-confirmation', '自动审查超过 60 秒未完成，请确认本次操作。'],
    ['operation-confirmation', '此操作将向外部收件人发送文件，请确认收件人。'],
    ['delegation-required', '当前任务仅授权读取这个文件夹，需要授权写入。']
  ])('shows the persisted actual reason for %s', (reason, explanation) => {
    const pending = officeEdit([{ type: 'insertParagraph', text: '计划' }], 'on_risk');
    const payload = pending.payload as Record<string, unknown>;
    payload.approval = { ...(payload.approval as object), reason, explanation };
    expect(describeApproval(pending, [uploaded])?.reason).toBe(explanation);
  });

  it('preserves mandatory confirmation reason after durable projection', () => {
    const request = describeApproval(
      item('mandatory', {
        tool: 'files.read',
        status: 'intended',
        runId: 'run',
        callId: 'call',
        approval: {
          status: 'pending',
          requestDigest: digest,
          mode: 'full_access',
          reason: 'mandatory-confirmation'
        },
        receipt: { parameters: { path: '/document' } }
      }),
      []
    );
    expect(request?.reason).toContain('此操作需要逐次确认。');
  });
  it('attributes memory to the executor and preserves exact disclosure and write previews', () => {
    const text = '偏好\n<script>reference</script>\n'.repeat(100);
    const approval = (tool: string, parameters: unknown) =>
      describeApproval(
        item('memory', {
          tool,
          status: 'intended',
          runId: 'run',
          callId: 'tool:memory',
          approval: { callId: 'memory', status: 'pending', requestDigest: digest },
          receipt: { parameters }
        }),
        []
      );
    expect(
      approval('external.codex.memory.read', {
        provider: 'claude-code',
        scope: '个人记忆',
        content: text
      })
    ).toMatchObject({
      action: 'Codex · 读取记忆',
      target: '个人记忆',
      callId: 'memory',
      fileContent: text,
      more: 0,
      reason: expect.stringContaining('模型服务')
    });
    expect(
      approval('external.claude-code.memory.write', {
        scope: '项目记忆',
        before: text,
        after: text + '更新'
      })
    ).toMatchObject({
      action: 'Claude Code · 更新记忆',
      target: '项目记忆',
      fileChange: { before: text, after: text + '更新' },
      more: 0
    });
  });

  it('keeps a native file write fully reviewable and explains create versus replacement', () => {
    const content = 'first line\nsecond line\n'.repeat(100);
    const request = (expectedVersion: number) =>
      describeApproval(
        item('write', {
          tool: 'workspace.files.write',
          status: 'intended',
          runId: 'run',
          callId: 'write',
          approval: { status: 'pending', requestDigest: digest },
          receipt: { parameters: { path: 'notes.md', content, expectedVersion } }
        }),
        []
      );
    expect(request(0)).toMatchObject({
      fileContent: content,
      target: 'notes.md',
      changes: ['新建文件', '文件版本发生变化时，本次写入将被拒绝。']
    });
    expect(request(3)?.changes).toContain('替换文件内容');
    expect(request(3)?.changes.join(' ')).not.toContain('expectedVersion');
  });
  it('attributes an external file approval to its registered executor, not a payload label', () => {
    const request = describeApproval(
      item('external', {
        tool: 'external.codex.file.edit',
        status: 'intended',
        runId: 'run',
        callId: 'edit',
        approval: { status: 'pending', requestDigest: digest },
        receipt: {
          parameters: { provider: 'workbuddy', path: 'code.ts', before: 'old', after: 'new' }
        }
      }),
      []
    );
    expect(request?.action).toBe('Codex · 修改文件');
  });
  it('shows exact external file contents without flattening or truncating code', () => {
    const after = 'export const answer = 2;\n'.repeat(100);
    const approval = describeApproval(
      item('external-file', {
        tool: 'external.workbuddy.file.edit',
        status: 'intended',
        runId: 'run',
        callId: 'tool:file-call',
        approval: { callId: 'file-call', status: 'pending', requestDigest: digest },
        detail: JSON.stringify({
          parameters: JSON.stringify({
            provider: 'workbuddy',
            path: 'code.ts',
            before: 'old\n',
            after
          })
        })
      }),
      []
    );
    expect(approval).toMatchObject({
      action: 'WorkBuddy · 修改文件',
      target: 'code.ts',
      callId: 'file-call',
      fileChange: { before: 'old\n', after },
      changes: [],
      more: 0
    });
  });
  it('uses the approval request identity while retaining the tool ledger identity', () => {
    const native = item('native-call:run:tool:runtime-call', {
      tool: 'files.write',
      runId: 'run',
      callId: 'tool:runtime-call',
      status: 'intended',
      approval: {
        callId: 'runtime-call',
        status: 'pending',
        requestDigest: digest,
        mode: 'always_ask'
      },
      detail: JSON.stringify({ parameters: JSON.stringify({ path: 'notes.md' }) })
    });
    expect(describeApproval(native, [])).toMatchObject({
      callId: 'runtime-call',
      requestDigest: digest
    });
    expect((native.payload as Record<string, unknown>).callId).toBe('tool:runtime-call');
  });
  it('describes saving a new research report without exposing internal parameters', () => {
    const request = describeApproval(
      item('report', {
        tool: 'report.html',
        runId: 'run-1',
        callId: 'report',
        status: 'intended',
        approval: { status: 'pending', requestDigest: digest },
        receipt: {
          parameters: {
            title: '研发进展',
            date: '2026-10-12',
            scope: '两个发布页',
            summary: '有来源的总结',
            name: 'report.html',
            round: 2
          }
        }
      }),
      []
    );
    expect(request).toMatchObject({
      action: '保存研究报告',
      target: '研发进展',
      changes: ['报告日期：2026-10-12', '研究范围：两个发布页', '摘要：有来源的总结']
    });
    expect(request?.reason).toContain('新的 HTML 报告');
  });
  it('shows the exact schedule, scope and unattended permission being approved', () => {
    const request = describeApproval(
      item('schedule', {
        tool: 'automation.create',
        status: 'intended',
        runId: 'run-1',
        callId: 'schedule',
        approval: { status: 'pending', requestDigest: digest },
        receipt: {
          parameters: {
            task: {
              name: 'Agent 周报',
              prompt: '过去七天，无更新不填旧内容',
              schedule: { kind: 'weekly', weekdays: [1], time: '09:00', timezone: 'Asia/Shanghai' },
              unattendedResearch: true,
              researchConsent: {
                sources: [{ url: 'https://example.org/paper', scope: 'page' }],
                htmlReports: true
              }
            }
          }
        }
      }),
      []
    );
    expect(request?.action).toBe('创建定时任务');
    expect(request?.changes).toEqual(
      expect.arrayContaining(['频率：每周', '星期：周一', '时间：09:00', '时区：Asia/Shanghai'])
    );
    expect(request?.changes.join('\n')).toContain('https://example.org/paper（仅此页面）');
    expect(request?.changes.join('\n')).toContain('范围变化须重新确认');
    expect(request?.more).toBe(0);
  });
  it('shows every actual automation update, including the unexpected Saturday schedule and full long content', () => {
    const longName = '新的任务名称'.repeat(30);
    const longPrompt = '必须核对的任务内容。'.repeat(100);
    const existing = item('get', {
      tool: 'automation.get',
      status: 'succeeded',
      detail: JSON.stringify({
        output: JSON.stringify({
          isError: false,
          value: { task: { id: 'task-1', name: '原任务', definitionDigest: digest } }
        })
      })
    });
    const catalog = item('catalog', {
      tool: 'automation.catalog',
      status: 'succeeded',
      receipt: { output: { agents: [{ agentId: 'agent-1', name: '研究员' }] } }
    });
    const update = item('update', {
      tool: 'automation.update',
      status: 'intended',
      runId: 'run',
      callId: 'update',
      approval: { status: 'pending', requestDigest: digest },
      receipt: {
        parameters: {
          taskId: 'task-1',
          expectedDefinitionDigest: digest,
          changes: {
            name: longName,
            prompt: longPrompt,
            agentId: 'agent-1',
            schedule: { kind: 'weekly', weekdays: [6], time: '17:00', timezone: 'Asia/Shanghai' }
          }
        }
      }
    });
    const request = describeApproval(update, [existing, catalog, update]);
    expect(request).toMatchObject({ action: '修改定时任务', target: '原任务', more: 0 });
    expect(request?.changes).toEqual([
      `新名称：${longName}`,
      `任务内容：${longPrompt}`,
      '执行智能体：研究员',
      '频率：每周',
      '星期：周六',
      '时间：17:00',
      '时区：Asia/Shanghai'
    ]);
  });
  it('never invents a target name from another session, failed receipt, or a stale task definition', () => {
    const get = (name: string, status: string, definitionDigest = digest) =>
      item(name, {
        tool: 'automation.get',
        status,
        receipt: { output: { task: { id: 'task-1', name, definitionDigest } } }
      });
    const other = { ...get('其他会话', 'succeeded'), sessionId: 's2' };
    const update = item('update', {
      tool: 'automation.update',
      status: 'intended',
      runId: 'run',
      callId: 'update',
      approval: { status: 'pending', requestDigest: digest },
      receipt: {
        parameters: {
          taskId: 'task-1',
          expectedDefinitionDigest: digest,
          changes: {
            agentId: 'agent-unknown',
            schedule: {
              kind: 'once',
              runAt: '2026-11-01T17:00:00+08:00',
              timezone: 'Asia/Shanghai',
              futureField: { detail: '完整值' }
            }
          }
        }
      }
    });
    const request = describeApproval(update, [
      other,
      get('失败', 'failed'),
      get('过期', 'succeeded', 'old'),
      update
    ]);
    expect(request?.target).toBeUndefined();
    expect(request?.reviewIdentifiers).toEqual([
      { label: '定时任务', value: 'task-1' },
      { label: '执行智能体', value: 'agent-unknown' }
    ]);
    expect(request?.changes).toEqual([
      '任务名称无法确认',
      '执行智能体名称无法确认',
      '频率：一次性',
      '执行时间：2026-11-01T17:00:00+08:00',
      '时区：Asia/Shanghai',
      'futureField：{"detail":"完整值"}'
    ]);
  });
  it('names an unknown schedule kind in Chinese instead of leaking the raw code', () => {
    const update = item('update', {
      tool: 'automation.update',
      status: 'intended',
      runId: 'run',
      callId: 'update',
      approval: { status: 'pending', requestDigest: digest },
      receipt: {
        parameters: {
          taskId: 'task-1',
          expectedDefinitionDigest: digest,
          changes: { schedule: { kind: 'future_kind' } }
        }
      }
    });
    const request = describeApproval(update, [update]);
    expect(request?.changes).toEqual(['任务名称无法确认', '频率：其他频率']);
    expect(request?.changes.join('\n')).not.toContain('future_kind');
  });
  it.each([
    ['automation.pause', '暂停定时任务', '请求取消正在执行的运行'],
    ['automation.resume', '恢复定时任务', '已保存的内容和时间'],
    ['automation.delete', '删除定时任务', '保留已有运行记录']
  ])(
    'identifies the target and accurately describes %s consequences',
    (tool, action, consequence) => {
      const prior = item('get', {
        tool: 'automation.get',
        status: 'succeeded',
        receipt: { output: { task: { id: 'task-1', name: '研究周报', definitionDigest: digest } } }
      });
      const pending = item('manage', {
        tool,
        status: 'intended',
        runId: 'run',
        callId: 'manage',
        approval: { status: 'pending', requestDigest: digest },
        receipt: { parameters: { taskId: 'task-1', expectedDefinitionDigest: digest } }
      });
      const request = describeApproval(pending, [prior, pending]);
      expect(request).toMatchObject({ action, target: '研究周报', more: 0 });
      expect(request?.reason).toContain(consequence);
      if (tool !== 'automation.resume') expect(request?.reason).toContain('不代表已经停止');
    }
  );
  it('describes an Office edit by file, concrete change and the on-demand reason', () => {
    const edit = officeEdit([{ type: 'replaceAllText', find: '旧标题', replacement: '新标题' }]);
    const request = describeApproval(edit, [uploaded, edit]);
    expect(request).toMatchObject({
      runId: 'run-1',
      callId: 'edit',
      requestDigest: digest,
      action: '编辑文档',
      target: '季度报告.docx',
      mode: 'on_demand',
      changes: ['替换文字：“旧标题” → “新标题”'],
      more: 0
    });
    expect(request?.reason).toBe('');
    expect(JSON.stringify(request)).not.toContain('doc-1');
  });

  it('caps the change list and counts the rest', () => {
    const commands = Array.from({ length: 6 }, (_, index) => ({
      type: 'insertParagraph',
      text: `第 ${index + 1} 段`
    }));
    const request = describeApproval(officeEdit(commands), [uploaded]);
    expect(request?.changes).toEqual([
      '插入段落：第 1 段',
      '插入段落：第 2 段',
      '插入段落：第 3 段',
      '插入段落：第 4 段'
    ]);
    expect(request?.more).toBe(2);
  });

  it('keeps the plugin and public operation fields separate from private credentials', () => {
    const title = '修订：' + '发布说明'.repeat(50);
    const call = item('call:plugin', {
      tool: 'app.01900000-0000-7000-8000-000000000007',
      toolDisplay: { provider: 'GitHub', operation: '创建拉取请求' },
      status: 'intended',
      runId: 'run-1',
      callId: 'operation',
      approval: { status: 'pending', requestDigest: digest },
      receipt: {
        parameters: {
          owner: 'studio',
          repo: 'portal',
          head: 'release',
          base: 'main',
          title,
          token: 'do-not-render',
          headers: { Authorization: 'do-not-render' }
        }
      }
    });
    const review = describeApproval(call, [call]);
    expect(review?.provider).toBe('GitHub');
    expect(review?.fields?.slice(0, 3)).toEqual([
      { label: '代码仓库', value: 'studio / portal' },
      { label: '来源分支', value: 'release' },
      { label: '目标分支', value: 'main' }
    ]);
    expect(review?.fileContent).toContain(title);
    expect(JSON.stringify(review)).not.toContain('do-not-render');
  });

  it('explains an internet call in terms of the always-ask choice', () => {
    const fetch = item('call:web', {
      tool: 'web.fetch',
      status: 'intended',
      runId: 'run-1',
      callId: 'web',
      approval: { status: 'pending', requestDigest: digest, mode: 'always_ask' },
      receipt: { parameters: { url: 'https://example.com/guide' } }
    });
    const request = describeApproval(fetch, [fetch]);
    expect(request?.action).toBe('阅读网页');
    expect(request?.target).toBe('https://example.com/guide');
    expect(request?.changes).toEqual([]);
    expect(request?.reason).toBe('你选择了「始终询问」，此类操作会先征得你的同意。');
  });

  it('does not restate a command that the title already shows', () => {
    const edit = item('call:old', {
      tool: 'exec_command',
      status: 'intended',
      runId: 'run-1',
      callId: 'old',
      approval: { status: 'pending', requestDigest: digest },
      receipt: { parameters: { command: 'ls -la' } }
    });
    const request = describeApproval(edit, [edit]);
    expect(request?.mode).toBeUndefined();
    expect(request?.target).toBe('ls -la');
    expect(request?.changes).toEqual([]);
    expect(request?.reason).toBe('');
  });
});

describe('pendingApprovals', () => {
  it.each(['superseded', 'refused', 'rejected', 'error'])(
    'drops a terminal %s call with an older pending approval',
    (status) => {
      const call = officeEdit([]);
      expect(
        pendingApprovals([{ ...call, payload: { ...(call.payload as object), status } }])
      ).toEqual([]);
    }
  );
  it('includes the full change arguments when a meeting document edit exceeds the preview', () => {
    const document = officeEdit(
      Array.from({ length: 5 }, (_, index) => ({
        type: 'insertParagraph',
        afterBlockId: 'internal-block',
        text: '这一段的修改文字'.repeat(15) + index
      }))
    );
    const [approval] = pendingApprovals([document]);
    expect(approval?.more).toBe(1);
    expect(approval?.fileContent).toContain('这一段的修改文字'.repeat(15) + '4');
    expect(approval?.fileContent).not.toMatch(/doc-1|internal-block/);
  });
  it('keeps only actionable pending calls', () => {
    const pending = officeEdit([]);
    const decided = item('call:done', {
      tool: 'web.fetch',
      status: 'intended',
      runId: 'run-1',
      callId: 'done',
      approval: { status: 'approved', requestDigest: digest }
    });
    const settled = item('call:settled', {
      tool: 'web.fetch',
      status: 'succeeded',
      runId: 'run-1',
      callId: 'settled',
      approval: { status: 'pending', requestDigest: digest }
    });
    const unidentified = item('call:bare', {
      tool: 'web.fetch',
      status: 'intended',
      approval: { status: 'pending', requestDigest: digest }
    });
    const question = item('q:1', { question: '?' }, 'question');
    expect(
      pendingApprovals([pending, decided, settled, unidentified, question]).map((r) => r.itemId)
    ).toEqual(['call:edit']);
  });
});

describe('durable authorization results', () => {
  it.each([
    ['approved', '已允许'],
    ['rejected', '已拒绝'],
    ['cancelled', '已取消']
  ])('shows %s independently of execution outcome', (status, result) => {
    const decidedAt = '2026-12-02T06:00:00.000Z';
    const decided = item('create', {
      tool: 'office.create',
      runId: 'run',
      callId: 'call',
      status: 'failed',
      approval: { status, requestDigest: digest, decidedBy: 'human', decidedAt },
      receipt: { parameters: { title: '技术全景', format: 'pptx' } }
    });
    expect(describeApprovalResult(decided, [])).toEqual({
      status,
      decidedAt,
      title: '创建文档 · 技术全景.pptx',
      result
    });
    expect(describeApproval(decided, [])).toBeNull();
  });
  it('does not invent a human decision from execution success, pending requests or policy grants', () => {
    for (const approval of [
      undefined,
      { status: 'pending', requestDigest: digest },
      { status: 'approved', requestDigest: digest, decidedBy: 'policy:persistent-grant' }
    ]) {
      expect(
        describeApprovalResult(
          item('call', {
            tool: 'files.read',
            runId: 'r',
            callId: 'c',
            status: 'succeeded',
            approval
          }),
          []
        )
      ).toBeNull();
    }
  });
});

it('returns to the latest saved task in the current authoring session', () => {
  const created = item('create', {
    tool: 'automation.create',
    status: 'succeeded',
    detail: JSON.stringify({
      output: JSON.stringify({
        isError: false,
        value: { saved: true, task: { id: '019f0000-0000-7000-8000-000000000003' } }
      })
    })
  });
  const rejected = item('rejected', { ...(created.payload as object), status: 'rejected' });
  expect(createdAutomationTaskId([created, rejected], 's1')).toBe(
    '019f0000-0000-7000-8000-000000000003'
  );
  expect(createdAutomationTaskId([rejected], 's1')).toBeUndefined();
  expect(createdAutomationTaskId([created], 's2')).toBeUndefined();
});

describe('phone approvals', () => {
  const phone = (tool: string, parameters: unknown, output?: unknown) =>
    item('phone', {
      tool,
      runId: 'run',
      callId: 'phone',
      status: output ? 'succeeded' : 'intended',
      approval: { status: output ? 'approved' : 'pending', requestDigest: digest },
      receipt: { parameters, output }
    });
  const review = (tool: string, input: unknown) =>
    describeApproval(phone(`device.${tool}`, input), [])?.device;
  const resultOf = (tool: string, input: unknown, value: unknown) =>
    describeApprovalResult(phone(`device.${tool}`, input, { isError: false, value }), []);
  it('reports only the submitted print or the selected job state without repeating job details', () => {
    const ref = '019f0000-0000-7000-8000-000000000003';
    const pdf = { attachmentId: ref };
    const status = 'completed';
    expect(resultOf('print.pdf', pdf, { status })?.result).toBe('已提交打印任务');
    expect(resultOf('print.pdf', pdf, { status, data: { ref, state: 'started' } })?.result).toBe(
      '已提交打印任务 · 正在打印'
    );
    const job = { ref, name: 'private.pdf', state: 'blocked', createdAt: '2026-12-18T05:45:00Z' };
    const result = resultOf(
      'print.jobs',
      { ref },
      { status, data: { jobs: [job], truncated: false } }
    );
    expect(result?.result).toBe('已暂停，等待处理');
    expect(JSON.stringify(result)).not.toContain(job.name);
    expect(JSON.stringify(result)).not.toContain(ref);
    const data = {
      jobs: [{ ...job, receivedBytes: 7, state: 'failed', reason: 'too_large' }],
      truncated: false
    };
    expect(resultOf('downloads.list', { ref }, { status, data })?.result).toContain('128 MiB');
    expect(resultOf('downloads.list', {}, { status, data })?.result).toBe('1 条');
    expect(
      resultOf('downloads.list', { ref }, { status, data: { jobs: [], truncated: false } })?.result
    ).toBe('未找到指定任务');
  });
  it('reports exact progress only for the requested download and never rounds up to completion', () => {
    const ref = '019f0000-0000-7000-8000-000000000003';
    const other = '019f0000-0000-7000-8000-000000000004';
    const progress = (
      receivedBytes: number,
      totalBytes?: number,
      state = 'running',
      target = ref
    ) => {
      const job = {
        ref,
        name: 'private.pdf',
        createdAt: '2026-12-18T05:45:00Z',
        receivedBytes,
        totalBytes,
        state
      };
      return resultOf(
        'downloads.list',
        { ref: target },
        {
          status: 'completed',
          data: { jobs: [job], truncated: false }
        }
      )?.result;
    };
    expect(progress(999, 1000)).toBe('正在下载 · 已下载 999 / 1,000 字节（99%）');
    expect(progress(1000, 1000)).not.toContain('100%');
    expect(progress(1000, 1000, 'completed')).toBe('已完成 · 已下载 1,000 / 1,000 字节（100%）');
    expect(progress(1234)).toBe('正在下载 · 已下载 1,234 字节');
    expect(progress(0, 0)).toBe('正在下载 · 已下载 0 字节');
    expect(progress(1, 2, 'running', other)).toBe('未找到指定任务');
  });
  it('uses reviewed device fields as the scope and keeps access warnings visible', () => {
    const pending = phone('device.photos.read', { countOnly: true });
    const payload = pending.payload as Record<string, unknown>;
    const explanation = '统计媒体库中的可访问项目。';
    const approval = {
      ...(payload.approval as object),
      mode: 'on_demand',
      reason: 'operation-confirmation',
      explanation
    };
    payload.approval = approval;
    expect(describeApproval(pending, [])).toMatchObject({
      reason: '',
      device: { reviewNote: explanation, confirmLabel: '允许统计' }
    });
    payload.approval = { ...approval, reason: 'delegation-required' };
    expect(describeApproval(pending, [])?.reason).toBe(explanation);
  });
  it('does not offer retired alarm flows and always describes a system clock handoff', () => {
    const alarm = { hour: 9, minute: 25, label: '晨会' };
    const timer = { seconds: 3661, label: '倒计时' };
    expect(review('alarm.set', { at: '2027-01-03T09:25:00+08:00', label: '晨会' })).toBeUndefined();
    expect(review('clock.alarm', alarm)).toMatchObject({
      confirmLabel: '打开系统时钟',
      message: alarm.label,
      clock: { time: '09:25', handoff: true }
    });
    expect(review('timer.start', timer)?.fields.map((field) => field.value)).toEqual([
      '1 小时 1 分钟 1 秒'
    ]);
    for (const [tool, input] of [
      ['clock.alarm', alarm],
      ['timer.start', timer]
    ] as const) {
      expect(resultOf(tool, input, { status: 'opened' })?.result).toContain('已交给系统时钟');
      expect(resultOf(tool, input, { status: 'completed' })?.result).toContain('已交给系统时钟');
    }
  });
  it('shows the complete place query and limits search results without asking for an origin', () => {
    const input = { query: '地址'.repeat(100) };
    const search = review('maps.search', input);
    expect(search?.fields.map((field) => field.value)).toEqual([
      input.query,
      '最多 5 个地点的名称、地址和经纬度'
    ]);
    expect(search?.hint).toContain('不会主动发送你的位置');
    const result = resultOf('maps.search', input, { status: 'completed' });
    expect(result?.result).toBe('地点搜索已完成');
    expect(JSON.stringify(result)).not.toContain(input.query);
    for (const code of ['maps_unavailable', 'route_unavailable']) {
      expect(resultOf('maps.search', input, { status: 'failed', code })?.result).toContain(
        '无法搜索地点'
      );
    }
  });
  it.each([
    ['contact.delete', { ref: 'sample' }, 'authentication_unavailable', '锁屏密码'],
    ['event.delete', { ref: 'sample' }, 'authentication_failed', '重新验证'],
    ['contact.delete', { ref: 'sample' }, 'target_changed', '重新核对'],
    ['document.scan', { format: 'pdf' }, 'scan_too_large', '减少页数'],
    [
      'print.pdf',
      { attachmentId: '019f0000-0000-7000-8000-000000000003' },
      'invalid_pdf',
      '可打印的 PDF'
    ]
  ] as const)('explains %s failure in the reviewed operation', (tool, input, code, hint) => {
    expect(resultOf(tool, input, { status: 'failed', code })?.result).toContain(hint);
  });
  it('shows exact coordinates and distinguishes route estimates from opening Maps', () => {
    const input = { latitude: 1.23456789, longitude: -103.98765432, mode: 'walk' };
    expect(review('maps.route', input)?.fields.map((item) => item.value)).toEqual([
      '当前位置',
      '1.23456789',
      '-103.98765432',
      '步行'
    ]);
    expect(review('maps.route', input)?.hint).toContain('预计距离和用时');
    expect(review('maps.open', { ...input, mode: 'drive' })?.fields.at(-1)?.value).toBe('驾车');
    expect(resultOf('maps.open', input, { status: 'opened' })?.result).toContain('已打开地图');
    const link = { url: 'https://example.org/a?key=xyz&lang=en#end', title: '资料' };
    expect(review('readingList.add', link)?.fields.map((item) => item.value)).toEqual([
      link.title,
      link.url
    ]);
    expect(review('readingList.add', { url: link.url })?.fields).toHaveLength(1);
  });
  it('preserves the full text and blocks approval of an incomplete receipt', () => {
    const input = { text: '全文'.repeat(1999) + '\n尾', source: 'zh-Hans', target: 'en' };
    expect(review('text.translate', input)?.fields.map((item) => item.value)).toEqual([
      input.source,
      input.target,
      input.text
    ]);
    const request = phone('device.text.translate', input);
    request.payload = {
      ...(request.payload as object),
      receipt: { parameters: input, truncated: true }
    };
    expect(describeApproval(request, [])?.unavailable).toBe(true);
    expect(review('document.scan', { format: 'text' })?.hint).toContain('16,000');
    expect(review('document.scan', { format: 'pdf' })?.hint).toContain('PDF 附件');
    expect(review('bluetooth.pick', {})?.hint).toContain('不会连接或配对');
  });
  it('shows handoff parameters without putting their values into the outcome', () => {
    const mail = {
      to: 'test@example.com',
      subject: '核对',
      body: '这是一份草稿',
      attachmentId: '019f0000-0000-7000-8000-000000000003'
    };
    expect(review('mail.compose', mail)?.fields.map((field) => field.value)).toEqual([
      mail.to,
      mail.subject,
      '1 个文件',
      mail.body
    ]);
    const sent = resultOf('mail.compose', mail, { status: 'opened' });
    expect(sent?.result).toContain('无法确认送达');
    expect(JSON.stringify(sent)).not.toContain(mail.to);
    expect(
      resultOf('mail.compose', mail, { status: 'completed', code: 'draft_saved' })?.result
    ).toBe('邮件草稿已保存');
    expect(
      review('music.control', { command: 'queue', ref: '521' })?.fields.map((field) => field.value)
    ).toEqual(['加入播放队列末尾']);
    expect(
      review('reminder.location', {
        title: '提醒',
        place: '公司',
        latitude: 1,
        longitude: 2,
        proximity: 'leave'
      })?.fields.map((field) => field.value)
    ).toEqual(['离开时', '公司', '1', '2']);
  });
  it.each([
    ['file.export', '1 个文件', '文件名'],
    ['file.share', '1 个文件', '分享面板'],
    ['photo.save', '1 张图片', '相册'],
    ['print.pdf', '1 个 PDF 文件', '打印面板']
  ])('reviews %s in the system UI without exposing attachment identifiers', (tool, value, hint) => {
    const attachmentId = '019f0000-0000-7000-8000-000000000003';
    const card = review(tool, { attachmentId });
    expect(card).toMatchObject({
      fields: expect.arrayContaining([{ label: '附件', value }]),
      hint: expect.stringContaining(hint)
    });
    expect(JSON.stringify(card)).not.toContain(attachmentId);
  });
  it('keeps native references out of cards and preserves the actual operation details', () => {
    const ref = '019f0000-0000-7000-8000-0000abcde012';
    for (const [tool, input] of [
      ['photos.read', { album: ref }],
      ['photo.fetch', { ref }],
      ['folder.list', { ref }],
      ['folder.fetch', { ref, path: '合同/报价单.pdf' }],
      ['folder.revoke', { ref }],
      ['home.set', { ref, brightness: 65 }],
      ['contact.delete', { ref }],
      ['event.delete', { ref }],
      ['reminder.complete', { ref }],
      ['alarm.cancel', { ref }],
      ['music.control', { command: 'play', ref: '12345678901' }]
    ] as const) {
      const card = review(tool, input);
      expect(card).toBeDefined();
      expect(JSON.stringify(card)).not.toMatch(/abcde012|12345678901|编号/);
    }
    expect(review('folder.fetch', { ref, path: '合同/报价单.pdf' })?.fields[0]?.value).toBe(
      '合同/报价单.pdf'
    );
    expect(review('folder.revoke', { ref })).toMatchObject({
      confirmLabel: '确认撤回',
      hint: expect.stringContaining('失去对该文件夹的访问权限')
    });
    expect(review('music.control', { command: 'play', ref: '12345678901' })?.hint).toContain(
      '核对曲目'
    );
    expect(review('music.control', { command: 'play' })?.fields[0]?.value).toBe('继续播放');
  });
  it('shows the exact text before handoff without claiming the destination saved it', () => {
    const input = { text: '会议纪要\n明天核对报价' };
    expect(review('share.text', input)).toMatchObject({
      message: input.text,
      fields: [{ value: '由你在系统分享面板中选择' }]
    });
    expect(resultOf('share.text', input, { status: 'opened' })?.result).toBe('已打开系统分享面板');
    expect(resultOf('share.text', input, { status: 'cancelled' })?.result).toBe('已取消系统操作');
    const shared = resultOf('share.text', input, { status: 'completed' });
    expect(shared?.result).toContain('在所选应用中核对保存结果');
    expect(JSON.stringify(shared)).not.toContain('会议纪要');
  });
  it.each([
    ['media.pick', '你选择的照片或视频'],
    ['file.pick', '你选择的文件']
  ])('limits %s to the items selected in the system picker', (tool, visible) => {
    expect(review(tool, {})?.fields).toContainEqual({ label: '可见内容', value: visible });
    expect(review(tool, {})?.hint).toContain('最多选择 8 项，合计不超过 16 MiB');
    expect(
      resultOf(
        tool,
        {},
        {
          status: 'completed',
          attachmentIds: [
            '019f0000-0000-7000-8000-000000000003',
            '019f0000-0000-7000-8000-000000000004'
          ]
        }
      )?.result
    ).toContain('已添加为附件');
    expect(
      resultOf(
        tool,
        {},
        { status: 'completed', attachmentId: '019f0000-0000-7000-8000-000000000003' }
      )?.result
    ).toContain('已添加为附件');
    expect(resultOf(tool, {}, { status: 'cancelled' })?.result).toBe('已取消系统操作');
  });
  it('keeps legacy receipts readable without offering the retired write', () => {
    const input = { at: new Date(Date.now() + 86400000).toISOString(), label: '赶早班车' };
    const ref = '019f0000-0000-7000-8000-0000abcde012';
    expect(review('alarm.set', input)).toBeUndefined();
    expect(resultOf('alarm.set', input, { status: 'completed', ref })?.result).toBe('闹钟已设好');
    expect(
      resultOf('alarm.set', input, { status: 'failed', code: 'schedule_expired' })?.result
    ).toContain('重新选择');
    expect(
      resultOf('alarm.set', input, { status: 'failed', code: 'alarm_result_unknown' })?.result
    ).toContain('避免重复设置');
    const cancellation = review('alarm.cancel', { ref });
    expect(cancellation?.fields).toEqual([{ label: '对象', value: '一个闹钟或倒计时' }]);
    expect(cancellation?.hint).toContain('在手机上核对');
    expect(
      resultOf('alarm.cancel', { ref }, { status: 'failed', code: 'alarm_changed' })?.result
    ).toContain('重新核对');
  });
  const period = { startAt: '2026-12-15T10:00:00+08:00', endAt: '2026-12-15T11:00:00+08:00' };
  it.each([
    ['calendar.read', period, '仅限你允许的日历'],
    ['calendars.read', {}, '日历的名称和账户'],
    ['contacts.read', { name: '小林' }, '小林'],
    ['photos.read', { ...period, kind: 'video' }, '拍摄时间、尺寸、时长'],
    ['albums.read', {}, '相簿名称'],
    ['reminders.read', { completed: true }, '仅已完成'],
    ['alarms.read', {}, 'KeeCo 设置的闹钟和倒计时'],
    ['home.read', {}, '在线状态'],
    ['music.read', { query: '小夜曲' }, '小夜曲']
  ] as const)('reviews %s by query scope, independently of page size', (tool, input, visible) => {
    const first = review(tool, { ...input, limit: 1 });
    expect(first?.hint).toContain('仅限本次任务，可在以上范围内继续读取');
    const fields = first?.fields.map((field) => field.value).join(' ');
    expect(fields).toContain(visible);
    if (tool === 'photos.read') expect(fields).not.toContain('位置坐标');
    const larger = review(tool, { ...input, limit: 100 });
    if (first?.readAccess) {
      expect(first.readAccess.pageSize).toBe(1);
      expect(first.fields.filter((field) => field.returnedData)).toHaveLength(1);
      expect(larger).toEqual({ ...first, readAccess: { ...first.readAccess, pageSize: 100 } });
    } else expect(first).toEqual(larger);
  });
  it('distinguishes scoped reads, native target review and attachment previews', () => {
    expect(review('reminders.read', {})?.fields[0]?.value).toBe('仅未完成');
    expect(review('contacts.read', { phoneNumber: '13800000612' })?.fields[1]?.masked).toBe(
      '•••••••0612'
    );
    expect(review('photos.read', { album: 'opaque-id', kind: 'photo' })).toMatchObject({
      hint: expect.stringContaining('在手机上核对相簿'),
      fields: expect.arrayContaining([expect.objectContaining({ value: '指定相簿' })])
    });
    expect(review('photo.fetch', { ref: 'opaque-id' })?.hint).toContain('预览并确认');
    expect(review('folder.list', { ref: 'opaque-id', path: '项目' })?.hint).toContain(
      '在手机上核对文件夹'
    );
  });
  it('preserves all recipients and full copy for review, but omits both from history', () => {
    const input = {
      body: '确认时间'.repeat(200),
      recipients: ['13800000612', '+1 (202) 555-0123']
    };
    const request = describeApproval(phone('device.sms.compose', input), []);
    expect(request?.device?.confirmLabel).toBe('打开系统短信');
    expect(request?.device?.message).toBe(input.body);
    expect(request?.device?.fields.map((row) => row.value)).toEqual(input.recipients);
    expect(request?.device?.fields[0]?.masked).toBe('•••••••0612');
    const result = describeApprovalResult(
      phone('device.sms.compose', input, { status: 'opened' }),
      []
    );
    expect(result?.result).toBe('已交给短信应用，无法确认送达');
    expect(JSON.stringify(result)).not.toContain('0612');
    expect(JSON.stringify(result)).not.toContain(input.body);
  });
  it('distinguishes editing, cancellation and an actual calendar save', () => {
    const event = {
      title: '彩排',
      startAt: '2026-12-15T10:00:00+08:00',
      endAt: '2026-12-15T11:00:00+08:00',
      location: '三楼',
      notes: '演示'
    };
    expect(
      describeApproval(phone('device.calendar.create', event), [])?.device?.fields.map(
        (f) => f.value
      )
    ).toEqual(['彩排', expect.any(String), expect.any(String), '三楼', '演示']);
    expect(
      review('event.create', {
        ...event,
        allDay: true,
        startAt: '2026-12-15T00:00:00+08:00',
        endAt: '2026-12-16T00:00:00+08:00'
      })?.fields[0]
    ).toEqual({
      label: '全天',
      value: '是'
    });
    for (const [status, result] of [
      ['cancelled', '已取消系统操作'],
      ['opened', '已交给日历应用，请在日历中核对'],
      ['completed', '日程已保存']
    ]) {
      expect(
        describeApprovalResult(
          phone('device.calendar.create', event, { isError: false, value: { status } }),
          []
        )?.result
      ).toBe(result);
    }
  });
  it.each([
    ['device.maps.search', { query: ' ' }],
    ['device.maps.search', { query: 'a'.repeat(201) }],
    ['device.maps.search', { query: 'City', latitude: 1, longitude: 2 }],
    ['device.maps.route', { latitude: 91, longitude: 23, mode: 'drive' }],
    ['device.maps.open', { latitude: 1, longitude: 2, mode: 'cycle' }],
    ['device.readingList.add', { url: 'https://name:token@example.org/' }],
    ['device.text.translate', { source: 'zh', target: 'en', text: 'a'.repeat(4001) }],
    ['device.music.control', { command: 'queue' }],
    ['device.music.control', { command: 'play', ref: '521', title: '未经核实的标题' }],
    ['device.file.share', { attachmentId: 'invalid' }],
    [
      'device.file.export',
      { attachmentId: '019f0000-0000-7000-8000-000000000003', name: '未经核实的文件名' }
    ],
    ['device.document.scan', { format: 'image' }],
    ['device.bluetooth.pick', { connect: true }],
    ['device.share.text', { text: '内容', app: 'Notes' }],
    ['device.media.pick', { ref: 'opaque-id' }],
    ['device.file.pick', { path: '文档' }],
    ['device.alarm.set', { label: '起床' }],
    ['device.alarm.cancel', { ref: 'invalid' }],
    ['device.contacts.read', { name: '小林', phoneNumber: '13800000612' }],
    ['device.photos.read', { kind: 'asset' }],
    ['device.sms.compose', { body: '正文' }],
    ['device.contact.pick', { all: true }],
    ['device.calendar.create', { title: '彩排' }],
    ['device.calendar.list', {}]
  ] as const)('disallows incomplete or unexpected %s parameters', (tool, input) => {
    expect(describeApproval(phone(tool, input), [])?.unavailable).toBe(true);
  });
});

/**
 * Pending approvals described in the user's terms.
 *
 * What is asserted: an approval names the action and the real target, lists
 * the concrete changes instead of raw parameters, explains the reason in the
 * terms of the mode that asked, and only actionable pending calls qualify.
 */

import { describe, expect, it } from 'vitest';
import {
  createdAutomationTaskId,
  describeApproval,
  describeApprovalResult,
  pendingApprovals
} from './approvalPresentation';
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
      changes: ['项目 · project', '网络 · github.com'],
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
    expect(request?.changes).toEqual([
      '任务名称无法确认',
      '任务 ID：task-1',
      '执行智能体名称无法确认，智能体 ID：agent-unknown',
      '频率：一次性',
      '执行时间：2026-11-01T17:00:00+08:00',
      '时区：Asia/Shanghai',
      'futureField：{"detail":"完整值"}'
    ]);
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
        text: '这一段的修改文字'.repeat(15) + index
      }))
    );
    const [approval] = pendingApprovals([document]);
    expect(approval?.more).toBe(1);
    expect(approval?.fileContent).toContain('这一段的修改文字'.repeat(15) + '4');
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
  it('preserves all recipients and full copy for review, but omits both from history', () => {
    const input = {
      body: '确认时间'.repeat(200),
      recipients: ['13800000612', '+1 (202) 555-0123']
    };
    const request = describeApproval(phone('device.sms.compose', input), []);
    expect(request?.device?.message).toBe(input.body);
    expect(request?.device?.fields.map((row) => row.value)).toEqual(input.recipients);
    expect(request?.device?.fields[0]?.masked).toBe('•••••••0612');
    const result = describeApprovalResult(
      phone('device.sms.compose', input, { status: 'opened' }),
      []
    );
    expect(result?.result).toBe('已打开短信编辑器');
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
    for (const [status, result] of [
      ['cancelled', '已取消系统操作'],
      ['opened', '已打开日历编辑器'],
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
    ['device.sms.compose', { body: '正文' }],
    ['device.contact.pick', { all: true }],
    ['device.calendar.create', { title: '彩排' }],
    ['device.calendar.list', {}]
  ] as const)('disallows incomplete or unexpected %s parameters', (tool, input) => {
    expect(describeApproval(phone(tool, input), [])?.unavailable).toBe(true);
  });
});

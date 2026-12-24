import { expect, it } from 'vitest';
import { deriveSessionActivity } from '../../../../packages/session/src/activity';
import { readKleinSessionActivity } from '../../../../packages/plugins/src/modules/klein/session-activity';

it.each(['running', 'succeeded', 'failed'] as const)(
  'presents a canonical application name and operation with the original %s state',
  (status) => {
    const tool = 'app.01900000-0000-7000-8000-000000000007';
    const view = presentCall({
      tool,
      status,
      toolDisplay: { provider: '数据', operation: '搜索资料' }
    });
    expect(view.provider).toBe('数据');
    expect(view.label).toBe('数据 · 搜索资料');
    expect(view.identity).toBe(tool);
    expect(view.status).toBe(status);
  }
);

it('presents a nonzero command exit without claiming success or an execution exception', () => {
  const view = presentCall({
    status: 'failed',
    tool: 'external.codex.commandExecution',
    externalActivity: { provider: 'codex' },
    externalResult: { outcome: 'nonzero_exit', exitCode: 1 }
  });
  expect(view.status).toBe('completed');
  expect(view.statusLabel).toBe('命令结束，退出码 1');
  expect(
    presentCall({
      status: 'failed',
      externalActivity: { provider: 'codex' },
      externalResult: { outcome: 'error' }
    }).status
  ).toBe('failed');
});
import { recordedTools } from '../plugins/recordedTools';
import { callPresentationRole, parallelDelegations, presentCall } from './callPresentation';

it('restricts the expanded download call to the public origin and destination name', () => {
  const tool = 'device.downloads.start';
  const name = 'report.pdf';
  const view = (url: string) =>
    presentCall({
      tool,
      status: 'intended',
      receipt: { parameters: JSON.stringify({ url, name }) }
    });
  const download = view('https://example.org/private/report');
  expect(download.label).toBe('从公开链接下载文件');
  expect(download.inputPresentation).toEqual({
    origin: 'https://example.org',
    name
  });
  expect(view('https://example.org/private/report?token=secret').inputPresentation).toBeUndefined();
});

it('sanitizes the download subject and description in both hydrated activities and old snapshots', () => {
  const url = 'https://example.org/private-id/report';
  const payload = {
    tool: 'device.downloads.start',
    status: 'succeeded',
    receipt: { parameters: { url, name: 'report.pdf' } }
  };
  const current = deriveSessionActivity(payload);
  const historical = { ...current, target: url };
  for (const activity of [current, historical]) {
    const view = presentCall({ ...payload, activity });
    expect(view.subject).toBe('https://example.org');
    expect(view.activity?.target).toBe('https://example.org');
    expect(JSON.stringify(view.inputPresentation)).not.toContain('private-id');
  }
  expect(historical.target).toBe(url);
  const incomplete = presentCall({ tool: payload.tool, activity: historical });
  expect(incomplete.activity?.target).toBeUndefined();
  expect(incomplete.subject).not.toContain('private-id');
});

const jobRef = '019f0000-0000-7000-8000-0000abcde012';
const job = { ref: jobRef, name: 'private.pdf', createdAt: '2026-12-18T05:45:00Z' };
const downloadInput = { url: 'https://example.org/private-id/report', name: job.name };
it.each([
  ['device.weather.read', 'failed', 'failed', '执行失败'],
  ['device.location.read', 'cancelled', 'cancelled', '已取消'],
  ['device.share.text', 'opened', 'succeeded', '已交给系统处理'],
  ['device.file.pick', 'pending', 'unknown', '结果待核对']
])(
  'shows the native outcome of %s without changing its receipt',
  (tool, outcome, status, label) => {
    const value = { status: outcome };
    for (const output of [value, { isError: false, value, content: [{ text: 'completed' }] }]) {
      const receipt = { output };
      const payload = { tool, status: 'succeeded', receipt };
      const view = presentCall({ ...payload, activity: deriveSessionActivity(payload) });
      expect(view).toMatchObject({ status, statusLabel: label, output: value, callResult: value });
      if (outcome === 'opened')
        expect(view).toMatchObject({ resultUnconfirmed: true, showsCompletionStatus: true });
      expect(view.technical).toEqual(receipt);
      expect(value.status).toBe(outcome);
    }
  }
);

it('reads only a registered phone tool’s own receipt after successful dispatch', () => {
  const tool = 'device.music.status';
  const receipt = { output: { status: 'cancelled' } };
  const base = { tool, status: 'succeeded', receipt };
  for (const payload of [
    { ...base, tool: 'device.unknown.read' },
    { ...base, tool: 'other.read', receipt: { ...receipt, parameters: { operation: tool } } },
    { ...base, kind: 'model' },
    { ...base, externalActivity: { provider: 'codex' } },
    { ...base, receipt: { output: { status: 'completed', data: { state: 'failed' } } } },
    { ...base, receipt: { output: { isError: false, content: [{ text: '{"status":"failed"}' }] } } }
  ])
    expect(presentCall(payload).status).toBe('succeeded');
  expect(presentCall({ ...base, status: 'failed' }).status).toBe('failed');
  expect(presentCall({ ...base, status: 'running' }).status).toBe('running');
});

it.each([
  [
    'downloads.start',
    downloadInput,
    { status: 'completed', data: { ref: jobRef, state: 'queued' } },
    '已排队'
  ],
  ['downloads.start', downloadInput, { status: 'failed', code: 'download_limit' }, '操作失败'],
  [
    'downloads.list',
    { ref: jobRef },
    {
      status: 'completed',
      data: { jobs: [{ ...job, state: 'running', receivedBytes: 23 }], truncated: false }
    },
    '正在下载'
  ],
  ['downloads.cancel', { ref: jobRef }, { status: 'cancelled' }, '未提交取消请求'],
  [
    'downloads.cancel',
    { ref: jobRef },
    { status: 'completed', data: { ref: jobRef, state: 'cancel_requested' } },
    '已申请取消'
  ],
  ['print.pdf', { attachmentId: jobRef }, { status: 'completed' }, '已提交'],
  ['print.pdf', { attachmentId: jobRef }, { status: 'cancelled' }, '已取消'],
  ['print.pdf', { attachmentId: jobRef }, { status: 'failed', code: 'print_failed' }, '操作失败'],
  [
    'print.jobs',
    { ref: jobRef },
    { status: 'completed', data: { jobs: [{ ...job, state: 'blocked' }], truncated: false } },
    '已暂停，等待处理'
  ],
  [
    'print.cancel',
    { ref: jobRef },
    { status: 'completed', data: { ref: jobRef, state: 'cancelled' } },
    '已取消'
  ],
  [
    'print.cancel',
    { ref: '019f0000-0000-7000-8000-000000000003' },
    { status: 'completed', data: { ref: jobRef, state: 'cancelled' } },
    '结果待核对'
  ]
] as const)(
  'separates native %s outcome from successful dispatch (%s)',
  (action, input, value, label) => {
    const payload = {
      tool: 'device.' + action,
      status: 'succeeded',
      toolDisplay: { provider: '手机', operation: action },
      detail: JSON.stringify({
        parameters: JSON.stringify(input),
        output: JSON.stringify({
          isError: false,
          value,
          content: [{ type: 'text', text: JSON.stringify(value) }]
        })
      })
    };
    const view = presentCall({ ...payload, activity: deriveSessionActivity(payload) });
    expect(view).toMatchObject({
      showsCompletionStatus: true,
      status: 'succeeded',
      statusLabel: label,
      output: value
    });
  }
);

it.each([
  { reason: 'native_tool_pin_required' },
  {
    output: {
      isError: true,
      error: { message: 'unknown tool "unavailable"', info: { code: 'UNKNOWN_TOOL' } },
      content: []
    }
  }
])('explains unexecuted tools while retaining the original diagnostic receipt', (receipt) => {
  const view = presentCall({ tool: 'unavailable', status: 'failed', receipt });
  expect(view.error).toBe('本次调用未匹配到可执行工具，未执行该操作。');
  expect(view.status).toBe('failed');
  expect(view.technical).toEqual(receipt);
  expect(presentCall({ tool: 'model.generate', status: 'failed', receipt }).error).not.toBe(
    view.error
  );
});

it('names historical native calls and decodes their failure envelopes without changing receipts', () => {
  const receipt = {
    parameters: JSON.stringify({ path: 'README.md' }),
    output: JSON.stringify({
      isError: true,
      error: { message: 'project_file_not_found: 本地文件不存在。' },
      content: []
    }),
    reason: 'project_file_not_found: 本地文件不存在。'
  };
  const view = presentCall({
    tool: 'workspace.files.read',
    status: 'failed',
    detail: JSON.stringify(receipt)
  });
  expect(view).toMatchObject({
    label: '读取工作区文件',
    subject: 'README.md',
    error: receipt.reason,
    hasOutput: false,
    status: 'failed',
    technical: receipt
  });
  expect(
    presentCall({
      tool: 'external.claude-code.run',
      status: 'external-unknown',
      receipt: { reason: 'external_agent_claude_version_unsupported' }
    })
  ).toMatchObject({
    label: 'Claude Code 执行任务',
    status: 'unknown',
    error: 'external_agent_claude_version_unsupported'
  });
  expect(presentCall({ tool: '', status: 'failed' }).label).toBe('未识别的工具调用');
});

it('unwraps native success values without treating content envelopes as business output', () => {
  expect(
    presentCall({
      tool: 'workspace.files.list',
      status: 'succeeded',
      receipt: {
        output: { isError: false, value: { entries: [{ name: '设计.docx' }] }, content: [] }
      }
    })
  ).toMatchObject({
    label: '浏览工作区文件',
    output: { entries: [{ name: '设计.docx' }] },
    hasOutput: true
  });
});

it('uses saved MCP display metadata or the recorded operation for an opaque model tool name', () => {
  const tool = 'mcp.custom-mcp-0123456789.mcp:repo.list_issues';
  const receipt = { capability: { operation: 'list_issues' } };
  expect(presentCall({ tool, receipt }).label).toBe('list issues');
  expect(
    presentCall({ tool, receipt, toolDisplay: { provider: '项目仓库', operation: '查看议题' } })
      .label
  ).toBe('项目仓库 · 查看议题');
  expect(presentCall({ tool }).label).toBe('调用工具');
  expect(
    presentCall({
      tool: `plugin.plugin-${'b'.repeat(40)}`,
      receipt: { parameters: { operation: 'list_issues', arguments: {} } }
    }).label
  ).toBe('list issues');
  expect(presentCall({ tool: 'app.01900000-0000-7000-8000-000000000007' }).label).toBe('调用工具');
  expect(presentCall({ tool: `linkeemem_memory_save_${'a'.repeat(20)}` }, 'en-US').label).toBe(
    'Save memory'
  );
  expect(
    presentCall(
      {
        tool: `linkeemem_memory_save_${'a'.repeat(20)}`,
        receipt: { capability: { operation: 'memory_recall' } }
      },
      'zh-CN'
    ).label
  ).toBe('读取记忆');
});

it('preserves business identifiers and the canonical MCP receipt when presenting a structured result', () => {
  const result = { id: 'issue-15', title: '更新文档' };
  const output = {
    intentId: 'internal-intent',
    state: 'succeeded',
    sendAttempts: 1,
    wireRequestIds: [1],
    result: { structuredContent: result, content: [] }
  };
  const receipt = { output };
  expect(
    presentCall({ tool: 'mcp.repo.mcp:repo.read', status: 'succeeded', receipt })
  ).toMatchObject({
    output: result,
    callResult: output,
    technical: receipt
  });
  expect(presentCall({ tool: 'app.issue', status: 'succeeded', receipt }).output).toBe(output);
});

it('presents a recorded MCP tool error with the peer’s returned message', () => {
  const output = {
    intentId: 'internal-intent',
    state: 'tool-error',
    sendAttempts: 1,
    wireRequestIds: [1],
    result: { isError: true, content: [{ type: 'text', text: '请填写标题' }] }
  };
  expect(
    presentCall({
      tool: 'mcp.repo.mcp:repo.create',
      status: 'succeeded',
      receipt: { output: { isError: false, value: output, content: [] } }
    })
  ).toMatchObject({ status: 'failed', output: '请填写标题', callResult: output });
});

function presentRecordedKleinCall(payload: Record<string, unknown>, language?: string) {
  return presentCall(
    { ...payload, activity: deriveSessionActivity(payload, readKleinSessionActivity) },
    language
  );
}

it('shows the rehearsal result independently of its successful transport receipt', () => {
  const rehearse = (value: unknown, status = 'succeeded') =>
    presentRecordedKleinCall({
      tool: 'klein.rehearse',
      status,
      receipt: { outcome: 'succeeded', output: { isError: false, value } }
    });
  const failure = rehearse({ status: 'failed', node: 'private step', error: 'private page text' });
  expect(failure).toMatchObject({
    status: 'succeeded',
    statusLabel: '演练失败',
    resultTone: 'error',
    showsCompletionStatus: true
  });
  expect(failure.resultSummary).toBeUndefined();
  const completed = { status: 'rehearsed', steps: [{ id: 'save', status: 'ready_to_write' }] };
  expect(rehearse(completed).statusLabel).toBe('演练完成');
  expect(rehearse({ ...completed, missing: ['email'] }).statusLabel).toBe('演练需要补充输入');
  expect(rehearse({}).statusLabel).toBe('演练结果待核对');
  expect(rehearse(completed, 'running').statusLabel).toBe('执行中');
});

const trialObservation = { path: '/contacts', title: 'Contacts', rows: [['private row']] };
function nativeTrial(value: unknown, status = 'succeeded') {
  return {
    tool: 'klein.trial',
    status,
    detail: JSON.stringify({
      kind: 'tool',
      parameters: JSON.stringify({ action: 'web_search' }),
      output: JSON.stringify({ isError: false, value, content: [] })
    })
  };
}

it('shows the recorded trial verdict and only the exact missing expectations', () => {
  const checks = [
    { header: 'Contact', matched: true },
    { rowCell: 'Alice Tan', matched: false }
  ];
  const trial = { status: 'failed', observation: trialObservation, checks };
  expect(presentRecordedKleinCall(nativeTrial(trial))).toMatchObject({
    status: 'succeeded',
    statusLabel: '未满足预期',
    resultSummary: '未找到单元格“Alice Tan”',
    showsCompletionStatus: true,
    output: trial
  });
  expect(
    presentRecordedKleinCall(
      nativeTrial({ ...trial, checks: checks.map((c) => ({ ...c, matched: false })) }),
      'en-US'
    )
  ).toMatchObject({
    statusLabel: 'Expectations unmet',
    resultSummary: 'Column header “Contact” was not found · Cell “Alice Tan” was not found'
  });
  expect(
    presentRecordedKleinCall(nativeTrial({ ...trial, status: 'observed', checks: [] })).statusLabel
  ).toBe('已观察页面');
  const passed = { ...trial, status: 'passed', checks: [checks[0]] };
  expect(presentRecordedKleinCall(nativeTrial(passed)).statusLabel).toBe('试跑通过');
  expect(
    presentRecordedKleinCall(
      { tool: 'klein.trial', status: 'completed', receipt: { output: passed } },
      'en-US'
    )
  ).toMatchObject({ statusLabel: 'Trial passed', showsCompletionStatus: true });
});

it('explains handback and unverifiable searches using the trial receipt', () => {
  const message = '已点击搜索，尚未观察到结果表刷新。请在原网页核对。';
  const trial = {
    status: 'needs_input',
    checks: [{ header: 'Contact', matched: true }],
    observation: { ...trialObservation, message, status: 'needs_input' }
  };
  expect(presentRecordedKleinCall(nativeTrial(trial))).toMatchObject({
    statusLabel: '需要输入或核实',
    resultSummary: message
  });
  expect(
    presentRecordedKleinCall(nativeTrial({ status: 'needs_input', reason: 'resource_busy' }))
  ).toMatchObject({
    statusLabel: '需要输入或核实',
    resultSummary: '标签页正在被控制。交还后先核对原页，再继续试跑。'
  });
  expect(
    presentRecordedKleinCall(
      nativeTrial({ ...trial, observation: { message: 'arbitrary host text' } })
    ).resultSummary
  ).toBeUndefined();
});

it.each([
  null,
  { status: 'passed', observation: trialObservation, checks: [] },
  {
    status: 'passed',
    observation: trialObservation,
    checks: [{ rowCell: 'Missing', matched: false }]
  },
  { status: 'failed', observation: trialObservation, checks: [{ header: 'Name', matched: true }] },
  { status: 'passed', checks: [{ matched: true }] },
  {
    status: 'passed',
    observation: { status: 'needs_input' },
    checks: [{ header: 'Name', matched: true }]
  }
])('keeps incomplete or inconsistent trial receipts unverified', (trial) => {
  expect(presentRecordedKleinCall(nativeTrial(trial)).statusLabel).toBe('需要输入或核实');
});

it('preserves running and failed calls and never reads a trial verdict from unrelated tools', () => {
  const trial = {
    status: 'passed',
    observation: trialObservation,
    checks: [{ header: 'Contact', matched: true }]
  };
  expect(presentRecordedKleinCall(nativeTrial(trial, 'running')).statusLabel).toBe('执行中');
  const receipt = { output: { isError: true, value: trial, error: { message: 'web_error' } } };
  expect(
    presentRecordedKleinCall({ tool: 'klein.trial', status: 'failed', receipt })
  ).toMatchObject({
    statusLabel: '执行失败',
    error: 'web_error',
    technical: receipt
  });
  expect(
    presentRecordedKleinCall({ tool: 'klein.trial', status: 'succeeded', receipt }).statusLabel
  ).toBe('需要输入或核实');
  expect(
    presentRecordedKleinCall({
      tool: 'another.trial',
      status: 'succeeded',
      receipt: { parameters: { operation: 'klein.trial' }, output: trial }
    }).statusLabel
  ).toBe('已完成');
});

it('shows an unsent superseded model call without implying a result or pending execution', () => {
  expect(
    presentCall({
      kind: 'model',
      tool: 'governed',
      status: 'superseded',
      lastEventType: 'call.started'
    })
  ).toMatchObject({
    status: 'superseded',
    statusLabel: '已由新输入接续'
  });
});

it('leaves plan updates to the plan card and names other agent tools', () => {
  expect(callPresentationRole({ tool: 'agent.plan', status: 'succeeded' })).toBe('internal');
  expect(callPresentationRole({ tool: 'agent.finish', status: 'succeeded' })).toBe('internal');
  expect(callPresentationRole({ tool: 'agent.finish', status: 'cancelled' })).toBe('internal');
  expect(callPresentationRole({ tool: 'agent.finish', status: 'failed' })).toBe('call');
  expect(presentCall({ tool: 'tools.load', status: 'running' }).label).toBe('查看可用能力');
  expect(presentCall({ tool: 'agent.result', status: 'running' }).label).toBe('读取完整结果');
});

it('resolves an Office document id to its file name from this session only', () => {
  const office = (sessionId: string, name: string) => ({
    itemId: `office-${sessionId}`,
    sessionId,
    kind: 'call' as const,
    parentItemId: null,
    revision: 1,
    throughCursor: '1',
    audience: 'members' as const,
    payload: {
      tool: 'office.use',
      status: 'succeeded',
      receipt: {
        parameters: { operation: 'create', arguments: { title: name } },
        output: { documentId: 'doc-1', sourceName: name }
      }
    }
  });
  const edit = {
    ...office('s1', '行程.html'),
    payload: { tool: 'office.transact', receipt: { parameters: { documentId: 'doc-1' } } }
  };
  expect(recordedTools.targetName(edit, [office('s1', '行程.html')])).toBe('行程.html');
  expect(recordedTools.targetName(edit, [office('s2', '别处.html')])).toBeUndefined();
});

const delegation = (
  id: string,
  waitFor: string[] = [],
  sourceInputSeq = 1,
  parentItemId: string | null = null
) => ({
  itemId: `delegation:${id}`,
  parentItemId,
  payload: {
    delegationId: id,
    sourceInputSeq,
    status: 'running',
    detail: JSON.stringify({ kind: 'task', waitFor })
  }
});

it('marks only sub-tasks that run side by side as parallel', () => {
  expect(parallelDelegations([delegation('a')])).toEqual(new Set());
  expect(parallelDelegations([delegation('a'), delegation('b', ['a'])])).toEqual(new Set());
  expect(parallelDelegations([delegation('a'), delegation('b')])).toEqual(
    new Set(['delegation:a', 'delegation:b'])
  );
  expect(parallelDelegations([delegation('a'), delegation('b', ['a']), delegation('c')])).toEqual(
    new Set(['delegation:a', 'delegation:c'])
  );
  expect(parallelDelegations([delegation('a', [], 1), delegation('b', [], 2)])).toEqual(new Set());
  expect(parallelDelegations([delegation('a'), delegation('b', [], 1, 'delegation:x')])).toEqual(
    new Set()
  );
});

it('keeps sequential returns on the mainline and groups overlapping siblings', () => {
  const branch = (id: string, start: number, end: number) => {
    const row = delegation(id);
    return {
      ...row,
      payload: {
        ...row.payload,
        parentRunId: 'parent',
        status: 'settled',
        createdAt: new Date(start).toISOString(),
        updatedAt: new Date(end).toISOString()
      }
    };
  };
  const a = branch('a', 10, 20);
  expect(parallelDelegations([a, branch('b', 20, 25)])).toEqual(new Set());
  expect(parallelDelegations([a, branch('b', 19, 25)])).toEqual(
    new Set(['delegation:a', 'delegation:b'])
  );
});

it('translates a code-only Office failure without inventing its cause or altering the receipt', () => {
  const receipt = { error: 'invalid_request' };
  expect(presentCall({ tool: 'office.use', status: 'failed', receipt })).toMatchObject({
    status: 'failed',
    error: '文档调用参数不符合工具要求。',
    technical: receipt
  });
  const specific = { error: 'The actual tool returned a specific parameter error.' };
  expect(presentCall({ tool: 'office.use', receipt: specific }).error).toBe(specific.error);
  expect(presentCall({ tool: 'another.tool', receipt }).error).toBe('invalid_request');
});

it('keeps actual slide text and paragraph structure without exposing element or correlation IDs', () => {
  const paragraphs = [
    { text: '实际创建与保存' },
    { text: '两页内容核对' },
    { text: '固定版本下载' }
  ];
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          {
            type: 'replaceText',
            elementId: 'element-internal',
            paragraphId: 'paragraph-internal',
            expectedText: '标题',
            text: '会话真实产物'
          },
          { type: 'setTextBody', elementId: 'body-internal', paragraphs },
          {
            type: 'insertSlide',
            afterSlideId: 'slide-internal',
            clientRef: 'correlation-internal',
            title: '核对范围',
            bullets: ['固定版本下载']
          }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('-internal');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '替换文字', 原文: '标题', 正文: '会话真实产物' },
      { 操作: '设置正文', 段落: paragraphs },
      { 操作: '新增幻灯片', 标题: '核对范围', 要点: ['固定版本下载'] }
    ]
  });
  expect(view.technical).toBe(receipt);
});

it('preserves actual spreadsheet values and formulas while hiding worksheet addressing', () => {
  const values = [
    ['sheetId 是正文', 0, '=B2*109'],
    ['文档团队', 7, '=SUM(B2:B3)']
  ];
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'document-internal',
        baseVersion: 2,
        commands: JSON.stringify([
          { type: 'renameSheet', sheetId: 's1', name: '数据核对' },
          { type: 'setRangeValues', sheetId: 's1', range: 'A2:C3', values, parseFormulas: true },
          { type: 'setCellFormula', sheetId: 's1', cell: 'C4', formula: '=SUM(C2:C3)' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('"sheetId"');
  expect(view.input).toEqual({
    基于版本: 2,
    修改内容: [
      { 操作: '重命名工作表', 名称: '数据核对' },
      { 操作: '写入单元格区域', 单元格区域: 'A2:C3', 内容: values, 识别公式: true },
      { 操作: '设置单元格公式', 单元格: 'C4', 公式: '=SUM(C2:C3)' }
    ]
  });
  expect(view.technical).toBe(receipt);
});

it('names row and column structural edits instead of leaking their raw command and field names', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'internal-document',
        baseVersion: 3,
        commands: JSON.stringify([
          { type: 'insertRows', sheetId: 's1', atRow: 3, count: 2 },
          { type: 'deleteColumns', sheetId: 's1', atCol: 2, count: 1 },
          { type: 'insertCells', sheetId: 's1', range: 'B2:C3', shift: 'down' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('insertRows');
  expect(JSON.stringify(view.input)).not.toContain('deleteColumns');
  expect(JSON.stringify(view.input)).not.toContain('atRow');
  expect(JSON.stringify(view.input)).not.toContain('atCol');
  expect(view.input).toEqual({
    基于版本: 3,
    修改内容: [
      { 操作: '插入行', 起始行: 3, 数量: 2 },
      { 操作: '删除列', 起始列: 2, 数量: 1 },
      { 操作: '插入单元格', 单元格区域: 'B2:C3', 移动方向: '下移' }
    ]
  });
});

it('names a worksheet visibility change instead of leaking its raw value', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'setSheetVisibility', sheetId: 's1', visibility: 'hidden' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('"hidden"');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [{ 操作: '工作表可见性', 可见性: '隐藏' }]
  });
});

it('names a cell vertAlign, diagonal border and table-to-text separator instead of leaking their raw values', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          {
            type: 'setCellStyle',
            sheetId: 's1',
            cell: 'A1',
            style: { vertAlign: 'superscript', diagonalBorder: 'up' }
          },
          { type: 'convertTableToText', blockId: 't1', separator: 'comma' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('superscript');
  expect(JSON.stringify(view.input)).not.toContain('"up"');
  expect(JSON.stringify(view.input)).not.toContain('"comma"');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '设置单元格样式', 单元格: 'A1', 样式: { 上下标: '上标', 对角线: '向上' } },
      { 操作: '表格转换为文本', 分隔符: '逗号' }
    ]
  });
});

it('names a cell fill pattern and text-body style policy instead of leaking their raw values', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'setCellStyle', sheetId: 's1', cell: 'A1', style: { fillPattern: 'gray125' } },
          {
            type: 'setTextBody',
            elementId: 'e1',
            stylePolicy: 'preserveRuns',
            paragraphs: [{ runs: [{ text: 'x' }] }]
          }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('gray125');
  expect(JSON.stringify(view.input)).not.toContain('preserveRuns');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '设置单元格样式', 单元格: 'A1', 样式: { 填充图案: '12.5% 灰' } },
      {
        操作: '设置正文',
        样式处理: '保留现有格式',
        段落: [{ runs: [{ text: 'x' }] }]
      }
    ]
  });
});

it('names a cell reading order number instead of leaking the raw value', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'setCellStyle', sheetId: 's1', cell: 'A1', style: { readingOrder: 2 } }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('"阅读顺序":2');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [{ 操作: '设置单元格样式', 单元格: 'A1', 样式: { 阅读顺序: '从右到左' } }]
  });
});

it('names a cell border line style instead of leaking its raw value', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'setCellStyle', sheetId: 's1', cell: 'A1', style: { border: 'thin' } }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('"thin"');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [{ 操作: '设置单元格样式', 单元格: 'A1', 样式: { 边框: '细线' } }]
  });
});

it('names a word shape preset instead of leaking its DrawingML code', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'insertShape', blockId: 'p1', preset: 'roundRect', widthPt: 100, heightPt: 50 },
          { type: 'insertShape', blockId: 'p2', preset: 'smileyFace', widthPt: 60, heightPt: 60 }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('roundRect');
  expect(JSON.stringify(view.input)).not.toContain('smileyFace');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '插入形状', 预设: '圆角矩形', 宽度: 100, 高度: 50 },
      { 操作: '插入形状', 预设: '笑脸', 宽度: 60, 高度: 60 }
    ]
  });
});

it('names paragraph tab stop fields and values instead of leaking their raw names', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          {
            type: 'setParagraphStyle',
            blockId: 'p1',
            tabStops: [{ posPt: 100, align: 'decimal', leader: 'dot' }]
          }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('posPt');
  expect(JSON.stringify(view.input)).not.toContain('"decimal"');
  expect(JSON.stringify(view.input)).not.toContain('"dot"');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      {
        操作: '设置段落样式',
        制表位: [{ 位置: 100, 对齐: '小数点对齐', 前导符: '点' }]
      }
    ]
  });
});

it('names a paragraph list format instead of leaking its numbering code', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'setParagraphList', blockId: 'p1', format: 'lowerRoman', level: 1 }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('lowerRoman');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [{ 操作: '设置段落列表', 格式: '小写罗马数字', 级别: 1 }]
  });
});

it('names a page border mode instead of leaking its raw value', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'setPageLayout', blockId: 'p1', pageLayout: { pageBorder: 'box' } }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('"box"');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [{ 操作: '设置页面布局', 页面布局: { 页面边框: '方框' } }]
  });
});

it('names a slide layout instead of leaking its code and the setSlideLayout command', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'insertSlide', clientRef: 'c1', title: 'T', layout: 'metrics' },
          { type: 'setSlideLayout', slideId: 's1', layout: 'case-study' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('metrics');
  expect(JSON.stringify(view.input)).not.toContain('case-study');
  expect(JSON.stringify(view.input)).not.toContain('setSlideLayout');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '新增幻灯片', 标题: 'T', 版式: '关键指标' },
      { 操作: '设置幻灯片版式', 版式: '案例对照' }
    ]
  });
});

it('names a slide element stacking order instead of reusing the print order label', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'setElementOrder', elementId: 'e1', order: 'front' },
          { type: 'setElementOrder', elementId: 'e2', order: 'backward' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('"front"');
  expect(JSON.stringify(view.input)).not.toContain('"backward"');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '调整对象层次', 层次: '置于顶层' },
      { 操作: '调整对象层次', 层次: '下移一层' }
    ]
  });
});

it('names the remaining pptx structural commands instead of leaking their raw ids', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'duplicateElement', elementId: 'e1', clientRef: 'c1' },
          { type: 'deleteElement', elementId: 'e2' },
          { type: 'groupElements', slideId: 's1', elementIds: ['e3', 'e4'] },
          { type: 'ungroupElement', elementId: 'e5' },
          { type: 'applyTheme', theme: 'tech' },
          { type: 'setSlideHidden', slideId: 's1', hidden: true },
          { type: 'setBrandMark', assetId: 'a1' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of [
    'duplicateElement',
    'deleteElement',
    'groupElements',
    'ungroupElement',
    'applyTheme',
    'setSlideHidden',
    'setBrandMark'
  ])
    expect(JSON.stringify(view.input)).not.toContain(raw);
});

it('names pptx geometry, picture and slide-size fields instead of leaking raw keys', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          {
            type: 'setTransform',
            elementId: 'e1',
            xEmu: 100,
            yEmu: 200,
            cxEmu: 300,
            cyEmu: 400,
            rotationDeg: 45,
            flipH: true
          },
          { type: 'setPictureTransparency', elementId: 'e2', transparency: 30 },
          {
            type: 'setPictureCrop',
            elementId: 'e3',
            crop: { left: 5, top: 5, right: 5, bottom: 5 }
          },
          { type: 'setSlideSize', size: 'widescreen' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of [
    'xEmu',
    'yEmu',
    'cxEmu',
    'cyEmu',
    'rotationDeg',
    'flipH',
    'transparency',
    'widescreen'
  ])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      {
        操作: '调整对象位置尺寸',
        水平位置: 100,
        垂直位置: 200,
        宽度: 300,
        高度: 400,
        旋转角度: 45,
        水平翻转: true
      },
      { 操作: '设置图片透明度', 透明度: 30 },
      { 操作: '裁剪图片', 裁剪: { 左: 5, 上: 5, 右: 5, 下: 5 } },
      { 操作: '设置幻灯片比例', 比例: '宽屏' }
    ]
  });
});

it('names pptx table cells, row height and image fields while hiding asset ids', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          {
            type: 'insertTable',
            slideId: 's1',
            clientRef: 'c1',
            rows: 2,
            columns: 2,
            cells: [
              ['a', 'b'],
              ['d', 'e']
            ]
          },
          { type: 'setTableRowHeight', elementId: 'e1', row: 0, heightEmu: 100 },
          {
            type: 'insertImage',
            slideId: 's1',
            clientRef: 'c1',
            assetId: 'asset-internal',
            requirePlaceholder: true
          }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('asset-internal');
  expect(JSON.stringify(view.input)).not.toContain('"cells"');
  expect(JSON.stringify(view.input)).not.toContain('heightEmu');
  expect(JSON.stringify(view.input)).not.toContain('requirePlaceholder');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      {
        操作: '插入表格',
        行数: 2,
        列数: 2,
        单元格: [
          ['a', 'b'],
          ['d', 'e']
        ]
      },
      { 操作: '设置表格行高', 行: 0, 行高: 100 },
      { 操作: '插入图片', 使用占位符: true }
    ]
  });
});

it('names the xlsx reorder-range-rows source rows field', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          {
            type: 'reorderRangeRows',
            sheetId: 's1',
            range: 'A1:B4',
            sourceRows: [0, 1],
            toIndex: 2
          }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('sourceRows');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [{ 操作: '排序', 单元格区域: 'A1:B4', 源行: [0, 1], 目标位置: 2 }]
  });
});

it('names xlsx paper-size codes Letter and Legal while keeping A-series', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'setPaperSize', sheetId: 's1', paperSize: 'Letter' },
          { type: 'setPaperSize', sheetId: 's1', paperSize: 'Legal' },
          { type: 'setPaperSize', sheetId: 's1', paperSize: 'A4' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of ['"Letter"', '"Legal"']) expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '设置纸张大小', 纸张大小: '信纸' },
      { 操作: '设置纸张大小', 纸张大小: '法律文书' },
      { 操作: '设置纸张大小', 纸张大小: 'A4' }
    ]
  });
});

it('names the xlsx default-column-width command instead of its raw type', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([{ type: 'setDefaultColumnWidth', sheetId: 's1', width: 12 }])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('setDefaultColumnWidth');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [{ 操作: '设置默认列宽', 宽度: 12 }]
  });
});

it('names the xlsx default-row-height command instead of its raw type', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([{ type: 'setDefaultRowHeight', sheetId: 's1', height: 20 }])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('setDefaultRowHeight');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [{ 操作: '设置默认行高', 高度: 20 }]
  });
});

it('names the xlsx data-validation source and conditional-format none rule', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          {
            type: 'setDataValidation',
            sheetId: 's1',
            range: 'A1:A5',
            kind: 'listSource',
            source: '$D$1:$D$3'
          },
          { type: 'setConditionalFormat', sheetId: 's1', range: 'A1:B2', rule: 'none' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of ['"source"', 'none']) expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '设置数据验证', 单元格区域: 'A1:A5', 验证类型: '列表来源', 来源: '$D$1:$D$3' },
      { 操作: '设置条件格式', 单元格区域: 'A1:B2', 规则: '无' }
    ]
  });
});

it('names the docx delete-paragraph command and paragraph link field', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'deleteParagraph', blockId: 'p1' },
          { type: 'insertParagraph', afterBlockId: 'p1', text: 'x', link: '#书签' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of ['"deleteParagraph"', '"link"'])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [{ 操作: '删除段落' }, { 操作: '插入段落', 正文: 'x', 内部链接: '#书签' }]
  });
});

it('names docx image commands and alt text while hiding image locators', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          {
            type: 'insertImage',
            blockId: 'p1',
            segmentIndex: 0,
            start: 5,
            assetId: 'asset-internal',
            widthPt: 100,
            heightPt: 50,
            alt: '示意图'
          },
          {
            type: 'replaceImage',
            blockId: 'p1',
            imageId: 'image-internal',
            imageIndex: 0,
            assetId: 'asset-internal'
          },
          {
            type: 'setImageProperties',
            blockId: 'p1',
            imageId: 'image-internal',
            imageIndex: 0,
            widthPt: 100,
            alt: '示意图'
          },
          { type: 'deleteImage', blockId: 'p1', imageId: 'image-internal', imageIndex: 0 }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of [
    '"replaceImage"',
    '"setImageProperties"',
    '"deleteImage"',
    'image-internal',
    '"imageId"',
    'imageIndex',
    '"alt"',
    'asset-internal'
  ])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '插入图片', 片段序号: 0, 起始位置: 5, 宽度: 100, 高度: 50, 替代文字: '示意图' },
      { 操作: '替换图片' },
      { 操作: '设置图片属性', 宽度: 100, 替代文字: '示意图' },
      { 操作: '删除图片' }
    ]
  });
});

it('names the docx document-background none keyword instead of the raw token', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([{ type: 'setDocumentBackground', color: 'none' }])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('"none"');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [{ 操作: '设置文档背景', 颜色: '无' }]
  });
});

it('names pptx background colour keywords instead of raw tokens', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'setMasterBackground', color: 'transparent' },
          { type: 'setSlideBackground', slideId: 's', color: 'inherit' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of ['transparent', 'inherit'])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '设置母版背景', 颜色: '透明' },
      { 操作: '设置幻灯片背景', 颜色: '跟随母版' }
    ]
  });
});

it('names pptx theme-colour slots and chart-series fields instead of raw keys', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          {
            type: 'setThemeColors',
            colors: { ink: '#111111', accent: '#FF0000', accent3: '#00FF00' }
          },
          {
            type: 'setChartData',
            elementId: 'e',
            chartType: 'bar',
            categories: ['A'],
            series: [{ name: '销量', values: [1, 2] }]
          }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of ['accent3', '"ink"', '"accent"', '"values"'])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      {
        操作: '设置主题颜色',
        颜色: { 主文字: '#111111', 强调色: '#FF0000', '强调色 3': '#00FF00' }
      },
      {
        操作: '设置图表数据',
        图表类型: '条形图',
        分类: ['A'],
        数据系列: [{ 名称: '销量', 内容: [1, 2] }]
      }
    ]
  });
});

it('names pptx drawing-layer fields instead of leaking their raw keys', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          {
            type: 'insertDrawing',
            slideId: 's',
            layers: [
              { name: '方块', kind: 'roundRect', x: 1, y: 2, w: 3, h: 4, fill: '#FF0000' },
              { name: '文字', kind: 'text', text: '标题', size: 24, bold: true }
            ]
          }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of ['"layers"', '"kind"', 'roundRect', '"text"'])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      {
        操作: '插入图形',
        图层: [
          {
            名称: '方块',
            形状: '圆角矩形',
            水平位置: 1,
            垂直位置: 2,
            宽度: 3,
            高度: 4,
            填充: '#FF0000'
          },
          { 名称: '文字', 形状: '文本框', 正文: '标题', 字号: 24, 加粗: true }
        ]
      }
    ]
  });
});

it('names the pptx rearrange-theme variant instead of leaking its raw id', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'rearrangeTheme', theme: 'civic', variant: 'government' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of ['"variant"', 'government'])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [{ 操作: '调整主题配色', 主题: '政务', 配色: '政务庄重' }]
  });
});

it('names pptx picture-placement and canvas-headline nested fields', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          {
            type: 'insertImage',
            picture: { fit: 'cover', focusX: 50, focusY: 50, behindText: true },
            slideId: 's',
            clientRef: 'c',
            assetId: 'x'
          },
          {
            type: 'insertSlide',
            clientRef: 'c',
            headline: { x: 1, y: 2, w: 3, h: 4, size: 5 }
          }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of ['"picture"', 'focusX', 'focusY', 'behindText', '"headline"'])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      {
        操作: '插入图片',
        图片摆放: { 填充方式: '填充', 水平焦点: 50, 垂直焦点: 50, 置于文字后: true }
      },
      {
        操作: '新增幻灯片',
        标题区域: { 水平位置: 1, 垂直位置: 2, 宽度: 3, 高度: 4, 字号: 5 }
      }
    ]
  });
});

it('names pptx theme, chart-placeholder and table-style fields instead of raw ids', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'insertSlide', clientRef: 'c', theme: 'tech' },
          { type: 'applyTheme', theme: 'civic' },
          {
            type: 'insertChart',
            sharePlaceholder: true,
            slideId: 's',
            clientRef: 'c',
            chartType: 'column',
            categories: ['A']
          },
          { type: 'setTableStyle', elementId: 'e', styleId: '{5C225BA2}' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of ['"theme"', 'sharePlaceholder', 'styleId', 'tech', 'civic'])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '新增幻灯片', 主题: '科技紫' },
      { 操作: '应用主题', 主题: '政务' },
      { 操作: '插入图表', 共享占位符: true, 图表类型: '柱形图', 分类: ['A'] },
      { 操作: '设置表格样式', 表格样式: '{5C225BA2}' }
    ]
  });
});

it('names pptx text-edit overflow, soft-break and range fields instead of raw keys', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          {
            type: 'replaceText',
            elementId: 'e',
            expectedText: 'a',
            text: 'b',
            allowOverflow: true
          },
          {
            type: 'setSoftBreak',
            elementId: 'e',
            paragraphId: 'p',
            offset: 3,
            expectedText: 'q',
            action: 'insert'
          },
          {
            type: 'setTextRangeStyle',
            elementId: 'e',
            range: { startScalar: 0, endScalar: 2 },
            expectedText: 'ab',
            baseline: 30000
          }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of ['allowOverflow', 'offset', 'action', 'startScalar', 'endScalar']) {
    expect(JSON.stringify(view.input)).not.toContain(raw);
  }
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '替换文字', 原文: 'a', 正文: 'b', 允许溢出: true },
      { 操作: '设置软换行', 偏移: 3, 原文: 'q', 换行操作: '插入' },
      {
        操作: '设置文字区间样式',
        文字区间: { 起始位置: 0, 结束位置: 2 },
        原文: 'ab',
        基线偏移: 30000
      }
    ]
  });
});

it('names pptx bullet and table-row source fields instead of raw keys', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          {
            type: 'setParagraphProps',
            elementId: 'e1',
            bullet: 'char',
            bulletChar: '•',
            bulletColor: '#FF0000'
          },
          { type: 'insertTableRow', elementId: 'e2', row: 1, sourceRow: 0 },
          { type: 'insertTableColumn', elementId: 'e3', column: 1, sourceColumn: 0 }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of ['bulletChar', 'bulletColor', 'sourceRow', 'sourceColumn']) {
    expect(JSON.stringify(view.input)).not.toContain(raw);
  }
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '设置段落属性', 项目符号: '字符', 符号字符: '•', 符号颜色: '#FF0000' },
      { 操作: '插入表格行', 行: 1, 源行: 0 },
      { 操作: '插入表格列', 列: 1, 源列: 0 }
    ]
  });
});

it('names pptx style, table-style, theme-font and chart fields instead of raw keys', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          {
            type: 'setElementStyle',
            elementId: 'e1',
            lineColor: '#FF0000',
            lineWidthPt: 2,
            glow: true,
            characterSpacingPt: 3,
            softEdgePt: 5,
            textInsets: { left: 1, top: 2, right: 3, bottom: 4 }
          },
          { type: 'setTableStyle', elementId: 'e2', firstRow: true, bandRow: true },
          { type: 'setThemeFonts', majorLatin: 'Arial', minorEa: '宋体' },
          {
            type: 'insertChart',
            slideId: 's1',
            clientRef: 'c1',
            showLegend: true,
            categories: ['A']
          }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of [
    'lineColor',
    'lineWidthPt',
    'glow',
    'characterSpacingPt',
    'softEdgePt',
    'textInsets',
    'firstRow',
    'bandRow',
    'majorLatin',
    'minorEa',
    'showLegend',
    'categories'
  ])
    expect(JSON.stringify(view.input)).not.toContain(raw);
});

it('names the pptx element style command and its line dash, text anchor and auto fit', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          {
            type: 'setElementStyle',
            elementId: 'e1',
            lineDash: 'lgDash',
            textAnchor: 'bottom',
            autoFit: 'shrinkText',
            align: 'right'
          }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('setElementStyle');
  expect(JSON.stringify(view.input)).not.toContain('lgDash');
  expect(JSON.stringify(view.input)).not.toContain('shrinkText');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      {
        操作: '设置对象样式',
        线型: '长虚线',
        文字锚点: '底端对齐',
        自动调整: '缩小文字',
        对齐: '右对齐'
      }
    ]
  });
});

it('names the pptx paragraph props command and its bullet mode and numbering', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          {
            type: 'setParagraphProps',
            elementId: 'e1',
            paragraphId: 'p1',
            bullet: 'number',
            bulletNumberType: 'alphaLcPeriod',
            indentLevel: 2
          }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('setParagraphProps');
  expect(JSON.stringify(view.input)).not.toContain('"number"');
  expect(JSON.stringify(view.input)).not.toContain('alphaLcPeriod');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      {
        操作: '设置段落属性',
        项目符号: '数字',
        编号类型: '小写字母加句点',
        缩进级别: 2
      }
    ]
  });
});

it('names text direction, slide transition and table cell anchor commands and values', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'setTextDirection', elementId: 'e1', direction: 'vert270' },
          { type: 'setSlideTransition', slideId: 's1', effect: 'wipe', durationMs: 500 },
          { type: 'setTableCellAnchor', elementId: 'e2', row: 0, column: 0, anchor: 'center' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(JSON.stringify(view.input)).not.toContain('setTextDirection');
  expect(JSON.stringify(view.input)).not.toContain('setSlideTransition');
  expect(JSON.stringify(view.input)).not.toContain('setTableCellAnchor');
  expect(JSON.stringify(view.input)).not.toContain('"vert270"');
  expect(JSON.stringify(view.input)).not.toContain('"wipe"');
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '设置文字方向', 文字方向: '竖排（逆时针）' },
      { 操作: '设置幻灯片切换', 切换效果: '擦除', 时长: 500 },
      { 操作: '设置表格单元格垂直对齐', 行: 0, 列: 0, 垂直对齐: '居中' }
    ]
  });
});

it('names print and page setup spreadsheet edits instead of leaking raw command names', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'internal-document',
        baseVersion: 4,
        commands: JSON.stringify([
          { type: 'setPageOrientation', sheetId: 's1', orientation: 'landscape' },
          { type: 'setPaperSize', sheetId: 's1', paperSize: 'A4' },
          { type: 'setPageScale', sheetId: 's1', scale: 80 },
          { type: 'setPrintArea', sheetId: 's1', range: 'A1:D20' },
          { type: 'setRowHidden', sheetId: 's1', row: '3:5', hidden: true },
          { type: 'setColumnHidden', sheetId: 's1', column: 'B', hidden: false }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of [
    'setPageOrientation',
    'setPaperSize',
    'setPageScale',
    'setPrintArea',
    'setRowHidden',
    'hidden'
  ])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 4,
    修改内容: [
      { 操作: '设置页面方向', 页面方向: '横向' },
      { 操作: '设置纸张大小', 纸张大小: 'A4' },
      { 操作: '设置打印缩放', 缩放比例: 80 },
      { 操作: '设置打印区域', 单元格区域: 'A1:D20' },
      { 操作: '隐藏或显示行', 行: '3:5', 隐藏: true },
      { 操作: '隐藏或显示列', 列: 'B', 隐藏: false }
    ]
  });
});

it('names the remaining page-setup spreadsheet edits instead of leaking raw command names', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'internal-document',
        baseVersion: 6,
        commands: JSON.stringify([
          { type: 'setPageMargins', sheetId: 's1', preset: 'narrow' },
          { type: 'setPageMarginsHeaderFooter', sheetId: 's1', header: 0.3, footer: 0.3 },
          { type: 'setPrintOptions', sheetId: 's1', gridLines: true, horizontalCentered: true },
          { type: 'setPageBlackAndWhite', sheetId: 's1', blackAndWhite: true },
          { type: 'setPageCopies', sheetId: 's1', copies: 2 },
          { type: 'setPageDraft', sheetId: 's1', draft: true },
          { type: 'setPageCellComments', sheetId: 's1', cellComments: 'atEnd' },
          { type: 'setPageErrors', sheetId: 's1', errors: 'dash' },
          { type: 'setHeaderFooterOddEven', sheetId: 's1', differentOddEven: true },
          { type: 'setHeaderFooterFirstPage', sheetId: 's1', differentFirst: true },
          { type: 'setHeaderFooterScaleWithDoc', sheetId: 's1', scaleWithDoc: false },
          { type: 'setHeaderFooterAlignWithMargins', sheetId: 's1', alignWithMargins: true },
          { type: 'setSheetPageBreakZoom', sheetId: 's1', zoom: 75 },
          { type: 'setSheetPageLayoutZoom', sheetId: 's1', zoomScale: 90 },
          { type: 'setSheetNormalZoom', sheetId: 's1', zoomScale: 120 },
          { type: 'setFirstPageNumber', sheetId: 's1', firstPageNumber: 3 },
          { type: 'setPageOrder', sheetId: 's1', order: 'overThenDown' },
          { type: 'setPageFit', sheetId: 's1', width: 1, height: 2 },
          { type: 'setColumnPageBreak', sheetId: 's1', columns: [3], enabled: true },
          { type: 'setRowPageBreak', sheetId: 's1', rows: [5], enabled: true },
          { type: 'setPrintHeaderFooter', sheetId: 's1', header: '标题', footer: '页码' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of [
    'setPageMargins',
    'setPrintOptions',
    'setPageBlackAndWhite',
    'setPageCopies',
    'setPageDraft',
    'setPageCellComments',
    'setPageErrors',
    'setHeaderFooterOddEven',
    'setHeaderFooterFirstPage',
    'setHeaderFooterScaleWithDoc',
    'setHeaderFooterAlignWithMargins',
    'setSheetPageBreakZoom',
    'setSheetPageLayoutZoom',
    'setSheetNormalZoom',
    'setFirstPageNumber',
    'setPageOrder',
    'setPageFit',
    'setColumnPageBreak',
    'setRowPageBreak',
    'setPrintHeaderFooter',
    'preset',
    'blackAndWhite',
    'cellComments',
    'differentOddEven',
    'differentFirst',
    'scaleWithDoc',
    'alignWithMargins',
    'firstPageNumber',
    'overThenDown'
  ])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 6,
    修改内容: [
      { 操作: '设置页边距', 预设: '窄' },
      { 操作: '设置页眉页脚边距', 页眉: 0.3, 页脚: 0.3 },
      { 操作: '设置打印选项', 打印网格线: true, 水平居中: true },
      { 操作: '设置黑白打印', 黑白打印: true },
      { 操作: '设置打印份数', 份数: 2 },
      { 操作: '设置草稿打印', 草稿质量: true },
      { 操作: '设置批注打印方式', 批注: '在末尾' },
      { 操作: '设置错误值打印方式', 错误值: '显示为 --' },
      { 操作: '设置奇偶页页眉页脚', 奇偶页不同: true },
      { 操作: '设置首页页眉页脚', 首页不同: true },
      { 操作: '设置页眉页脚随文档缩放', 随文档缩放: false },
      { 操作: '设置页眉页脚对齐页边距', 对齐页边距: true },
      { 操作: '设置分页预览缩放', 缩放比例: 75 },
      { 操作: '设置页面布局缩放', 缩放比例: 90 },
      { 操作: '设置普通视图缩放', 缩放比例: 120 },
      { 操作: '设置起始页码', 起始页码: 3 },
      { 操作: '设置打印顺序', 打印顺序: '先向右后向下' },
      { 操作: '设置打印页数', 宽度: 1, 高度: 2 },
      { 操作: '设置列分页符', 列数: [3], 启用: true },
      { 操作: '设置行分页符', 行数: [5], 启用: true },
      { 操作: '设置打印页眉页脚', 页眉: '标题', 页脚: '页码' }
    ]
  });
});

it('names table, chart and defined-name spreadsheet edits instead of leaking raw command names', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'internal-document',
        baseVersion: 7,
        commands: JSON.stringify([
          {
            type: 'setTable',
            sheetId: 's1',
            range: 'A1:C4',
            name: '销售',
            styleName: 'TableStyleMedium2',
            totalsRow: true
          },
          {
            type: 'setTableStyle',
            sheetId: 's1',
            tableName: '销售',
            styleName: 'TableStyleMedium4'
          },
          { type: 'removeTable', sheetId: 's1', tableName: '销售' },
          {
            type: 'insertChart',
            sheetId: 's1',
            range: 'A1:C4',
            chartType: 'line',
            title: '趋势',
            showValues: true
          },
          { type: 'moveChart', sheetId: 's1', chartId: 'chart-1', deltaX: 20, deltaY: -10 },
          { type: 'deleteChart', sheetId: 's1', chartId: 'chart-1' },
          { type: 'setDefinedName', name: '区间', refersTo: 'Sheet1!$A$1:$B$2' },
          { type: 'deleteDefinedName', name: '区间' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of [
    'setTable',
    'setTableStyle',
    'removeTable',
    'insertChart',
    'moveChart',
    'deleteChart',
    'setDefinedName',
    'deleteDefinedName',
    'tableName',
    'styleName',
    'totalsRow',
    'chartType',
    'showValues',
    'chartId',
    'deltaX',
    'deltaY',
    'refersTo',
    'doughnut'
  ])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 7,
    修改内容: [
      {
        操作: '创建表格',
        单元格区域: 'A1:C4',
        名称: '销售',
        表格样式: 'TableStyleMedium2',
        汇总行: true
      },
      { 操作: '设置表格样式', 表格名称: '销售', 表格样式: 'TableStyleMedium4' },
      { 操作: '转换为普通区域', 表格名称: '销售' },
      { 操作: '插入图表', 单元格区域: 'A1:C4', 图表类型: '折线图', 标题: '趋势', 显示数值: true },
      { 操作: '移动图表', 图表标识: 'chart-1', 水平位移: 20, 垂直位移: -10 },
      { 操作: '删除图表', 图表标识: 'chart-1' },
      { 操作: '设置名称', 名称: '区间', 引用位置: 'Sheet1!$A$1:$B$2' },
      { 操作: '删除名称', 名称: '区间' }
    ]
  });
});

it('names range-style and conditional-format spreadsheet edits, including their nested objects', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'internal-document',
        baseVersion: 8,
        commands: JSON.stringify([
          {
            type: 'setRangeStyle',
            sheetId: 's1',
            range: 'A1:C3',
            style: { bold: true, textColor: '#FF0000', fillColor: '#FFFF00', align: 'center' }
          },
          {
            type: 'setConditionalFormat',
            sheetId: 's1',
            range: 'A1:C3',
            rule: { operator: 'greaterThan', value1: '100', fill: '#FF0000' }
          },
          {
            type: 'setConditionalFormat',
            sheetId: 's1',
            range: 'D1:D9',
            rule: { preset: 'duplicate', fill: '#00FF00' }
          },
          { type: 'setConditionalFormat', sheetId: 's1', range: 'E1:E9', rule: 'none' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of [
    'setRangeStyle',
    'setConditionalFormat',
    'textColor',
    'fillColor',
    'greaterThan',
    'value1',
    'duplicate',
    'operator'
  ])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 8,
    修改内容: [
      {
        操作: '设置区域样式',
        单元格区域: 'A1:C3',
        样式: {
          加粗: true,
          文字颜色: '#FF0000',
          填充颜色: '#FFFF00',
          对齐: '居中'
        }
      },
      {
        操作: '设置条件格式',
        单元格区域: 'A1:C3',
        规则: { 比较方式: '大于', 值1: '100', 填充: '#FF0000' }
      },
      {
        操作: '设置条件格式',
        单元格区域: 'D1:D9',
        规则: { 预设: '重复值', 填充: '#00FF00' }
      },
      { 操作: '设置条件格式', 单元格区域: 'E1:E9', 规则: '无' }
    ]
  });
});

it('names Word table cell and row styling edits instead of leaking raw command and field names', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'internal-document',
        baseVersion: 1,
        commands: JSON.stringify([
          {
            type: 'setTableCellStyle',
            blockId: 'p1',
            background: '#EEEEEE',
            verticalAlign: 'center',
            horizontalAlign: 'right',
            noWrap: true,
            textDirection: 'tbRl'
          },
          { type: 'setTableShading', blockId: 'p1', background: '#DDDDDD' },
          {
            type: 'setTableRowStyle',
            blockId: 'p1',
            repeatHeader: true,
            rowHeightPt: 24,
            heightRule: 'exact'
          },
          { type: 'setTableBorders', blockId: 'p1', border: 'box', color: '#000000' },
          { type: 'setTableWidth', blockId: 'p1', percent: 80, mode: 'full' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of [
    'setTableCellStyle',
    'setTableShading',
    'setTableRowStyle',
    'setTableBorders',
    'setTableWidth',
    'horizontalAlign',
    'noWrap',
    'textDirection',
    'tbRl',
    'repeatHeader',
    'rowHeightPt',
    'heightRule',
    'percent'
  ])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      {
        操作: '设置表格单元格样式',
        背景: '#EEEEEE',
        垂直对齐: '居中',
        水平对齐: '右对齐',
        不换行: true,
        文字方向: '从上到下（右）'
      },
      { 操作: '设置表格底纹', 背景: '#DDDDDD' },
      { 操作: '设置表格行样式', 重复标题行: true, 行高: 24, 高度规则: '固定值' },
      { 操作: '设置表格边框', 边框: '全部边框', 颜色: '#000000' },
      { 操作: '设置表格宽度', 百分比: 80, 模式: '通栏' }
    ]
  });
});

it('names Word paragraph and run style edits instead of leaking raw command and field names', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'internal-document',
        baseVersion: 1,
        commands: JSON.stringify([
          {
            type: 'setParagraphStyle',
            blockId: 'p1',
            align: 'justify',
            lineSpacingPercent: 150,
            lineSpacingRule: 'exact',
            spaceBeforePt: 6,
            keepNext: true,
            textAlignment: 'center',
            outlineLevel: 1
          },
          {
            type: 'setRunStyle',
            blockId: 'p1',
            start: 0,
            count: 4,
            bold: true,
            italic: true,
            underline: 'wave',
            highlight: 'yellow',
            verticalAlign: 'superscript',
            fontLatin: 'Arial',
            caps: true
          }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of [
    'setParagraphStyle',
    'setRunStyle',
    'lineSpacingPercent',
    'lineSpacingRule',
    'spaceBeforePt',
    'keepNext',
    'textAlignment',
    'outlineLevel',
    'justify',
    'wave',
    'superscript',
    'fontLatin',
    'highlight'
  ])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      {
        操作: '设置段落样式',
        对齐: '两端对齐',
        行距比例: 150,
        行距规则: '固定值',
        段前距: 6,
        与下段同页: true,
        文字对齐: '居中',
        大纲级别: 1
      },
      {
        操作: '设置文字样式',
        起始位置: 0,
        数量: 4,
        加粗: true,
        斜体: true,
        下划线: '波浪线',
        突出显示: '黄色',
        垂直对齐: '上标',
        西文字体: 'Arial',
        全部大写: true
      }
    ]
  });
});

it('names Word ruby, range, TOC, shape and page-layout edits instead of leaking raw command and field names', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'internal-document',
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'setRuby', blockId: 'p1', start: 0, count: 2, rubyText: 'かんじ' },
          { type: 'setTextSegment', blockId: 'p1', segmentIndex: 1, text: '新文字' },
          { type: 'splitParagraph', blockId: 'p1', start: 2, count: 0, nextStyle: 'Normal' },
          {
            type: 'deleteParagraphRange',
            ranges: [
              { blockId: 'p1', start: 0, end: 3, expectedText: 'abc' },
              { blockId: 'p2', start: 1, end: 4, expectedText: 'def' }
            ]
          },
          {
            type: 'replaceParagraphRange',
            text: '新文本',
            ranges: [{ blockId: 'p1', start: 0, end: 3, expectedText: 'abc' }]
          },
          { type: 'insertTableOfContents', afterBlockId: 'p1', maxLevel: 3 },
          { type: 'updateTableOfContents', maxLevel: 2 },
          { type: 'setDocumentBackground', color: '#FFFFFF' },
          { type: 'insertShape', afterBlockId: 'p1', preset: 'rect', widthPt: 100, heightPt: 50 },
          { type: 'insertTextBox', afterBlockId: 'p1', widthPt: 120, heightPt: 40, text: '说明' },
          {
            type: 'setPageLayout',
            pageLayout: {
              pageSize: 'A4',
              orientation: 'landscape',
              marginTopPt: 36,
              pageNumberFormat: 'upperRoman'
            }
          }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of [
    'setRuby',
    'setTextSegment',
    'splitParagraph',
    'deleteParagraphRange',
    'replaceParagraphRange',
    'insertTableOfContents',
    'updateTableOfContents',
    'setDocumentBackground',
    'insertShape',
    'insertTextBox',
    'setPageLayout',
    'rubyText',
    'segmentIndex',
    'nextStyle',
    'ranges',
    'maxLevel',
    'marginTopPt',
    'pageNumberFormat',
    'upperRoman',
    'landscape'
  ])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '设置拼音指南', 起始位置: 0, 数量: 2, 拼音: 'かんじ' },
      { 操作: '替换文字片段', 片段序号: 1, 正文: '新文字' },
      { 操作: '拆分段落', 起始位置: 2, 数量: 0, 下一段样式: 'Normal' },
      {
        操作: '删除文字区间',
        文本区间: [
          { 起始位置: 0, 结束位置: 3, 原文: 'abc' },
          { 起始位置: 1, 结束位置: 4, 原文: 'def' }
        ]
      },
      {
        操作: '替换文字区间',
        正文: '新文本',
        文本区间: [{ 起始位置: 0, 结束位置: 3, 原文: 'abc' }]
      },
      { 操作: '插入目录', 标题级别: 3 },
      { 操作: '更新目录', 标题级别: 2 },
      { 操作: '设置文档背景', 颜色: '#FFFFFF' },
      { 操作: '插入形状', 预设: '矩形', 宽度: 100, 高度: 50 },
      { 操作: '插入文本框', 宽度: 120, 高度: 40, 正文: '说明' },
      {
        操作: '设置页面布局',
        页面布局: {
          纸张大小: 'A4',
          页面方向: '横向',
          上边距: 36,
          页码格式: '大写罗马数字'
        }
      }
    ]
  });
});

it('names Word table cell and row styling edits instead of leaking raw command and field names', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'internal-document',
        baseVersion: 1,
        commands: JSON.stringify([
          {
            type: 'setTableCellStyle',
            blockId: 'p1',
            background: '#EEEEEE',
            verticalAlign: 'center',
            horizontalAlign: 'right',
            noWrap: true,
            textDirection: 'tbRl'
          },
          { type: 'setTableShading', blockId: 'p1', background: '#DDDDDD' },
          {
            type: 'setTableRowStyle',
            blockId: 'p1',
            repeatHeader: true,
            rowHeightPt: 24,
            heightRule: 'exact'
          },
          { type: 'setTableBorders', blockId: 'p1', border: 'box', color: '#000000' },
          { type: 'setTableWidth', blockId: 'p1', percent: 80, mode: 'full' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of [
    'setTableCellStyle',
    'setTableShading',
    'setTableRowStyle',
    'setTableBorders',
    'setTableWidth',
    'horizontalAlign',
    'noWrap',
    'textDirection',
    'tbRl',
    'repeatHeader',
    'rowHeightPt',
    'heightRule',
    'percent'
  ])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      {
        操作: '设置表格单元格样式',
        背景: '#EEEEEE',
        垂直对齐: '居中',
        水平对齐: '右对齐',
        不换行: true,
        文字方向: '从上到下（右）'
      },
      { 操作: '设置表格底纹', 背景: '#DDDDDD' },
      { 操作: '设置表格行样式', 重复标题行: true, 行高: 24, 高度规则: '固定值' },
      { 操作: '设置表格边框', 边框: '全部边框', 颜色: '#000000' },
      { 操作: '设置表格宽度', 百分比: 80, 模式: '通栏' }
    ]
  });
});

it('names cell style and hyperlink spreadsheet edits instead of leaking raw command and field names', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'internal-document',
        baseVersion: 5,
        commands: JSON.stringify([
          { type: 'setCellStyle', sheetId: 's1', cell: 'A1', bold: true, fontSizePt: 12 },
          { type: 'setHyperlink', sheetId: 's1', cell: 'D4', url: 'https://example.com' },
          { type: 'setFilterColumn', sheetId: 's1', colId: 1, values: ['北京', '上海'] }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of ['setCellStyle', 'setHyperlink', 'setFilterColumn', 'fontSizePt', 'colId'])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 5,
    修改内容: [
      { 操作: '设置单元格样式', 单元格: 'A1', 加粗: true, 字号: 12 },
      { 操作: '设置超链接', 单元格: 'D4', 链接地址: 'https://example.com' },
      { 操作: '设置列筛选', 列偏移: 1, 内容: ['北京', '上海'] }
    ]
  });
});

it('names data validation spreadsheet edits and their kind and operator enums instead of leaking raw codes', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'internal-document',
        baseVersion: 6,
        commands: JSON.stringify([
          {
            type: 'setDataValidation',
            sheetId: 's1',
            range: 'A2:A10',
            kind: 'list',
            values: ['是', '否']
          },
          {
            type: 'setDataValidation',
            sheetId: 's1',
            range: 'B2:B10',
            kind: 'whole',
            operator: 'between',
            value1: 1,
            value2: 100
          }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of ['setDataValidation', 'operator', 'between', 'value1'])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 6,
    修改内容: [
      { 操作: '设置数据验证', 单元格区域: 'A2:A10', 验证类型: '下拉列表', 内容: ['是', '否'] },
      {
        操作: '设置数据验证',
        单元格区域: 'B2:B10',
        验证类型: '整数',
        比较方式: '介于',
        值1: 1,
        值2: 100
      }
    ]
  });
});

it('names sheet view mode and calc mode edits and translates their mode enums', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'internal-document',
        baseVersion: 7,
        commands: JSON.stringify([
          { type: 'setSheetViewMode', sheetId: 's1', mode: 'pageLayout' },
          { type: 'setCalcMode', mode: 'manual' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of ['setSheetViewMode', 'setCalcMode', 'pageLayout'])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 7,
    修改内容: [
      { 操作: '设置工作表视图', 模式: '页面布局' },
      { 操作: '设置计算模式', 模式: '手动' }
    ]
  });
});

it('names sheet display toggles instead of leaking raw command and field names', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'internal-document',
        baseVersion: 8,
        commands: JSON.stringify([
          { type: 'setSheetGridlines', sheetId: 's1', show: false },
          { type: 'setShowZeros', sheetId: 's1', show: false },
          { type: 'setSheetRightToLeft', sheetId: 's1', rightToLeft: true },
          { type: 'setSheetZoom', sheetId: 's1', zoomScale: 150 }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of [
    'setSheetGridlines',
    'setShowZeros',
    'setSheetRightToLeft',
    'setSheetZoom',
    'rightToLeft',
    'zoomScale'
  ])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 8,
    修改内容: [
      { 操作: '设置网格线', 显示: false },
      { 操作: '显示零值', 显示: false },
      { 操作: '设置从右到左', 从右到左: true },
      { 操作: '设置工作表缩放', 缩放比例: 150 }
    ]
  });
});

it('names outline and remaining view edits instead of leaking raw command and field names', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'internal-document',
        baseVersion: 9,
        commands: JSON.stringify([
          { type: 'setRowOutline', sheetId: 's1', row: '3:5', level: 2 },
          { type: 'setOutlineSummaryBelow', sheetId: 's1', summaryBelow: false },
          { type: 'setSheetRuler', sheetId: 's1', show: true },
          { type: 'setSheetZoomToFit', sheetId: 's1', fit: true }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of ['setRowOutline', 'setOutlineSummaryBelow', 'setSheetRuler', 'summaryBelow'])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 9,
    修改内容: [
      { 操作: '设置行分级', 行: '3:5', 级别: 2 },
      { 操作: '设置分级汇总在下方', 汇总在下方: false },
      { 操作: '显示标尺', 显示: true },
      { 操作: '设置缩放适应窗口', 适应窗口: true }
    ]
  });
});

it('names Word table structural edits instead of leaking raw command and field names', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'internal-document',
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'insertTableRow', blockId: 'p1', atRow: 2 },
          { type: 'insertTableColumn', blockId: 'p1', atColumn: 1 },
          { type: 'deleteTableRow', blockId: 'p1', row: 3 },
          { type: 'deleteTableColumn', blockId: 'p1', column: 2 },
          { type: 'convertTableToText', blockId: 'p1', separator: '\t' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of [
    'insertTableRow',
    'insertTableColumn',
    'deleteTableRow',
    'deleteTableColumn',
    'convertTableToText',
    'atColumn'
  ])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '插入表格行', 起始行: 2 },
      { 操作: '插入表格列', 起始列: 1 },
      { 操作: '删除表格行', 行: 3 },
      { 操作: '删除表格列', 列: 2 },
      { 操作: '表格转换为文本', 分隔符: '\t' }
    ]
  });
});

it('names Word note, page number and caption edits instead of leaking raw command and field names', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'internal-document',
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'insertFootnote', blockId: 'p1', at: 5, text: '脚注内容' },
          { type: 'insertPageNumber', target: 'footer' },
          { type: 'insertCaption', afterBlockId: 'p1', label: '图', text: '示例' },
          { type: 'setBookmark', blockId: 'p1', start: 0, count: 2, name: '锚点' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of [
    'insertFootnote',
    'insertPageNumber',
    'insertCaption',
    'setBookmark',
    'target'
  ])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '插入脚注', 位置: 5, 正文: '脚注内容' },
      { 操作: '插入页码', 目标: '页脚' },
      { 操作: '插入题注', 题注标签: '图', 正文: '示例' },
      { 操作: '设置书签', 起始位置: 0, 数量: 2, 名称: '锚点' }
    ]
  });
});

it('names Word todo, list and section break edits instead of leaking raw command and field names', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'internal-document',
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'setTodo', blockId: 'p1', present: true, checked: false },
          { type: 'setParagraphList', blockId: 'p1', level: 0, restart: true },
          { type: 'insertSectionBreak', blockId: 'p1', breakType: 'nextPage' }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of ['setTodo', 'setParagraphList', 'insertSectionBreak', 'breakType'])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '设置待办', 存在: true, 已完成: false },
      { 操作: '设置段落列表', 级别: 0, 重新编号: true },
      { 操作: '插入分节符', 分节类型: '下一页' }
    ]
  });
});

it('names Word table layout and split edits instead of leaking raw command and field names', () => {
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'internal-document',
        baseVersion: 1,
        commands: JSON.stringify([
          { type: 'setTableLayout', blockId: 'p1', align: 'center', indentPt: 6 },
          { type: 'setTableColumnWidth', blockId: 'p1', column: 0, widthPt: 120 },
          { type: 'setTableAutofit', blockId: 'p1', autofit: false },
          { type: 'setTableDefaultCellMargin', blockId: 'p1', topPt: 0, leftPt: 5 }
        ])
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  for (const raw of [
    'setTableLayout',
    'setTableColumnWidth',
    'setTableAutofit',
    'widthPt',
    'autofit'
  ])
    expect(JSON.stringify(view.input)).not.toContain(raw);
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '设置表格布局', 对齐: '居中', 缩进: 6 },
      { 操作: '设置表格列宽', 列: 0, 宽度: 120 },
      { 操作: '设置表格自适应', 自适应: false },
      { 操作: '设置表格单元格边距', 上边距: 0, 左边距: 5 }
    ]
  });
});

it('shows actual serialized Word edits without leaking paragraph addressing or rewriting prose', () => {
  const commands = JSON.stringify([
    {
      type: 'replaceAllText',
      blockIds: ['p1'],
      find: '标题',
      replacement: '材料核对',
      expectedMatches: 1
    },
    {
      type: 'insertParagraph',
      afterBlockId: 'p1',
      text: '正文里的 documentId 和 sha256 保持原文。'
    }
  ]);
  const receipt = {
    parameters: {
      operation: 'transact',
      arguments: {
        documentId: 'internal-document',
        baseDigest: 'internal-digest',
        baseVersion: 1,
        commands
      }
    }
  };
  const view = presentCall({ tool: 'office.use', receipt });
  expect(view.input).toEqual({
    基于版本: 1,
    修改内容: [
      { 操作: '替换文字', 查找文字: '标题', 替换为: '材料核对', 预期匹配数量: 1 },
      { 操作: '插入段落', 正文: '正文里的 documentId 和 sha256 保持原文。' }
    ]
  });
  expect(view.technical).toEqual(receipt);
});

it('keeps exact requested A2UI for a read-only preview without displaying dispatch or storage IDs', () => {
  const jsonl = '{"version":"v0.9","createSurface":{"surfaceId":"private-surface"}}';
  const receipt = {
    parameters: {
      name: 'session.surface.publish',
      round: 1,
      toolCallId: 'private-call',
      rawArguments: 'private-wire',
      components: [{ component: 'a2ui', jsonl }],
      actions: [{ actionKey: 'session.input', label: '发送', ttlMs: 900000 }]
    },
    output: { surfaceId: 'private-persisted-surface', dataRevision: 0 }
  };
  const view = presentCall({ tool: 'session.surface.publish', receipt });
  expect(view.surfaceStreams).toEqual([jsonl]);
  expect(view.input).toBeUndefined();
  expect(view.surfaceActions).toEqual([{ label: '发送', ttlMs: 900000 }]);
  expect(view.hasOutput).toBe(false);
  expect(view.technical).toBe(receipt);
});

it('keeps storage-only Office receipts in diagnostics without dropping real document text', () => {
  const identity = { documentId: 'office-internal-id', digest: 'sha256:internal-digest' };
  const receipt = { output: identity };
  expect(presentCall({ tool: 'plugin.keeco-office', receipt })).toMatchObject({
    hasOutput: false,
    technical: receipt
  });
  expect(
    presentCall({
      tool: 'plugin.keeco-office',
      receipt: { output: { ...identity, text: '实际文档正文', count: 0, changed: false } }
    }).output
  ).toEqual({ text: '实际文档正文', count: 0, changed: false });
});

it('presents known activities in human language while retaining their exact identity', () => {
  expect(presentCall({ tool: 'web.search' })).toMatchObject({
    label: '搜索网页',
    category: 'search',
    identity: 'web.search'
  });
  expect(presentCall({ title: '载入插件 text-tools' })).toMatchObject({
    label: '准备可用工具',
    category: 'plugin',
    identity: '载入插件 text-tools'
  });
  expect(
    presentCall({ tool: 'exec_command', receipt: { parameters: { command: 'npm test' } } })
  ).toMatchObject({ label: '运行命令', category: 'command', input: { command: 'npm test' } });
});
it('groups native file exploration and reports only the observed read window and match count', () => {
  const activity = { version: 1, action: 'tool', identity: 'workspace.files.read', source: 'call' };
  const read = {
    tool: 'workspace.files.read',
    activity,
    status: 'succeeded',
    toolDisplay: { provider: 'Files', operation: '读取项目文件' },
    receipt: {
      parameters: { path: 'routes/employees.js', lines: { start: 181, count: 200 } },
      output: { isError: false, value: { lineRange: { start: 181, end: 190 } } }
    }
  };
  expect(presentCall(read)).toMatchObject({
    category: 'read',
    showsCompletionStatus: false,
    subject: 'routes/employees.js:181–190'
  });
  expect(presentCall({ ...read, toolActivity: 'tool' })).toMatchObject({
    category: 'tool',
    showsCompletionStatus: true
  });
  expect(presentCall({ ...read, status: 'failed' }).subject).toBe('routes/employees.js');
  expect(
    presentCall({ ...read, receipt: { parameters: { path: 'routes/employees.js' } } }).subject
  ).toBe('routes/employees.js');
  expect(
    presentCall({
      tool: 'workspace.files.glob',
      status: 'succeeded',
      receipt: {
        parameters: { pattern: 'test/**/*.js' },
        output: { paths: ['test/acceptance.js'], truncated: true }
      }
    })
  ).toMatchObject({
    category: 'search',
    subject: '“test/**/*.js”',
    resultSummary: '1 个文件（已截断）'
  });
  expect(
    presentCall({
      tool: 'workspace.files.search',
      receipt: { parameters: { prefix: 'routes', query: 'employee' } }
    })
  ).toMatchObject({ category: 'search', subject: 'routes “employee”' });
  expect(presentCall({ tool: 'workspace.files.list' })).toMatchObject({
    category: 'search',
    subject: '.'
  });
});
it('does not invent the purpose of unknown functions or discard their original identifier', () => {
  expect(presentCall({ tool: 'plugin.private_function_v2' })).toMatchObject({
    label: '使用工具 plugin.private_function_v2',
    identity: 'plugin.private_function_v2'
  });
  expect(presentCall({ tool: 'custom', title: '核对库存' })).toMatchObject({
    label: '核对库存',
    identity: 'custom'
  });
});
it('uses the actual plugin operation and keeps false and zero result facts', () => {
  const view = presentCall({
    tool: 'plugin.native-private',
    status: 'succeeded',
    receipt: {
      parameters: { operation: 'text.normalize', arguments: { text: ' a ' } },
      output: { text: 'a', count: 0, changed: false }
    }
  });
  expect(view).toMatchObject({
    label: '规范化文本',
    identity: 'text.normalize',
    hasOutput: true,
    output: { text: 'a', count: 0, changed: false }
  });
});

it('renders server-provided actions independently of the original function name', () => {
  expect(
    presentCall({
      tool: 'plugin.opaque-v7',
      activity: {
        version: 1,
        action: 'fileRead',
        identity: 'plugin.opaque-v7',
        source: 'call',
        target: 'session.ts'
      }
    })
  ).toMatchObject({ label: '读取文件', category: 'read', subject: 'session.ts' });
  expect(
    presentCall({ tool: 'plugin.opaque-v7', activity: { version: 99, action: 'fileRead' } })
  ).toMatchObject({ label: '使用工具 plugin.opaque-v7' });
});

it('presents the real Office operation and filename without exposing internal identifiers', () => {
  const receipt = {
    parameters: { operation: 'create', arguments: { title: '报告' } },
    output: {
      sourceName: '报告.docx',
      format: 'docx',
      version: 1,
      documentId: 'office-internal-id',
      digest: 'sha256:internal-digest'
    }
  };
  const view = presentCall({ tool: 'plugin.keeco-office', receipt });
  expect(view.label).toBe('创建文档');
  expect(view.documentFacts).toEqual({ 文件名: '报告.docx', 格式: 'DOCX', 版本: 1 });
  expect(view.hasOutput).toBe(false);
  expect(view.technical).toEqual(receipt);
  expect(presentCall({ title: '执行图已封存' }).label).toBe('准备工作流');
  expect(
    presentCall({
      activity: {
        version: 1,
        action: 'pluginLoad',
        identity: 'keeco-office',
        source: 'call',
        name: 'keeco-office'
      }
    }).subject
  ).toBe('KeeCo-Office');
});

it('keeps inspected body alongside file facts and removes nested Office addressing fields', () => {
  const view = presentCall({
    tool: 'plugin.keeco-office',
    receipt: {
      parameters: {
        operation: 'inspect',
        arguments: {
          documentId: 'internal-document',
          baseDigest: 'internal-checksum',
          textSearch: '正文'
        }
      },
      output: {
        sourceName: '报告.docx',
        format: 'docx',
        version: 2,
        metadata: {
          blocks: [{ blockId: 'internal-block', text: '正文提到 sha256:abc，必须原样保留。' }]
        },
        changed: false,
        count: 0
      }
    }
  });
  expect(view.documentFacts).toMatchObject({ 文件名: '报告.docx', 版本: 2 });
  expect(view.input).toEqual({ 查找文字: '正文' });
  expect(view.documentText).toBe('正文提到 sha256:abc，必须原样保留。');
  expect(view.output).toEqual({ changed: false, count: 0 });
});

it('keeps resource text and pagination without displaying ledger identities in details or summaries', () => {
  const receipt = {
    parameters: { resourceId: 'document:private-id', versionRef: 'v2', offset: 0 },
    output: {
      resourceId: 'document:private-id',
      versionRef: 'v2',
      digest: 'sha256:private-hash',
      text: '正文里的 sha256:example 和 documentId 是用户内容。',
      offset: 0,
      totalCharacters: 45,
      nextOffset: 20
    }
  };
  const view = presentCall({
    tool: 'session.resource.read',
    activity: {
      version: 1,
      action: 'resourceRead',
      identity: 'session.resource.read',
      source: 'call',
      target: 'document:private-id'
    },
    receipt
  });
  expect(view.subject).toBe('');
  expect(view.input).toEqual({ 版本: '版本 2', 读取起点: 0 });
  expect(view.output).toEqual({
    内容: receipt.output.text,
    读取起点: 0,
    总字符数: 45,
    后续读取起点: 20
  });
  expect(view.technical).toEqual(receipt);
  expect(
    presentCall({
      tool: 'session.resource.link',
      receipt: { output: { link: { linkId: 'private-link', resourceId: 'private-id' } } }
    }).hasOutput
  ).toBe(false);
});

it('presents actual skill text or list count without revision identifiers', () => {
  expect(
    presentCall({
      tool: 'skill.read',
      receipt: {
        parameters: { revisionId: 'private-revision' },
        output: { revisionId: 'private-revision', text: '实际技能正文' }
      }
    })
  ).toMatchObject({ input: undefined, output: '实际技能正文' });
  expect(presentCall({ tool: 'skill.read', receipt: { output: { skills: [] } } }).output).toEqual({
    可用技能数量: 0
  });
});

it('shows returned skill revision instructions while retaining identifiers only in the receipt', () => {
  const receipt = {
    parameters: { revisionId: 'private-revision' },
    output: {
      revision: {
        id: 'private-revision',
        skillId: 'private-skill',
        manifestDigest: 'sha256:private-digest',
        revisionNumber: 1,
        revoked: false,
        manifest: { instructionTemplate: '# 实际技能\n\n正文讨论 id 和 sha256 时也要完整保留。' }
      }
    }
  };
  const view = presentCall({ tool: 'skills-admin.get_skill_revision', receipt });
  expect(view).toMatchObject({
    label: '读取技能版本',
    category: 'read',
    input: undefined,
    output: receipt.output.revision.manifest.instructionTemplate,
    technical: receipt
  });
  expect(
    presentCall({
      tool: 'skills-admin.get_skill_revision',
      receipt: {
        output: { revision: { id: 'private-revision', revisionNumber: 2, revoked: true } }
      }
    }).output
  ).toEqual({ 平台版本: 2, 已撤销: true });
  expect(
    presentCall({
      tool: 'skills-admin.get_skill_revision',
      receipt: { output: { revision: { manifest: { instructionTemplate: '' } } } }
    }).output
  ).toBe('');
});

it('uses the returned filename for Office activity subjects and retains sibling document content', () => {
  const receipt = {
    parameters: { operation: 'transact', arguments: { documentId: 'private-document' } },
    output: {
      sourceName: '报告.docx',
      attachmentId: 'private-attachment',
      metadata: {
        text: '正文',
        styles: [{ id: 'private-style', name: 'Normal' }],
        pageLayout: { sectionId: 'private-section' },
        tables: [
          {
            blockId: 'private-block',
            rows: [
              ['项目', '数量'],
              ['计划', 0]
            ]
          }
        ]
      }
    }
  };
  const view = presentCall({
    tool: 'plugin.keeco-office',
    receipt,
    activity: {
      version: 1,
      action: 'tool',
      source: 'call',
      identity: 'transact',
      target: 'private-document'
    }
  });
  expect(view.label).toBe('编辑文档');
  expect(view.subject).toBe('报告.docx');
  expect(view.documentText).toBe('正文');
  expect(view.output).toEqual({
    metadata: {
      tables: [
        {
          rows: [
            ['项目', '数量'],
            ['计划', 0]
          ]
        }
      ]
    }
  });
  expect(view.technical).toBe(receipt);
});

it('shows declared plugin and operation while retaining the protocol identity', () => {
  for (const [provider, label] of [
    ['Agent Creator', '创建智能体'],
    ['Skill Creator', '创建技能'],
    ['Agent Optimizer', '优化智能体'],
    ['Skill Optimizer', '优化技能']
  ]) {
    const view = presentCall({
      tool: 'opaque_internal_identifier',
      activity: {
        version: 1,
        action: 'tool',
        source: 'call',
        identity: 'opaque_internal_identifier',
        toolDisplay: { provider, operation: 'create' }
      }
    });
    expect(view.label).toBe(`${label} · 保存草稿`);
  }
  expect(presentCall({ tool: 'skill_creator_create' }).label).toBe('使用工具 skill_creator_create');
});

it('uses the same declared display for live events before history hydration', () => {
  expect(
    presentCall({
      tool: 'opaque_tool',
      toolDisplay: { provider: 'Skill Creator', operation: 'test' }
    }).label
  ).toBe('创建技能 · 测试草稿');
});

it('keeps the saved provider beside a localized operation without repeating its activity name', () => {
  const toolDisplay = { provider: 'DataMind', operation: 'ingest', name: '接入指定资料' };
  const view = presentCall(
    {
      tool: 'data.ingest',
      toolDisplay,
      activity: {
        version: 1,
        action: 'tool',
        source: 'call',
        identity: 'data.ingest',
        name: '接入指定资料',
        toolDisplay
      }
    },
    'zh-CN'
  );
  expect(view.label).toBe('DataMind · 接入指定资料');
  expect(view.provider).toBe('DataMind');
  expect(view.subject).toBe('');
  expect(
    presentCall(
      { tool: 'data.ingest', toolDisplay: { ...toolDisplay, name: 'DataMind · 接入指定资料' } },
      'zh-CN'
    ).label
  ).toBe(view.label);
});

it('presents a federated model call as generation even with a generic tool activity', () => {
  const view = presentCall({
    kind: 'model',
    tool: 'catalog:connection',
    activity: { version: 1, action: 'tool', source: 'call', identity: 'catalog:connection' },
    detail: JSON.stringify({ kind: 'model', parameters: null })
  });
  expect(view.label).toBe('生成回复');
  expect(view.category).toBe('model');
});

it('shows capability search text as a quoted query and retains the exact arguments', () => {
  const view = presentCall({
    tool: 'capabilities.search',
    status: 'failed',
    toolDisplay: { provider: 'KeeCo', operation: '发现可用工具' },
    activity: {
      version: 1,
      action: 'tool',
      source: 'call',
      identity: 'capabilities.search',
      query: 'PowerPoint PPT presentation create'
    },
    detail: JSON.stringify({
      parameters: JSON.stringify({ query: 'PowerPoint PPT presentation create' })
    })
  });
  expect(view.subject).toContain('“PowerPoint PPT presentation create”');
  expect(view.category).toBe('discovery');
  expect(view.input).toMatchObject({ query: 'PowerPoint PPT presentation create' });
});

it.each([
  ['tools.load', { loadedTools: [], nextAction: 'internal guidance' }, '0 个匹配'],
  ['tools.load', { module: 'documents', operations: ['internal.read'] }, '1 个匹配'],
  [
    'tools.load',
    {
      modules: [
        { module: 'documents', operations: 3 },
        { module: 'files', operations: 2 }
      ]
    },
    '5 个工具'
  ],
  ['plugins.search', { items: [{ id: 'internal.id' }], hasMore: true }, '1+ 个匹配'],
  ['workflow.search', { items: [{ id: 'internal.id' }] }, '1 个匹配'],
  ['model.read', { items: [{ name: 'Atlas', detail: { pricing: { currency: 'USD' } } }] }, 'Atlas'],
  ['workflow.read', { items: [], revisionChanged: true }, '资源版本已变更'],
  ['plugins.search', { items: [{ admissionReason: 'enterprise_grant_required' }] }, '企业未授权'],
  [
    'plugins.search',
    { items: [{ admissionReason: 'enterprise_grant_required' }, { status: 'ready' }] },
    '2 个匹配'
  ],
  ['plugins.search', { items: [], unavailableSources: ['catalog'] }, '能力目录暂不可用']
] as const)('summarizes %s results from structured receipts', (tool, result, expected) => {
  const view = presentCall({
    tool,
    status: 'succeeded',
    receipt: {
      parameters: { names: ['internal.read'], rawArguments: '{"query":"internal.details"}' },
      output: { isError: false, value: result }
    }
  });
  expect(view.category).toBe('discovery');
  expect(view.resultSummary).toBe(expected);
  expect(view.output).toBe(expected);
  expect(view.input).toBeUndefined();
  expect(view.subject).toBeUndefined();
});

it('names external memory operations without exposing protocol identifiers as actions', () => {
  expect(presentCall({ tool: 'external.codex.memory.read', status: 'intended' }).label).toBe(
    'Codex 读取记忆'
  );
  expect(presentCall({ tool: 'external.claude-code.memory.write', status: 'intended' }).label).toBe(
    'Claude Code 更新记忆'
  );
});

it('uses the declared operation instead of a callable identifier as the user-facing label', () => {
  const view = presentCall({
    tool: 'knowledge.brief',
    status: 'failed',
    toolDisplay: { provider: '知识订阅', operation: '生成新闻简报', name: 'knowledge.brief' }
  });
  expect(view.label).toContain('生成新闻简报');
  expect(view.label).not.toContain('knowledge.brief');
  expect(view.identity).toBe('knowledge.brief');
});

it('shows a historical incomplete knowledge delivery as failed while retaining its partial files', () => {
  const value = {
    status: 'incomplete',
    code: 'knowledge_incomplete',
    partialArtifacts: [{ id: '01900000-0000-7000-8000-000000000012', name: 'brief.partial.md' }]
  };
  const payload = {
    tool: 'knowledge.brief',
    status: 'succeeded',
    detail: JSON.stringify({ output: JSON.stringify({ isError: false, value, content: [] }) })
  };
  expect(presentCall(payload)).toMatchObject({
    status: 'failed',
    statusLabel: '执行失败',
    output: value
  });
  expect(presentCall({ ...payload, tool: 'workspace.files.read' }).status).toBe('succeeded');
  expect(presentCall({ ...payload, receipt: { output: { status: 'delivered' } } }).status).toBe(
    'succeeded'
  );
});

it('projects only a successful Office render receipt as a preview attachment', () => {
  const preview = {
    attachmentId: '01900000-0000-7000-8000-000000000012',
    mediaType: 'image/png',
    digest: 'a'.repeat(64),
    sizeBytes: 48
  };
  const receipt = { output: { isError: false, value: { preview } } };
  const editorView = presentCall({
    tool: 'office.use',
    status: 'succeeded',
    receipt: {
      parameters: { operation: 'render' },
      output: { result: { preview, svg: '<svg />' } }
    }
  });
  expect(editorView.renderPreview).toEqual(preview);
  expect(editorView.output).toBeUndefined();
  expect(
    presentCall({ tool: 'office.render', status: 'succeeded', receipt }).renderPreview
  ).toEqual(preview);
  expect(
    presentCall({ tool: 'office.render', status: 'failed', receipt }).renderPreview
  ).toBeUndefined();
  expect(
    presentCall({ tool: 'other.render', status: 'succeeded', receipt }).renderPreview
  ).toBeUndefined();
  expect(
    presentCall({
      tool: 'office.render',
      status: 'succeeded',
      receipt: { output: { preview: { ...preview, attachmentId: 'invalid' } } }
    }).renderPreview
  ).toBeUndefined();
});

it('renders arbitrary task graph nodes from an installed workflow in the Session timeline', () => {
  const view = presentRecordedKleinCall(
    {
      tool: 'plugin.native-installed',
      status: 'succeeded',
      detail: JSON.stringify({
        parameters: JSON.stringify({ operation: 'run_workflow', arguments: { action: 'start' } }),
        output: JSON.stringify({
          isError: false,
          value: {
            status: 'running',
            steps: [
              { id: 'lookup', status: 'completed' },
              { id: 'optional', status: 'skipped' },
              { id: 'create', status: 'waiting_user' },
              { id: 'cycle', status: 'pending' }
            ]
          }
        })
      })
    },
    'zh-CN'
  );
  expect(view.showsCompletionStatus).toBe(true);
  expect(view.label).toBe('Klein · 工作流');
  expect(view.resultSummary).toBe('lookup · 已完成 → optional · 已跳过 → create · 等待原网页接管');
});

it('leaves live handback progress to the task graph instead of repeating a stale receipt', () => {
  const view = presentRecordedKleinCall(
    {
      tool: 'plugin.native-installed',
      status: 'succeeded',
      receipt: {
        parameters: { operation: 'run_workflow', arguments: { action: 'start' } },
        output: {
          isError: false,
          value: {
            status: 'waiting_user',
            steps: [{ id: 'create', status: 'waiting_user' }]
          }
        }
      }
    },
    'zh-CN'
  );
  expect(view.statusLabel).toBe('进度见执行步骤');
  expect(view.resultSummary).toBeUndefined();
});

it('shows an interrupted graph as requiring verification', () => {
  expect(
    presentRecordedKleinCall(
      {
        tool: 'plugin.native-installed',
        status: 'succeeded',
        receipt: {
          parameters: { operation: 'run_workflow', arguments: { action: 'resume' } },
          output: { isError: false, value: { status: 'needs_review' } }
        }
      },
      'zh-CN'
    )
  ).toMatchObject({
    statusLabel: '结果待核对',
    resultTone: 'warning',
    resultSummary: '步骤已中断，请先核对页面结果。'
  });
});

it('names theme, variant and generation controls instead of leaking raw operation field names', () => {
  const create = presentCall({
    tool: 'office.use',
    receipt: {
      parameters: {
        operation: 'create',
        arguments: { title: '报告', format: 'docx', theme: 'civic', variant: 'government' }
      }
    }
  });
  expect(JSON.stringify(create.input)).not.toContain('"theme"');
  expect(JSON.stringify(create.input)).not.toContain('civic');
  expect(create.input).toEqual({ 文档名称: '报告', 格式: 'docx', 主题: '政务', 配色: '政务庄重' });

  const render = presentCall({
    tool: 'office.use',
    receipt: {
      parameters: {
        operation: 'render',
        arguments: { documentId: 'd', theme: 'briefing', variant: 'default', preflight: true }
      }
    }
  });
  expect(render.input).toEqual({ 主题: '商务汇报', 配色: '默认', 预览: true });

  const page = presentCall({
    tool: 'office.use',
    receipt: {
      parameters: {
        operation: 'generatepage',
        arguments: {
          documentId: 'd',
          generationId: 'internal-generation',
          pageIndex: 2,
          overwrite: true
        }
      }
    }
  });
  expect(JSON.stringify(page.input)).not.toContain('pageIndex');
  expect(JSON.stringify(page.input)).not.toContain('internal-generation');
  expect(page.input).toEqual({ 页码: 2, 覆盖: true });

  const outline = presentCall({
    tool: 'office.use',
    receipt: {
      parameters: {
        operation: 'startgeneration',
        arguments: { documentId: 'd', outline: { title: '报告' } }
      }
    }
  });
  expect(JSON.stringify(outline.input)).not.toContain('"outline"');
  expect(outline.input).toHaveProperty('大纲');

  const compose = presentCall({
    tool: 'office.use',
    receipt: {
      parameters: {
        operation: 'compose',
        arguments: {
          documentId: 'd',
          baseVersion: 1,
          baseDigest: 'a'.repeat(64),
          plan: { title: '报告' }
        }
      }
    }
  });
  expect(JSON.stringify(compose.input)).not.toContain('"plan"');
  expect(compose.input).toHaveProperty('计划');
});

it('names template and brand catalog controls instead of leaking raw field names and enum codes', () => {
  const list = presentCall({
    tool: 'office.use',
    receipt: {
      parameters: {
        operation: 'listtemplates',
        arguments: { kind: 'theme', source: 'builtin', tag: '商务', format: 'pptx' }
      }
    }
  });
  expect(JSON.stringify(list.input)).not.toContain('"kind"');
  expect(JSON.stringify(list.input)).not.toContain('"source"');
  expect(JSON.stringify(list.input)).not.toContain('builtin');
  expect(list.input).toEqual({ 类型: '主题', 来源: '内置', 标签: '商务', 格式: 'pptx' });

  const save = presentCall({
    tool: 'office.use',
    receipt: {
      parameters: {
        operation: 'savetemplate',
        arguments: { key: 'my-template', name: '我的模板', format: 'docx', kind: 'template' }
      }
    }
  });
  expect(save.input).toEqual({
    标识: 'my-template',
    名称: '我的模板',
    格式: 'docx',
    类型: '内容模板'
  });

  const defaults = presentCall({
    tool: 'office.use',
    receipt: {
      parameters: {
        operation: 'setdefaults',
        arguments: { themeId: 'civic', brandId: 'b', format: 'pptx' }
      }
    }
  });
  expect(JSON.stringify(defaults.input)).not.toContain('civic');
  expect(defaults.input).toEqual({ 主题: '政务', 品牌: 'b', 格式: 'pptx' });
});

it('names the template selection controls while keeping template locators out of the input', () => {
  const view = presentCall({
    tool: 'office.use',
    receipt: {
      parameters: {
        operation: 'create',
        arguments: {
          title: '报告',
          format: 'docx',
          template: {
            templateId: 'internal-template',
            revisionId: 'internal-revision',
            preserveStructure: false
          }
        }
      }
    }
  });
  expect(JSON.stringify(view.input)).not.toContain('templateId');
  expect(JSON.stringify(view.input)).not.toContain('internal-template');
  expect(JSON.stringify(view.input)).not.toContain('revisionId');
  expect(view.input).toEqual({ 文档名称: '报告', 格式: 'docx', 模板: { 保留结构: false } });
});

it('names the inspect window, template purposes and brand swatches instead of leaking raw field names', () => {
  const inspect = presentCall({
    tool: 'office.use',
    receipt: {
      parameters: {
        operation: 'inspect',
        arguments: { documentId: 'd', offset: 2, contentOffset: 100, sourceOffset: 5 }
      }
    }
  });
  expect(JSON.stringify(inspect.input)).not.toContain('Offset');
  expect(inspect.input).toEqual({ 偏移: 2, 内容偏移: 100, 原文偏移: 5 });

  const purposes = presentCall({
    tool: 'office.use',
    receipt: {
      parameters: {
        operation: 'confirmtemplate',
        arguments: { revisionId: 'r', purposes: [{ order: 1, purpose: '汇报' }] }
      }
    }
  });
  expect(JSON.stringify(purposes.input)).not.toContain('"order"');
  expect(purposes.input).toEqual({ 用途: [{ 顺序: 1, 用途说明: '汇报' }] });

  const brand = presentCall({
    tool: 'office.use',
    receipt: {
      parameters: {
        operation: 'savebrand',
        arguments: {
          key: 'b',
          name: '品牌',
          colors: { accent: '#f00' },
          fonts: { majorLatin: 'Arial' }
        }
      }
    }
  });
  expect(brand.input).toEqual({
    标识: 'b',
    名称: '品牌',
    颜色: { accent: '#f00' },
    字体: { majorLatin: 'Arial' }
  });
});

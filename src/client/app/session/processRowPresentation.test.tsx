import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatProcessGroup } from '@keeco/components/advanced/conversation/dsh/ChatProcessGroup';
import { ProcessGroupContext } from '@keeco/components/advanced/conversation/dsh/groupContext';
import { ReasoningRow } from '@keeco/components/advanced/conversation/dsh/ReasoningRow';
import disclosureCss from '@keeco/components/advanced/conversation/dsh/DisclosureRow.module.css';
import { FileOpenProvider } from '@keeco/shared/pluginUI/fileNavigation';
import RunTree from './RunTree';
import { callClause, callVerb, presentCall } from './callPresentation';
import type { SessionItemView } from './types';

afterEach(() => {
  cleanup();
});

const item = (payload: unknown): SessionItemView => ({
  itemId: 'call:c1',
  sessionId: 's1',
  kind: 'call',
  parentItemId: null,
  revision: 1,
  throughCursor: 'cur-1',
  audience: 'members',
  payload
});
const verb = (payload: unknown) => callVerb(presentCall(payload));
// The timeline mounts every call with `executionRelation`; the rows are checked the same way.
const conversation = (payload: unknown, descendants: readonly SessionItemView[] = []) => (
  <RunTree executionRelation item={item(payload)} descendants={descendants} />
);
const edit = {
  tool: 'workspace.files.edit',
  status: 'succeeded',
  receipt: {
    parameters: { path: 'src/app/a.tsx', oldString: 'a', newString: 'b', expectedVersion: 3 },
    output: {
      isError: false,
      value: { replacements: 1, changes: { added: 8, removed: 5 } }
    }
  }
};

describe('row verbs', () => {
  it('reads a call in progress while running and in the past once done', () => {
    expect(verb({ tool: 'files.read', status: 'running' })).toBe('正在读取');
    expect(verb({ tool: 'files.read', status: 'succeeded' })).toBe('已读取');
    expect(verb({ tool: 'workspace.files.read', status: 'succeeded' })).toBe('已读取');
    expect(verb({ tool: 'workspace.files.edit', status: 'running' })).toBe('正在编辑');
    expect(verb({ tool: 'apply_patch', status: 'succeeded' })).toBe('已编辑');
    expect(verb({ tool: 'workspace.files.write', status: 'succeeded' })).toBe('已写入');
    expect(verb({ tool: 'workspace.files.remove', status: 'succeeded' })).toBe('已删除');
    expect(verb({ tool: 'exec_command', status: 'succeeded' })).toBe('已执行');
    expect(verb({ tool: 'project.process.run', status: 'running' })).toBe('正在执行');
    expect(verb({ tool: 'workspace.files.search', status: 'succeeded' })).toBe('已搜索');
    expect(verb({ tool: 'web.fetch', status: 'succeeded' })).toBe('网页抓取');
  });

  it('keeps the conversation label for other tools, for browsing a folder, and for calls that did not finish', () => {
    expect(verb({ tool: 'workspace.files.list', status: 'succeeded' })).toBe('浏览工作区文件');
    expect(verb({ tool: 'memory.read', status: 'succeeded' })).toBe('读取记忆');
    expect(verb({ tool: 'files.read', status: 'failed' })).toBe('读取文件');
    expect(verb({ tool: 'workspace.files.edit', status: 'failed' })).toBe('修改工作区文件');
  });

  it('distinguishes a temporary browser read from opening a retained page', () => {
    const url = 'https://example.test/';
    const call = {
      tool: 'browser.open',
      toolDisplay: { provider: '浏览器', operation: '打开网页' },
      activity: {
        version: 1,
        source: 'call',
        identity: 'browser.open',
        action: 'webOpen',
        target: url
      }
    };
    const parameters = JSON.stringify({ temporary: true, url });
    expect(verb({ ...call, status: 'running', receipt: { parameters } })).toBe('临时读取网页');
    const page = {
      opened: true,
      navigation: { url },
      observation: { parts: [{ mode: 'dom', nodes: [{ role: 'heading' }] }] }
    };
    const completed = (value: unknown) => ({
      ...call,
      status: 'succeeded',
      receipt: { output: { isError: false, value } }
    });
    const temporary = completed({ ...page, temporary: true, closed: true });
    const retained = completed({ ...page, resourceId: 'page' });
    render(
      <ProcessGroupContext.Provider value={true}>
        {conversation(temporary)}
        {conversation(retained)}
      </ProcessGroupContext.Provider>
    );
    expect(screen.getByRole('button', { name: `临时读取网页 ${url}，已完成` })).toBeTruthy();
    expect(screen.getByRole('button', { name: `打开网页 ${url}，已完成` })).toBeTruthy();
    expect(callVerb(presentCall(temporary, 'en-US'), 'en-US')).toBe('Read page in the background');
  });

  it('agrees with the counted clause of a call before and after its session activity arrives', () => {
    const live = presentCall(edit);
    const reread = presentCall({
      ...edit,
      activity: {
        version: 1,
        action: 'fileWrite',
        identity: 'workspace.files.edit',
        source: 'call'
      }
    });
    expect(callClause(live)).toEqual({ clause: 'change', generic: true });
    expect(callClause(reread)).toEqual({ clause: 'change', generic: false });
    expect(callVerb(live)).toBe(callVerb(reread));
  });
});

describe('row anatomy', () => {
  it('reads a change as its action, its file and the lines it added and removed', () => {
    render(conversation(edit));
    const row = screen.getByRole('button', { name: '已编辑 a.tsx，已完成' });
    expect(row.textContent).toContain('已编辑');
    expect(screen.getByRole('button', { name: 'a.tsx' }).getAttribute('title')).toBe(
      'src/app/a.tsx'
    );
    const diff = screen.getByLabelText('新增 8 行，删除 5 行');
    expect(diff.textContent).toBe('+8−5');
    expect(screen.getByText('+8').className).toContain('sess-tool-diff-added');
    expect(screen.getByText('−5').className).toContain('sess-tool-diff-removed');
    // A finished change adds no status word to what is read.
    expect(row.textContent).not.toContain('已完成');
  });

  it('shows only the lines a change actually added or removed', () => {
    render(
      conversation({
        ...edit,
        receipt: {
          ...edit.receipt,
          output: { isError: false, value: { changes: { added: 3, removed: 0 } } }
        }
      })
    );
    expect(screen.getByLabelText('新增 3 行').textContent).toBe('+3');
    expect(screen.queryByText('−0')).toBeNull();
  });

  it('keeps the path and the lines a read returned on the row, and in the hover title', () => {
    render(
      conversation({
        tool: 'workspace.files.read',
        status: 'succeeded',
        activity: {
          version: 1,
          action: 'fileRead',
          identity: 'workspace.files.read',
          source: 'call',
          target: 'src/app/a.tsx'
        },
        receipt: {
          parameters: { path: 'src/app/a.tsx', lines: { start: 188, count: 50 } },
          output: { isError: false, value: { lineRange: { start: 188, end: 190 } } }
        }
      })
    );
    const link = screen.getByRole('button', { name: 'src/app/a.tsx:188–190' });
    expect(link.getAttribute('title')).toBe('src/app/a.tsx:188–190');
    // The file is the row's subject: it is not repeated after a separator.
    expect(screen.getByRole('button', { name: /已读取/ }).textContent).toBe(
      '已读取src/app/a.tsx:188–190'
    );
  });

  it('names a command on its row', () => {
    render(
      conversation({
        tool: 'exec_command',
        status: 'succeeded',
        receipt: { parameters: { command: 'npm run typecheck' }, output: { stdout: 'ok' } }
      })
    );
    expect(
      screen.getByRole('button', { name: '已执行 npm run typecheck，已完成' }).textContent
    ).toBe('已执行npm run typecheck');
  });

  it('carries its category glyph and no disclosure chevron outside a group', () => {
    render(conversation(edit));
    const row = screen.getByRole('button', { name: /已编辑/ });
    expect(row.querySelector('.' + disclosureCss.leading + ' svg')).toBeTruthy();
    expect(row.querySelector('[data-summary-chevron]')).toBeNull();
    expect(screen.getByRole('button', { name: 'a.tsx' }).querySelector('svg')).toBeNull();
  });

  it('drops the leading glyph inside a group, moves it onto the file and adds a trailing chevron', () => {
    render(
      <ProcessGroupContext.Provider value={true}>{conversation(edit)}</ProcessGroupContext.Provider>
    );
    const row = screen.getByRole('button', { name: /已编辑/ });
    // Without a leading glyph the text comes first; the chevron follows it.
    expect(row.querySelector('.' + disclosureCss.leading)).toBeNull();
    expect(row.querySelector('[data-summary-chevron]')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'a.tsx' }).querySelector('svg')?.getAttribute('width')
    ).toBe('14');
  });

  it('opens the details in place from a group row', () => {
    render(
      <ProcessGroupContext.Provider value={true}>{conversation(edit)}</ProcessGroupContext.Provider>
    );
    const row = screen.getByRole('button', { name: /已编辑/ });
    expect(row.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(row);
    expect(row.getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps the same single title when disclosing a file group', () => {
    render(
      <ChatProcessGroup
        groupKey="writes"
        disclosureKey="writes"
        grouped
        closed
        title="已修改 2 文件"
        label="操作组：已修改 2 文件"
        activity="edit"
        visible
        collapsedDetail={<span>a.tsx b.tsx</span>}
      >
        {conversation(edit)}
      </ChatProcessGroup>
    );
    const group = screen.getByRole('button', { name: '操作组：已修改 2 文件' });
    expect(group.textContent).toBe('已修改 2 文件a.tsx b.tsx');
    expect(screen.queryByRole('button', { name: 'a.tsx' })).toBeNull();
    fireEvent.click(group);
    expect(group.textContent).toBe('已修改 2 文件');
    expect(screen.getByRole('button', { name: 'a.tsx' })).toBeTruthy();
    fireEvent.click(group);
    expect(group.textContent).toBe('已修改 2 文件a.tsx b.tsx');
  });

  it('opens project changes and reads in the workspace without disclosing the tool row', () => {
    const openProjectFile = vi.fn();
    const openProjectChange = vi.fn();
    render(
      <FileOpenProvider
        openFile={() => false}
        project={{ openProjectFile, openProjectChange, openGit: vi.fn() }}
      >
        <RunTree executionRelation projectId="project" item={item(edit)} />
        <RunTree
          executionRelation
          projectId="project"
          item={item({
            tool: 'workspace.files.read',
            status: 'succeeded',
            receipt: { parameters: { path: 'notes.md' } }
          })}
        />
      </FileOpenProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'a.tsx' }));
    expect(openProjectChange).toHaveBeenCalledExactlyOnceWith('project', 'src/app/a.tsx');
    fireEvent.click(screen.getByRole('button', { name: 'notes.md' }));
    expect(openProjectFile).toHaveBeenCalledExactlyOnceWith('project', 'notes.md', {
      preview: true
    });
    expect(screen.getByRole('button', { name: /已编辑/ }).getAttribute('aria-expanded')).toBe(
      'false'
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('reveals the recorded content inline for a file without a project destination', () => {
    render(
      conversation({
        tool: 'workspace.files.write',
        status: 'succeeded',
        receipt: { parameters: { path: 'notes.md', content: 'Saved text' } }
      })
    );
    fireEvent.click(screen.getByRole('button', { name: 'notes.md' }));
    expect(screen.getByRole('region', { name: 'notes.md' }).textContent).toBe('Saved text');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('the plugin that ran a call', () => {
  const query = {
    tool: 'knowledge.query',
    status: 'succeeded',
    receipt: { parameters: { query: '创作者中心' } },
    activity: {
      version: 1,
      action: 'tool',
      identity: 'knowledge.query',
      source: 'call',
      toolDisplay: { provider: '知识订阅', operation: '检索资料' }
    }
  };
  const installationId = '01a21689-89d7-779c-8f35-1a6415f6a001';
  const product = {
    sourceNamespace: 'keeco',
    packageKey: 'knowledge',
    name: '知识订阅',
    publisher: 'KeeCo'
  };
  const loaded: SessionItemView = {
    ...item({
      runId: 'r1',
      title: '载入插件 知识订阅',
      status: 'succeeded',
      lastEventType: 'plugin.lifecycle',
      pluginLifecycle: {
        revision: 2,
        state: 'mounted',
        at: '2026-11-26T00:00:00.000Z',
        pluginId: 'knowledge',
        installationId,
        controlVersion: 2,
        product,
        dependencies: [],
        effects: { provided: ['knowledge'], capabilities: 3 }
      }
    }),
    itemId: 'plugin:1'
  };

  it('is named on the row as a tag with the mark the session recorded', () => {
    render(conversation(query, [loaded]));
    const tag = document.querySelector('.sess-tool-provider .sess-plugin-source')!;
    expect(tag.textContent).toBe('知识订阅');
    expect(tag.querySelector('.plugin-identity-icon')).toBeTruthy();
    // The row already names it: the details do not repeat it.
    fireEvent.click(screen.getByRole('button', { name: /检索资料/ }));
    expect(screen.queryByLabelText('工具来源')).toBeNull();
    expect(screen.queryByText('knowledge.query')).toBeNull();
  });

  it('stays in the details when the session recorded no plugin for the provider', () => {
    render(conversation(query, []));
    expect(document.querySelector('.sess-plugin-source')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /检索资料/ }));
    expect(screen.getByLabelText('工具来源').textContent).toContain('知识订阅');
    expect(document.querySelector('.sess-plugin-source')).toBeNull();
  });

  it('is still recognized from an older adoption fact that carries no lifecycle', () => {
    render(
      conversation(query, [
        item({
          runId: 'r1',
          title: '载入插件 知识订阅',
          status: 'succeeded',
          lastEventType: 'plugin.applied'
        })
      ])
    );
    const tag = document.querySelector('.sess-tool-provider .sess-plugin-source')!;
    // Without a recorded product the tag falls back to the shared plugin mark.
    expect(tag.querySelector('.plugin-identity-icon')).toBeNull();
    expect(tag.querySelector('img')).toBeTruthy();
  });

  it('is not named on the row for a built-in capability group that is no plugin', () => {
    render(
      conversation(
        {
          tool: 'workspace.files.list',
          status: 'succeeded',
          toolDisplay: { provider: '项目文件与执行环境', operation: '浏览项目文件' }
        },
        [loaded]
      )
    );
    expect(document.querySelector('.sess-plugin-source')).toBeNull();
  });

  it('keeps the source of an automation lookup inside its expanded result card', () => {
    const { container } = render(
      conversation({
        tool: 'automation.catalog',
        status: 'succeeded',
        toolDisplay: { provider: '自动化任务', operation: '查找自动化执行对象' },
        receipt: { output: { agents: [{ name: '示例智能体' }], plans: [] } }
      })
    );
    const row = screen.getByRole('button', { name: '查找自动化执行对象，已完成' });
    expect(screen.queryByText('自动化任务')).toBeNull();
    fireEvent.click(row);

    const output = screen.getByRole('region', { name: '执行输出' });
    const source = screen.getByLabelText('工具来源');
    expect(output.textContent).toContain('示例智能体');
    expect(output.parentElement?.contains(source)).toBe(true);
    expect(source.textContent).toContain('自动化任务');
    expect(container.querySelector('.sess-plugin-source')).toBeNull();
    expect(screen.queryByText('automation.catalog')).toBeNull();
  });

  it('shows the memory operation, decision time and result from a saved MCP call', () => {
    const tool = `linkeemem_memory_save_${'a'.repeat(20)}`;
    const decidedBy = '01900000-0000-7000-8000-000000000007';
    const intentId = '01900000-0000-7000-8000-000000000008';
    const decidedAt = '2026-12-02T06:00:00.000Z';
    const { container } = render(
      conversation({
        runId: 'fixture-run',
        callId: 'fixture-call',
        tool,
        title: `使用工具 ${tool}`,
        activity: {
          version: 1,
          action: 'tool',
          identity: tool,
          name: `使用工具 ${tool}`,
          source: 'call'
        },
        status: 'succeeded',
        approval: { status: 'approved', requestDigest: 'digest', decidedBy, decidedAt },
        detail: JSON.stringify({
          parameters: JSON.stringify({ content: '示例记录' }),
          output: JSON.stringify({
            isError: false,
            content: [],
            value: {
              intentId,
              state: 'succeeded',
              sendAttempts: 1,
              wireRequestIds: ['fixture-wire-request'],
              result: { content: [{ type: 'text', text: '已保存示例记录' }] }
            }
          })
        })
      })
    );
    fireEvent.click(screen.getByRole('button', { name: '保存记忆，已完成' }));

    const approval = screen.getByLabelText('授权结果');
    expect(approval.querySelector('summary')?.textContent).toBe('保存记忆已允许');
    expect(approval.querySelector('time')?.dateTime).toBe(decidedAt);
    expect(screen.getByRole('region', { name: '输入' }).textContent).toContain('示例记录');
    expect(screen.getByRole('region', { name: '执行输出' }).textContent).toContain(
      '已保存示例记录'
    );
    for (const identifier of [
      tool,
      decidedBy,
      intentId,
      'wireRequestIds',
      'fixture-wire-request'
    ]) {
      expect(container.textContent).not.toContain(identifier);
    }
  });
});

it('shows a collapsed reasoning summary while streaming and only the title when disabled', () => {
  const props = {
    text: '先核对条件。',
    settledPreview: false,
    expanded: false,
    onToggle: vi.fn()
  };
  const view = render(
    <ReasoningRow {...props} title="正在思考" running>
      <p>先核对条件。</p>
    </ReasoningRow>
  );
  expect(screen.getByRole('button', { name: '正在思考' }).textContent).toBe('正在思考先核对条件。');
  view.rerender(
    <ReasoningRow {...props} title="思考" running={false}>
      <p>先核对条件。</p>
    </ReasoningRow>
  );
  expect(screen.getByRole('button', { name: '思考' }).textContent).toBe('思考');
});

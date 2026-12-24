import { invocationDetails } from '../../../../../../src/client/app/plugins/invocations';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OfficeGenerationActivity } from './OfficeGenerationActivity';
import { invokeOffice } from '@keeco/plugins/documents/client/api/office';
import { PluginSpan } from '../../../../../../src/client/app/pages/CollaborationRunInvocationTrace';
import type { CollaborationRunInvocationItem } from '../../../../../../src/client/app/pages/collaborationRunActivityItems';
vi.mock('@keeco/plugins/documents/client/api/office', () => ({ invokeOffice: vi.fn() }));

const { open, focus } = vi.hoisted(() => ({ open: vi.fn(), focus: vi.fn() }));
vi.mock('@keeco/plugins/documents/client', () => ({
  useOfficePreview: () => ({ openOfficePreview: open, focusOfficeSelection: focus })
}));
const currentReceipt = (version: number) => ({
  documentId: 'doc',
  version,
  digest: `digest-${version}`,
  generation: {
    id: 'current',
    title: `当前大纲${version}`,
    format: 'docx',
    status: 'completed',
    completedPages: 1,
    pages: [{ title: '当前主题', purpose: '当前内容目标', status: 'completed', blockId: 'p1' }]
  }
});
beforeEach(() => {
  vi.mocked(invokeOffice).mockImplementation(
    async () => ({ documentId: 'doc', version: 1 }) as never
  );
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('opens the generated page and refreshes a live document when its receipt arrives', () => {
  const updated = vi.fn();
  window.addEventListener('office-document-updated', updated);
  render(
    <OfficeGenerationActivity
      output={{
        documentId: 'doc',
        version: 3,
        digest: 'digest',
        name: '报告.pptx',
        result: { generatedPage: 1 },
        generation: {
          id: 'g',
          title: '报告',
          format: 'pptx',
          status: 'completed',
          completedPages: 1,
          pages: [
            {
              title: '结论',
              purpose: '说明结果',
              status: 'completed',
              slideId: 'slide-one',
              steps: [
                {
                  key: 'validation',
                  label: '校验本页结果',
                  detail: '已重新打开并渲染',
                  completed: true
                }
              ]
            }
          ]
        }
      }}
    />
  );
  expect(updated).toHaveBeenCalledOnce();
  expect(screen.queryByText('已重新打开并渲染')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '打开第 1 页' }));
  expect(open).toHaveBeenCalledWith({ documentId: 'doc', name: '报告.pptx' });
  expect(focus).toHaveBeenCalledWith(
    expect.objectContaining({ documentId: 'doc', slideId: 'slide-one', version: 3 })
  );
  window.removeEventListener('office-document-updated', updated);
});

it('loads the latest complete outline after host receipt compaction without a historical version', async () => {
  const pages = Array.from({ length: 8 }, (_, index) => ({
    title: '页面 ' + (index + 1),
    purpose: '本页详细目标',
    status: index < 6 ? 'completed' : 'pending',
    slideId: index < 6 ? 's' + index : undefined,
    steps:
      index < 6
        ? [
            {
              key: 'content',
              label: '生成本页内容',
              detail: '第 ' + (index + 1) + ' 页具体内容',
              completed: true
            }
          ]
        : []
  }));
  vi.mocked(invokeOffice).mockResolvedValue({
    documentId: 'doc',
    version: 10,
    digest: 'digest',
    format: 'pptx',
    generation: {
      id: 'g',
      title: '报告',
      format: 'pptx',
      status: 'generating',
      completedPages: 6,
      pages
    }
  } as never);
  render(
    <OfficeGenerationActivity
      output={{
        receipt: {
          documentId: 'doc',
          version: 8,
          generatedPage: 6,
          generationRef: {
            id: 'g',
            title: '报告',
            format: 'pptx',
            completedPages: 6,
            totalPages: 8
          }
        },
        truncated: true
      }}
    />
  );
  expect(await screen.findByText('第 6 页具体内容')).toBeTruthy();
  expect(invokeOffice).toHaveBeenCalledWith('inspect', { documentId: 'doc' });
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('6');
  expect(screen.queryByRole('button', { name: '打开第 7 页' })).toBeNull();
});

it('opens the most recently regenerated page instead of the last page in an old receipt', async () => {
  const receipt = {
    documentId: 'doc',
    version: 9,
    digest: 'current-digest',
    generatedPage: 2,
    generation: {
      id: 'g',
      title: '报告',
      format: 'pptx',
      status: 'completed',
      completedPages: 2,
      pages: [8, 7].map((version, index) => ({
        title: `主题 ${index + 1}`,
        purpose: `目标 ${index + 1}`,
        status: 'completed',
        version,
        slideId: `slide-${index + 1}`,
        steps: [
          {
            key: 'content',
            label: '生成页面内容',
            detail: `当前第 ${index + 1} 页内容`,
            completed: true
          }
        ]
      }))
    }
  };
  vi.mocked(invokeOffice).mockResolvedValue(receipt as never);
  render(<OfficeGenerationActivity output={receipt} />);
  expect(await screen.findByText('当前第 1 页内容')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '打开第 1 页' }));
  expect(focus).toHaveBeenCalledWith(
    expect.objectContaining({ documentId: 'doc', slideId: 'slide-1' })
  );
});

it.each(['running', 'failed'] as const)(
  'shows the next page in the actual plugin process when its call is %s',
  (status) => {
    const generation = {
      id: 'g',
      title: '报告',
      format: 'docx',
      status: 'generating',
      completedPages: 1,
      pages: [
        {
          title: '概览',
          purpose: '介绍目标',
          status: 'completed',
          blockId: 'p1',
          version: 3,
          steps: [
            { key: 'commit', label: '保存可编辑页面', detail: '版本 3 已保存', completed: true }
          ]
        },
        { title: '行动', purpose: '明确本页具体行动', status: 'pending' }
      ]
    };
    const calls: CollaborationRunInvocationItem[] = ['succeeded', status].map((state, index) => ({
      id: `call-${index}`,
      kind: 'tool',
      title: '生成页面',
      detail: '',
      status: state as 'succeeded' | typeof status,
      stepId: 'step',
      agentName: '助手',
      turn: 1,
      activity: {
        kind: 'tool',
        status: state as 'succeeded' | typeof status,
        subject: 'KeeCo-Office',
        operation: 'office_generatepage',
        output:
          index === 0
            ? { documentId: 'doc', version: 3, digest: 'digest', generation, generatedPage: 1 }
            : undefined
      }
    }));
    render(
      <PluginSpan
        name="KeeCo-Office"
        calls={calls}
        known={new Map()}
        running={status === 'running'}
      />
    );
    expect(screen.queryByText('版本 3 已保存')).toBeNull();
    expect(screen.getByText('本页已保存，可继续编辑')).toBeTruthy();
    expect(screen.getByText('明确本页具体行动')).toBeTruthy();
    expect(
      screen.getByText(
        status === 'running'
          ? '正在生成第 2 页：行动'
          : '本次生成未完成，已保存内容保留，可以重新生成。'
      )
    ).toBeTruthy();
    if (status === 'running')
      expect(screen.getByText('正在生成', { selector: 'small' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '打开第 1 页' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '打开第 2 页' })).toBeNull();
  }
);

it('shows one current outline per document across repeated page calls', async () => {
  vi.mocked(invokeOffice).mockResolvedValue(currentReceipt(8) as never);
  const calls: CollaborationRunInvocationItem[] = [3, 4, 5].map((version) => ({
    id: `call-${version}`,
    kind: 'tool',
    title: '生成页面',
    detail: '',
    status: 'succeeded',
    stepId: 'step',
    agentName: '助手',
    turn: 1,
    activity: {
      kind: 'tool',
      status: 'succeeded',
      subject: 'KeeCo-Office',
      operation: 'office_generatepage',
      output: currentReceipt(version)
    }
  }));
  render(<PluginSpan name="KeeCo-Office" calls={calls} known={new Map()} running={false} />);
  await screen.findByText('当前大纲8');
  expect(screen.getAllByRole('region', { name: '逐页生成过程' })).toHaveLength(1);
  expect(screen.queryByText('当前大纲3')).toBeNull();
  expect(screen.getByText('操作记录')).toBeTruthy();
});

it('rereads the current outline when a document update arrives during an earlier read', async () => {
  const requests: ((value: never) => void)[] = [];
  vi.mocked(invokeOffice).mockImplementation(
    () => new Promise((resolve) => requests.push(resolve))
  );
  render(<OfficeGenerationActivity output={currentReceipt(3)} />);
  act(() =>
    window.dispatchEvent(
      new CustomEvent('office-document-updated', { detail: { documentId: 'doc', version: 5 } })
    )
  );
  await act(async () => requests[0](currentReceipt(4) as never));
  await waitFor(() => expect(requests).toHaveLength(2));
  await act(async () => requests[1](currentReceipt(5) as never));
  expect(screen.getByText('当前大纲5')).toBeTruthy();
  expect(invokeOffice).toHaveBeenLastCalledWith('inspect', { documentId: 'doc' });
});

it('keeps one current outline when sequential generation spans separate plugin cards and model turns', async () => {
  vi.mocked(invokeOffice).mockResolvedValue(currentReceipt(8) as never);
  const calls: CollaborationRunInvocationItem[] = [3, 4, 5].map((version) => ({
    id: `separate-${version}`,
    kind: 'tool',
    title: '生成页面',
    detail: '',
    status: version === 5 ? 'running' : 'succeeded',
    stepId: 'step',
    agentName: '助手',
    turn: version,
    activity: {
      kind: 'tool',
      status: version === 5 ? 'running' : 'succeeded',
      subject: 'KeeCo-Office',
      operation: 'office_generatepage',
      output: version === 5 ? undefined : currentReceipt(version)
    }
  }));
  const owners = invocationDetails(calls);
  render(
    <>
      {calls.map((call) => (
        <PluginSpan
          key={call.id}
          name="KeeCo-Office"
          calls={[call]}
          known={new Map()}
          running
          details={owners}
        />
      ))}
    </>
  );
  await screen.findByText('当前大纲8');
  expect(screen.getAllByRole('region', { name: '逐页生成过程' })).toHaveLength(1);
  expect(screen.getByText('正在生成页面…')).toBeTruthy();
  expect(
    screen
      .getByText('当前大纲8')
      .closest('[data-plugin]')
      ?.querySelector('[data-activity-id="separate-5"]')
  ).toBeTruthy();
});

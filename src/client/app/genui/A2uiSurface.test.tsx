import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import A2uiSurface from '@keeco/components/advanced/genui/A2uiSurface';
import { sessionA2uiCatalogId } from '@keeco/contracts/session-a2ui';

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
});
const catalogId = 'https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json';
const stream = (text: string) =>
  [
    { version: 'v0.9', createSurface: { surfaceId: 'report', catalogId } },
    {
      version: 'v0.9',
      updateComponents: {
        surfaceId: 'report',
        components: [
          { id: 'root', component: 'Column', children: ['heading', 'entry', 'button'] },
          { id: 'heading', component: 'Text', text: { path: '/title' } },
          { id: 'entry', component: 'TextField', label: '内容', value: { path: '/title' } },
          { id: 'label', component: 'Text', text: '继续' },
          {
            id: 'button',
            component: 'Button',
            child: 'label',
            action: { event: { name: 'session.input', context: { text: { path: '/title' } } } }
          }
        ]
      }
    },
    { version: 'v0.9', updateDataModel: { surfaceId: 'report', path: '/', value: { title: text } } }
  ]
    .map((message) => JSON.stringify(message))
    .join('\n');

function shadowElements(root: ParentNode): Element[] {
  return Array.from(root.querySelectorAll('*')).flatMap((element) => [
    element,
    ...(element.shadowRoot ? shadowElements(element.shadowRoot) : [])
  ]);
}
const chartStream = (value: unknown, type = 'bar') =>
  [
    { version: 'v0.9', createSurface: { surfaceId: 'chart', catalogId: sessionA2uiCatalogId } },
    {
      version: 'v0.9',
      updateComponents: {
        surfaceId: 'chart',
        components: [
          { id: 'root', component: 'Chart', type, title: '实际计数', chartData: { path: '/rows' } }
        ]
      }
    },
    { version: 'v0.9', updateDataModel: { surfaceId: 'chart', path: '/rows', value } }
  ]
    .map((message) => JSON.stringify(message))
    .join('\n');

it.each(['bar', 'line', 'pie', 'doughnut'])(
  'describes the supplied %s values without exposing categorical coordinates as data',
  async (type) => {
    const { container } = render(
      <A2uiSurface
        jsonl={chartStream(
          [
            { label: '甲', value: 2 },
            { label: '乙', value: 5 }
          ],
          type
        )}
        onAction={vi.fn()}
      />
    );
    await waitFor(() => {
      const chart = shadowElements(container).find((node) => node.hasAttribute('data-chart'));
      const description = chart?.getAttribute('aria-label');
      expect(description).toMatch(/(?:甲的数据是|the data for 甲 is )2(?:[,，.。]|$)/);
      expect(description).toMatch(/(?:乙的数据是|the data for 乙 is )5(?:[,，.。]|$)/);
      expect(description).not.toMatch(/0[,，]2/);
      expect(description).not.toMatch(/1[,，]5/);
    });
  }
);

it('shows a readable failure for historical empty or incomplete streams and recovers when replaced', async () => {
  const action = vi.fn();
  const deleted = `${stream('已删除')}\n${JSON.stringify({ version: 'v0.9', deleteSurface: { surfaceId: 'report' } })}`;
  const { container, rerender } = render(<A2uiSurface jsonl={deleted} onAction={action} />);
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('界面暂时无法显示'));
  expect(container.querySelector('a2ui-surface')).toBeNull();
  rerender(
    <A2uiSurface
      jsonl={stream('原文').replace('"id":"root"', '"id":"missing-root"')}
      onAction={action}
    />
  );
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('界面暂时无法显示'));
  expect(container.querySelector('a2ui-surface')).toBeNull();
  rerender(<A2uiSurface jsonl={stream('有效内容')} onAction={action} />);
  await waitFor(() =>
    expect(shadowElements(container).some((node) => node.textContent === '有效内容')).toBe(true)
  );
  expect(screen.queryByRole('alert')).toBeNull();
  expect(action).not.toHaveBeenCalled();
});

it('renders bound chart values through the official catalog, replaces data and disposes SVG on unmount', async () => {
  const { container, rerender, unmount } = render(
    <A2uiSurface
      jsonl={chartStream([
        { label: '甲', value: 2 },
        { label: '乙', value: 5 }
      ])}
      onAction={vi.fn()}
    />
  );
  await waitFor(() =>
    expect(
      shadowElements(container).filter((node) => node.tagName.toLowerCase() === 'svg')
    ).toHaveLength(1)
  );
  expect(
    shadowElements(container)
      .filter((node) => node.tagName === 'TD')
      .map((node) => node.textContent)
  ).toEqual(['2', '5']);
  rerender(
    <A2uiSurface jsonl={chartStream([{ label: '甲', value: 7 }], 'pie')} onAction={vi.fn()} />
  );
  await waitFor(() =>
    expect(
      shadowElements(container)
        .filter((node) => node.tagName === 'TD')
        .map((node) => node.textContent)
    ).toEqual(['7'])
  );
  const chart = shadowElements(container).find((node) => node.tagName === 'KEECO-A2UI-CHART');
  unmount();
  expect(chart?.querySelector('svg')).toBeNull();
});

it('preserves negative pie data without drawing it, and does not convert malformed values to zero', async () => {
  const { container, rerender } = render(
    <A2uiSurface jsonl={chartStream([{ label: '负数', value: -2 }], 'pie')} onAction={vi.fn()} />
  );
  await waitFor(() =>
    expect(
      shadowElements(container).some(
        (node) => node.textContent === '饼图无法表示负值，请查看原始数据。'
      )
    ).toBe(true)
  );
  expect(shadowElements(container).some((node) => node.tagName.toLowerCase() === 'svg')).toBe(
    false
  );
  expect(
    shadowElements(container).some((node) => node.tagName === 'TD' && node.textContent === '-2')
  ).toBe(true);
  rerender(<A2uiSurface jsonl={chartStream([{ label: '无效', value: '5' }])} onAction={vi.fn()} />);
  await waitFor(() =>
    expect(
      shadowElements(container).some((node) => node.textContent === '图表数据无效，无法绘制。')
    ).toBe(true)
  );
});

it('reacts to data-model edits without remounting the surface or replaying an action', async () => {
  const action = vi.fn();
  const messages = [
    {
      version: 'v0.9',
      createSurface: { surfaceId: 'live-chart', catalogId: sessionA2uiCatalogId }
    },
    {
      version: 'v0.9',
      updateComponents: {
        surfaceId: 'live-chart',
        components: [
          { id: 'root', component: 'Column', children: ['chart', 'slider'] },
          { id: 'chart', component: 'Chart', type: 'bar', chartData: { path: '/rows' } },
          { id: 'slider', component: 'Slider', min: 0, max: 10, value: { path: '/rows/0/value' } }
        ]
      }
    },
    {
      version: 'v0.9',
      updateDataModel: {
        surfaceId: 'live-chart',
        path: '/rows',
        value: [{ label: '甲', value: 2 }]
      }
    }
  ];
  const { container } = render(
    <A2uiSurface
      jsonl={messages.map((message) => JSON.stringify(message)).join('\n')}
      onAction={action}
    />
  );
  let input: Element | undefined;
  await waitFor(() => {
    input = shadowElements(container).find((node) => node.tagName === 'INPUT');
    expect(input).toBeTruthy();
  });
  const chart = shadowElements(container).find((node) => node.tagName === 'KEECO-A2UI-CHART');
  fireEvent.input(input!, { target: { value: '8' } });
  await waitFor(() =>
    expect(
      shadowElements(container)
        .filter((node) => node.tagName === 'TD')
        .map((node) => node.textContent)
    ).toEqual(['8'])
  );
  await waitFor(() => {
    const description = shadowElements(container)
      .find((node) => node.hasAttribute('data-chart'))
      ?.getAttribute('aria-label');
    expect(description).toMatch(/(?:甲的数据是|the data for 甲 is )8(?:[,，.。]|$)/);
  });
  expect(shadowElements(container).find((node) => node.tagName === 'KEECO-A2UI-CHART')).toBe(chart);
  expect(action).not.toHaveBeenCalled();
});
it('renders official data bindings, forwards the actual action context, and replaces a stream on update', async () => {
  const action = vi.fn();
  const { container, rerender, unmount } = render(
    <A2uiSurface jsonl={stream('实际数据')} onAction={action} />
  );
  await waitFor(() =>
    expect(shadowElements(container).some((node) => node.textContent === '实际数据')).toBe(true)
  );
  const button = shadowElements(container).find((node) => node.tagName === 'BUTTON');
  expect(button).toBeTruthy();
  fireEvent.click(button!);
  await waitFor(() => expect(action).toHaveBeenCalledWith('session.input', { text: '实际数据' }));
  rerender(<A2uiSurface jsonl={stream('更新数据')} onAction={action} />);
  await waitFor(() =>
    expect(shadowElements(container).some((node) => node.textContent === '更新数据')).toBe(true)
  );
  expect(shadowElements(container).some((node) => node.textContent === '实际数据')).toBe(false);
  unmount();
});
it('reports an invalid protocol stream without rendering a fabricated fallback', async () => {
  render(<A2uiSurface jsonl={'{"version":"invented"}'} onAction={vi.fn()} />);
  expect(await screen.findByRole('alert')).toBeTruthy();
});
it('retains the user draft across a remount without replaying its action or sharing it with another viewer', async () => {
  const action = vi.fn();
  const jsonl = stream('初始内容');
  const first = render(<A2uiSurface jsonl={jsonl} storageKey="viewer-1" onAction={action} />);
  let input: Element | undefined;
  await waitFor(() => {
    input = shadowElements(first.container).find((node) => node.tagName === 'INPUT');
    expect(input).toBeTruthy();
  });
  fireEvent.input(input!, { target: { value: '尚未提交的草稿' } });
  first.unmount();
  const second = render(<A2uiSurface jsonl={jsonl} storageKey="viewer-1" onAction={action} />);
  await waitFor(() =>
    expect(
      (
        shadowElements(second.container).find(
          (node) => node.tagName === 'INPUT'
        ) as HTMLInputElement
      )?.value
    ).toBe('尚未提交的草稿')
  );
  expect(action).not.toHaveBeenCalled();
  second.unmount();
  const third = render(<A2uiSurface jsonl={jsonl} storageKey="viewer-2" onAction={action} />);
  await waitFor(() =>
    expect(
      (shadowElements(third.container).find((node) => node.tagName === 'INPUT') as HTMLInputElement)
        ?.value
    ).toBe('初始内容')
  );
});

it('submits discovery choices and free text, blocks blanks and spent cards', async () => {
  const { userPromptJsonl } = await import('../../../../packages/genui/src/user-prompt');
  const onAction = vi.fn();
  const jsonl = userPromptJsonl('最近想腾时间做什么？', ['学摄影', '多运动']);
  const { container, rerender } = render(<A2uiSurface jsonl={jsonl} onAction={onAction} />);
  const button = (text: string) =>
    shadowElements(container).find(
      (el) => el.tagName === 'BUTTON' && el.textContent?.trim() === text
    ) as HTMLButtonElement;
  await waitFor(() => expect(button('告诉你')).toBeTruthy());
  expect(button('告诉你').disabled).toBe(true);
  fireEvent.click(button('学摄影'));
  await waitFor(() =>
    expect(onAction).toHaveBeenCalledWith('session.input', {
      text: '关于“最近想腾时间做什么？”，我的回答是：学摄影'
    })
  );
  const input = shadowElements(container).find((el) => el.tagName === 'INPUT') as HTMLInputElement;
  fireEvent.input(input, { target: { value: '  ' } });
  await waitFor(() => expect(button('告诉你').disabled).toBe(true));
  fireEvent.input(input, { target: { value: '我想学陶艺' } });
  await waitFor(() => expect(button('告诉你').disabled).toBe(false));
  fireEvent.click(button('告诉你'));
  await waitFor(() =>
    expect(onAction).toHaveBeenLastCalledWith('session.input', {
      text: '关于“最近想腾时间做什么？”，我的回答是：我想学陶艺'
    })
  );
  fireEvent.click(button('先跳过'));
  await waitFor(() =>
    expect(onAction).toHaveBeenLastCalledWith(
      'session.input',
      expect.objectContaining({ text: expect.stringContaining('不用把跳过当成我的长期偏好') })
    )
  );
  onAction.mockClear();
  rerender(<A2uiSurface jsonl={jsonl} disabled onAction={onAction} />);
  fireEvent.click(button('学摄影'));
  expect(onAction).not.toHaveBeenCalled();
});

import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import type { ConversationNode } from '@keeco/interaction-view/conversation';
import { ProcessNodeContent } from './ProcessNodeContent';

const node = (status: 'running' | 'succeeded' | 'failed', compaction: Record<string, unknown>) =>
  ({
    key: 'context-compaction:cycle',
    transient: false,
    process: { version: 1, kind: 'context', role: 'progress', status, title: '服务端标题' },
    item: { payload: { compaction } }
  }) as unknown as ConversationNode;

it('follows one context reduction from progress to its outcome', () => {
  const view = render(
    <ProcessNodeContent
      node={node('running', { phase: 'progress', parts: 4, completedParts: 1 })}
    />
  );
  expect(screen.getByText('正在整理上下文（1/4）')).toBeTruthy();
  view.rerender(
    <ProcessNodeContent
      node={node('succeeded', {
        phase: 'finished',
        outcome: 'compacted',
        trigger: 'overflow',
        sourceBytes: 900_000,
        resultBytes: 20_480
      })}
    />
  );
  expect(screen.getByText('已整理上下文（879 KB → 20 KB）')).toBeTruthy();
  expect(screen.getByText('请求超出模型服务的上限，已整理较早的内容后继续。')).toBeTruthy();
  view.rerender(
    <ProcessNodeContent node={node('failed', { phase: 'finished', outcome: 'failed' })} />
  );
  expect(screen.getByText('上下文整理未完成')).toBeTruthy();
  expect(screen.getByText('原始记录已保留，继续使用原有上下文。')).toBeTruthy();
});

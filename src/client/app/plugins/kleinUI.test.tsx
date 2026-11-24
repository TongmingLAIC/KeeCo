import { act, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it } from 'vitest';
import { UISurfaceProvider } from '@keeco/shared/pluginUI/index';
import { createApplicationUI } from './runtime';
import RunTree from '../session/RunTree';
import type { SessionItemView } from '../session/types';

it('mounts an installed workflow receipt below a collapsed call and removes it when disabled', async () => {
  const runtime = createApplicationUI({
    bindings: [
      { pluginKey: 'keeco.klein', version: '0.1.0', active: true, generation: 'klein-test' }
    ]
  });
  const queryClient = new QueryClient();
  const item: SessionItemView = {
    sessionId: 'consumer',
    itemId: 'native-call:run:tool:c1',
    kind: 'call',
    parentItemId: null,
    revision: 1,
    throughCursor: 'cursor',
    audience: 'members',
    payload: {
      runId: 'run',
      callId: 'tool:c1',
      tool: 'plugin.native-records',
      status: 'succeeded',
      detail: JSON.stringify({
        parameters: JSON.stringify({ operation: 'run_workflow' }),
        output: JSON.stringify({
          isError: false,
          value: {
            status: 'waiting_user',
            handoff: { node: 'record', reason: 'requested' },
            steps: [{ id: 'record', status: 'waiting_user' }]
          }
        })
      })
    }
  };
  const row = (enabled: boolean) => (
    <QueryClientProvider client={queryClient}>
      <UISurfaceProvider value={runtime.registry}>
        <RunTree item={item} executionRelation callExtensions={enabled} />
      </UISurfaceProvider>
    </QueryClientProvider>
  );
  try {
    await runtime.ready;
    const view = render(row(false));
    expect(screen.queryByLabelText('工作流执行')).toBeNull();
    view.rerender(row(true));
    const card = await screen.findByLabelText('工作流执行');
    expect(card.textContent).toContain('等待原网页接管');
    expect(screen.getByRole('button', { expanded: false })).toBeTruthy();
    expect(screen.queryByRole('region', { name: '工作流图' })).toBeNull();
    await act(() => runtime.reconcile({ bindings: [] }));
    expect(screen.queryByLabelText('工作流执行')).toBeNull();
    expect(screen.getByRole('button', { expanded: false })).toBeTruthy();
  } finally {
    await runtime.dispose();
    queryClient.clear();
  }
});

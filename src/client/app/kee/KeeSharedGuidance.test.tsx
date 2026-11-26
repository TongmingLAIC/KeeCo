import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import type { KeeSharedSession } from '@keeco/contracts';
import { SharedGuidance } from './KeeSharedGuidance';

afterEach(cleanup);

it('keeps a draft pinned while another device changes the attention settings', async () => {
  const client = new QueryClient();
  const sent: unknown[] = [];
  const view = (revision: string, guidance: string) => {
    const data: KeeSharedSession = {
      sessionId: 'session',
      subjectId: 'kee',
      activity: [],
      events: [
        {
          id: 'decision',
          sessionId: 'session',
          sessionTitle: '展览入口',
          title: '入场安排',
          state: 'received',
          occurredAt: '2026-01-01T00:00:00Z',
          evidence: [],
          decisionSource: true,
          attention: {
            mode: 'active',
            observationMode: 'represent-owner',
            selfAvailable: true,
            revision,
            guidance
          }
        }
      ]
    };
    return (
      <QueryClientProvider client={client}>
        <SharedGuidance
          data={data}
          send={async (input) => {
            sent.push(input);
          }}
        />
      </QueryClientProvider>
    );
  };
  const { rerender } = render(view('first', '核对一号门'));
  fireEvent.click(screen.getByText('请这个 Kee 继续关注'));
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '决定' }));
  fireEvent.click(await screen.findByText('入场安排'));
  fireEvent.change(screen.getByLabelText('关注条件'), { target: { value: '核对开放时间' } });
  rerender(view('second', '核对二号门'));
  const save = screen.getByRole('button', { name: '保存关注' });
  expect(save).toHaveProperty('disabled', true);
  expect(screen.getByRole('button', { name: '停止关注' })).toHaveProperty('disabled', true);
  expect(screen.getByRole('status').textContent).toContain('核对二号门');
  expect(screen.getByLabelText('关注条件')).toHaveProperty('value', '核对开放时间');
  expect(sent).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: '已核对，保留我的草稿' }));
  fireEvent.click(save);
  await waitFor(() =>
    expect(sent).toEqual([
      {
        action: 'attention',
        eventId: 'decision',
        expectedRevision: 'second',
        guidance: '核对开放时间',
        mode: 'represent-owner'
      }
    ])
  );
});

function memoryView(
  client: QueryClient,
  sent: unknown[],
  memory: { text: string; revision: number }
) {
  const data: KeeSharedSession = {
    sessionId: 'session',
    subjectId: 'kee',
    activity: [],
    events: [],
    memory
  };
  return (
    <QueryClientProvider client={client}>
      <SharedGuidance
        data={data}
        send={async (input) => {
          sent.push(input);
        }}
      />
    </QueryClientProvider>
  );
}

it('keeps the shared memory editable after its own save', async () => {
  const client = new QueryClient();
  const sent: unknown[] = [];
  const { rerender } = render(memoryView(client, sent, { text: '初稿', revision: 1 }));
  fireEvent.click(screen.getByText('编辑共享会话记忆'));
  fireEvent.change(screen.getByLabelText('共享会话记忆'), { target: { value: '初稿补充' } });
  fireEvent.click(screen.getByRole('button', { name: '保存记忆' }));
  await waitFor(() =>
    expect(sent).toEqual([{ action: 'memory', expectedRevision: 1, text: '初稿补充' }])
  );
  // The parent refetches, and the server stored the text under the next revision.
  rerender(memoryView(client, sent, { text: '初稿补充', revision: 2 }));
  expect(screen.queryByRole('button', { name: '载入最新版本' })).toBeNull();
  fireEvent.change(screen.getByLabelText('共享会话记忆'), { target: { value: '初稿补充二' } });
  const save = screen.getByRole('button', { name: '保存记忆' });
  await waitFor(() => expect(save).toHaveProperty('disabled', false));
  fireEvent.click(save);
  await waitFor(() =>
    expect(sent[1]).toEqual({ action: 'memory', expectedRevision: 2, text: '初稿补充二' })
  );
});

it('still offers the latest version when another device changed the shared memory', async () => {
  const client = new QueryClient();
  const sent: unknown[] = [];
  const { rerender } = render(memoryView(client, sent, { text: '初稿', revision: 1 }));
  fireEvent.click(screen.getByText('编辑共享会话记忆'));
  fireEvent.change(screen.getByLabelText('共享会话记忆'), { target: { value: '我的草稿' } });
  rerender(memoryView(client, sent, { text: '别的设备改的', revision: 2 }));
  const save = screen.getByRole('button', { name: '保存记忆' });
  expect(save).toHaveProperty('disabled', true);
  expect(screen.getByLabelText('共享会话记忆')).toHaveProperty('value', '我的草稿');
  fireEvent.click(screen.getByRole('button', { name: '载入最新版本' }));
  expect(screen.getByLabelText('共享会话记忆')).toHaveProperty('value', '别的设备改的');
  await waitFor(() => expect(save).toHaveProperty('disabled', true));
  expect(sent).toEqual([]);
});

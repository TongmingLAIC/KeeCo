import type { MonitorStep, MonitorTimeline } from '@keeco/contracts';
import { apiQuery } from '@keeco/shared/api/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { useMonitorTimeline } from './monitorApi';
import { TimelineBody } from './MonitorTimeline';

vi.mock('@keeco/shared/api/client', () => ({ apiQuery: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

const runId = 'task',
  sessionId = 'session',
  startedAt = '2026-12-14T12:00:00Z';

function Trace() {
  const [item, setItem] = useState('reply-3');
  return (
    <TimelineBody
      scopeKey="owner"
      runId={runId}
      sessionId={sessionId}
      itemId={item}
      onReplyChange={setItem}
      timeline={useMonitorTimeline('owner', runId, false)}
    />
  );
}

it('links visible replies, models and approvals by their exact run and call, keeping ordinals through filters', async () => {
  function reply(seq: string): MonitorStep {
    const id = 'reply-' + seq;
    return {
      id,
      runId,
      startedAt,
      phase: 'output',
      callId: 'model-' + seq,
      reply: seq !== '2',
      event: {
        eventId: 'event-' + seq,
        seq,
        itemId: id,
        type: 'agent.message.committed',
        occurredAt: startedAt,
        process: { version: 1, kind: 'assistant', role: 'progress', status: 'succeeded', runId }
      }
    };
  }
  const model = { id: 'generated', runId, startedAt, phase: 'model', callId: 'model-3' } as const;
  const page: MonitorTimeline = {
    runId,
    sessionId,
    createdAt: startedAt,
    usageVisible: false,
    steps: [
      reply('1'),
      reply('2'),
      {
        ...model,
        runId: 'child',
        parentRunId: runId,
        name: 'unrelated',
        agentProfile: { kind: 'installed', agentId: 'reader', name: '资料员' }
      },
      { ...model, name: 'correct-model' },
      { ...model, id: 'another', name: 'more-recent-model', callId: 'other' },
      reply('3'),
      reply('4'),
      { id: 'approved', runId, startedAt, phase: 'approval', callId: 'read', status: 'approved' },
      { id: 'read', runId, startedAt, phase: 'tool', name: 'files.read', callId: 'read' }
    ]
  };
  vi.mocked(apiQuery).mockResolvedValueOnce(page);
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <Trace />
      </QueryClientProvider>
    </MemoryRouter>
  );
  const info = within(await screen.findByRole('complementary'));
  expect(info.getByText('第 2 条助手回复')).toBeTruthy();
  expect(screen.getByRole('button', { name: '回复 2 · #6' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '回复 3 · #7' })).toBeTruthy();
  expect(info.getByRole('button', { name: '复制会话事件' }).getAttribute('title')).toBe(
    '#3 · event-3'
  );
  expect(info.getByText('correct-model')).toBeTruthy();
  expect(info.queryByText('资料员')).toBeNull();
  expect(info.getByText('暂无查看权限')).toBeTruthy();
  fireEvent.click(info.getByRole('button', { name: '查看模型调用' }));
  expect(info.getByText('第 4 步')).toBeTruthy();
  fireEvent.click(info.getByRole('button', { name: '返回回复' }));
  expect(info.getByRole('link', { name: '定位原文' }).getAttribute('href')).toBe(
    '/session/session?highlightItem=reply-3'
  );
  fireEvent.click(screen.getByRole('button', { name: '审批' }));
  fireEvent.click(info.getByRole('button', { name: '查看工具调用' }));
  expect(info.getByText('files.read')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '第 1 条' }));
  expect(info.getByRole('link', { name: '定位原文' }).getAttribute('href')).toBe(
    '/session/session?highlightItem=reply-1'
  );
  fireEvent.click(screen.getByRole('button', { name: /资料员/ }));
  expect(info.getByText('资料员')).toBeTruthy();
  expect(info.getByRole('button', { name: '复制智能体 ID' }).getAttribute('title')).toBe('reader');
  expect(apiQuery).toHaveBeenCalledTimes(1);
});

it('opens a diagnostic at the specified root step even when a child has the same step ID', async () => {
  const failed = {
    runId,
    startedAt,
    phase: 'tool',
    status: 'failed',
    name: 'browser.read'
  } as const;
  const page: MonitorTimeline = {
    runId,
    sessionId,
    createdAt: startedAt,
    steps: [
      { ...failed, id: 'failed-step', runId: 'child', parentRunId: runId },
      { ...failed, id: 'model', phase: 'model' },
      { ...failed, id: 'failed-step', errorCode: 'deadline_exceeded' },
      { ...failed, id: 'succeeded-step', status: 'succeeded' }
    ]
  };
  vi.mocked(apiQuery).mockResolvedValueOnce(page);
  function DiagnosticTrace() {
    return (
      <TimelineBody
        scopeKey="owner"
        runId={runId}
        sessionId={sessionId}
        initialFilter="tool-failed"
        initialStepId="failed-step"
        timeline={useMonitorTimeline('owner', runId, false)}
      />
    );
  }
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <DiagnosticTrace />
      </QueryClientProvider>
    </MemoryRouter>
  );
  const info = within(await screen.findByRole('complementary'));
  expect(info.getByText('第 3 步')).toBeTruthy();
  expect(info.getByText('已超时')).toBeTruthy();
  expect(info.getByText('deadline_exceeded')).toBeTruthy();
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
});

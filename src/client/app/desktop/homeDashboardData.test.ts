import { expect, it } from 'vitest';
import type { SessionDetail, SessionItemView } from '../session/types';
import { homeTodos } from './homeDashboardData';
it('uses authoritative pending question and permission state, and excludes stale or read-only sessions', () => {
  const detail = {
    session: { id: 'session', title: '会话', lifecycle: 'open', stopEpoch: 2 },
    role: 'owner'
  } as SessionDetail;
  const item = (itemId: string, kind: 'question' | 'call', payload: unknown) =>
    ({ itemId, sessionId: 'session', kind, throughCursor: '1', payload }) as SessionItemView;
  const items = [
    item('question', 'question', { question: '选择发布时间', status: 'open' }),
    item('stale', 'question', {
      question: '已停止',
      status: 'open',
      blocking: 'run',
      stopEpoch: 1
    }),
    item('answered', 'question', { question: '已回答', status: 'resolved', answered: true }),
    item('cancelled', 'question', { question: '已取消', status: 'cancelled' }),
    item('approval', 'call', {
      tool: 'fs.write',
      status: 'intended',
      runId: 'run',
      callId: 'call',
      approval: { status: 'pending', requestDigest: 'sha256:abc' }
    })
  ];
  expect(homeTodos(detail, items).map((todo) => todo.itemId)).toEqual(['question', 'approval']);
  expect(homeTodos({ ...detail, role: 'viewer' }, items)).toEqual([]);
  expect(
    homeTodos({ ...detail, session: { ...detail.session, lifecycle: 'archived' } }, items)
  ).toEqual([]);
});

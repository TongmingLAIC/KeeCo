import { expect, it } from 'vitest';
import type { HighlightView } from '@keeco/contracts';
import { buildSessionRecommendations } from '../apps/api/src/session-recommendations.js';
const now = new Date('2026-10-11T01:00:00Z');
const item = (id: string, extra: Partial<HighlightView> = {}): HighlightView => ({
  id,
  scope: { kind: 'personal', id: 'account' },
  type: 'decision',
  actor: { kind: 'human', id: 'user', task: null },
  title: id,
  note: null,
  reason: null,
  excerpt: '发布前先核对验收结果',
  source: {
    kind: 'session',
    id: 'source',
    sessionId: null,
    projectId: null,
    available: true,
    locator: null
  },
  occurrence: null,
  currentStatus: null,
  status: 'active',
  revision: 1,
  excerptDrifted: false,
  featured: false,
  hiddenForMe: false,
  pinnedForMe: false,
  canDismiss: true,
  canEdit: true,
  canFeature: false,
  createdAt: now.toISOString(),
  updatedAt: now.toISOString(),
  dismissedAt: null,
  ...extra
});
const LONE_SURROGATE = /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;

it('truncates titles and excerpts without splitting a surrogate pair at the limit', () => {
  const titlePrefix = '重点'.repeat(29) + 'x';
  const excerptPrefix = '摘录'.repeat(899) + 'x';
  const cards = buildSessionRecommendations(
    [item(`${titlePrefix}🚀`, { excerpt: `${excerptPrefix}🚀后续` })],
    now
  );
  expect(cards).toHaveLength(1);
  expect(cards[0]!.title).toBe(titlePrefix);
  expect(LONE_SURROGATE.test(cards[0]!.title)).toBe(false);
  expect(cards[0]!.prompt).toContain(excerptPrefix);
  expect(LONE_SURROGATE.test(cards[0]!.prompt)).toBe(false);
});
it('produces no generic fallback and grounds cards in current highlights', () => {
  expect(buildSessionRecommendations([], now)).toEqual([]);
  const cards = buildSessionRecommendations([item('上线验收')], now);
  expect(cards.map((card) => card.source)).toEqual(['重点']);
  expect(cards[0]!.prompt).toContain('发布前先核对验收结果');
});
it('honors dismissal, hiding, source access, drift and staleness, prioritizing pinned items', () => {
  const unavailable = item('unavailable');
  unavailable.source.available = false;
  const cards = buildSessionRecommendations(
    [
      item('dismissed', { status: 'dismissed' }),
      item('hidden', { hiddenForMe: true }),
      unavailable,
      item('drifted', { excerptDrifted: true }),
      item('old', { updatedAt: '2025-01-01T00:00:00Z' }),
      item('memory', { type: 'memory_change' }),
      item('approval', { type: 'authorization' }),
      item('recent'),
      item('pin', { pinnedForMe: true, updatedAt: '2025-01-01T00:00:00Z' })
    ],
    now
  );
  expect(cards.map((card) => card.id)).toEqual(['pin', 'recent']);
});

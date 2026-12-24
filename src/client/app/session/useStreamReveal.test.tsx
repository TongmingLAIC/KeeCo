import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useStreamReveal } from './useStreamReveal';
let frames: Map<number, FrameRequestCallback>;
let serial: number;
beforeEach(() => {
  frames = new Map();
  serial = 0;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++serial, callback);
    return serial;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
    frames.delete(id);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function tick(time: number) {
  act(() => {
    const queued = [...frames.values()];
    frames.clear();
    queued.forEach((callback) => callback(time));
  });
}
it('shows new deltas even when multiple updates arrive before the next frame', () => {
  const { result, rerender } = renderHook(
    ({ text }) => useStreamReveal({ m: { epoch: 'e', text } }),
    { initialProps: { text: '甲' } }
  );
  expect(result.current.m?.text).toBe('甲');
  for (const text of ['甲乙', '甲乙丙', '甲乙丙丁']) rerender({ text });
  expect(window.cancelAnimationFrame).not.toHaveBeenCalled();
  expect(frames.size).toBe(1);
  tick(16);
  expect(result.current.m?.text.length).toBeGreaterThan(0);
  tick(32);
  expect(result.current.m?.text).toBe('甲乙丙丁');
});
it('shows the first text after an empty preview without waiting for a frame', () => {
  const { result, rerender } = renderHook(
    ({ text }) => useStreamReveal({ m: { epoch: 'e', text } }),
    { initialProps: { text: '' } }
  );
  tick(16);
  rerender({ text: '开始' });
  expect(result.current.m?.text).toBe('开始');
});
it('catches up within 100 ms after the last burst at 60 Hz', () => {
  const { result, rerender } = renderHook(
    ({ text }) => useStreamReveal({ m: { epoch: 'e', text } }),
    { initialProps: { text: '开始' } }
  );
  tick(32);
  const text = '开始' + '分析结果'.repeat(120);
  rerender({ text: text.slice(0, 240) });
  tick(48);
  expect(result.current.m?.text.length).toBeGreaterThan(200);
  rerender({ text });
  for (let now = 64; now <= 160; now += 16) tick(now);
  expect(result.current.m?.text).toBe(text);
});
it('clears superseded attempts immediately and cancels outstanding work on unmount', () => {
  const { result, rerender, unmount } = renderHook(
    ({ epoch, text }) => useStreamReveal({ m: { epoch, text } }),
    { initialProps: { epoch: 'old', text: '旧内容' } }
  );
  tick(16);
  rerender({ epoch: 'new', text: '新的长回复内容'.repeat(20) });
  expect(result.current.m?.epoch).toBe('new');
  expect(result.current.m?.text.startsWith('新的')).toBe(true);
  tick(32);
  expect(result.current.m?.text.startsWith('新的')).toBe(true);
  unmount();
  expect(frames.size).toBe(0);
});
it('removes committed previews and does not reveal a dangling surrogate', () => {
  const { result, rerender } = renderHook(
    ({ text }) => useStreamReveal(text ? { m: { epoch: 'e', text } } : {}),
    { initialProps: { text: 'ab😀末尾' } }
  );
  tick(16);
  expect(result.current.m?.text).toBe('ab😀');
  rerender({ text: '' });
  expect(result.current.m).toBeUndefined();
});
it('coalesces 120Hz frames, keeps immediate reveal for subsequent bursts, and stabilizes output reference', () => {
  const stableStreams = { m: { epoch: 'e', text: '一二三四五六七八九十' } };
  const stableHook = renderHook(({ streams }) => useStreamReveal(streams), {
    initialProps: { streams: stableStreams }
  });
  tick(16);
  const beforeNoop = stableHook.result.current;
  stableHook.rerender({ streams: stableStreams });
  expect(stableHook.result.current).toBe(beforeNoop);
  stableHook.unmount();

  const { result, rerender } = renderHook(
    ({ text }) => useStreamReveal({ m: { epoch: 'e', text } }),
    { initialProps: { text: '一二三四五六七八九十' } }
  );
  tick(16);
  const firstRevealed = result.current;
  expect(firstRevealed.m?.text).toBe('一二三');

  // 120Hz mid-frame at 24ms (< 15ms since 16ms) coalesces and re-schedules without updating shown yet.
  tick(24);
  expect(result.current).toBe(firstRevealed);
  expect(frames.size).toBe(1);
  // Next 16ms tick at 32ms advances as usual.
  tick(32);
  expect(result.current.m?.text.length).toBeGreaterThan(3);

  // Finish the burst (100ms commits text; 200ms flushes the idle rerender effect),
  // then keep frame-rate throttling active during a 120Hz single-char trickle (208ms < 200+12ms)
  // while keeping pacing reset across larger idle gaps (~3 chars on frame 1).
  tick(100);
  tick(200);
  expect(result.current.m?.text).toBe('一二三四五六七八九十');
  expect(frames.size).toBe(0);
  rerender({ text: '一二三四五六七八九十！' });
  tick(208);
  expect(result.current.m?.text).toBe('一二三四五六七八九十');
  expect(frames.size).toBe(1);
  tick(216);
  expect(result.current.m?.text).toBe('一二三四五六七八九十！');

  tick(300);
  rerender({ text: '一二三四五六七八九十！甲乙丙丁戊己庚辛壬癸子丑寅卯辰' });
  tick(5305);
  expect(result.current.m?.text).toBe('一二三四五六七八九十！甲乙丙');
  tick(5321);
  expect(result.current.m?.text).toBe('一二三四五六七八九十！甲乙丙丁戊己');
});

it('reveals full text immediately under prefers-reduced-motion', () => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: true }))
  );
  const { result } = renderHook(({ text }) => useStreamReveal({ m: { epoch: 'e', text } }), {
    initialProps: { text: '一二三四五六七八九十甲乙丙丁戊' }
  });
  tick(500);
  expect(result.current.m?.text).toBe('一二三四五六七八九十甲乙丙丁戊');
});

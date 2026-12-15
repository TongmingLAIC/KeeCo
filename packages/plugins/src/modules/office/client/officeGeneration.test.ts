import { expect, it } from 'vitest';
import { officePresentableSlides, officePresentStart } from './officeGeneration';

const slide = (slideId: string, hidden?: boolean) => ({ slideId, ...(hidden ? { hidden } : {}) });

it('drops slides hidden during a show from the presentation', () => {
  const slides = [slide('a'), slide('b', true), slide('c')];
  expect(officePresentableSlides(slides).map((s) => s.slideId)).toEqual(['a', 'c']);
});

it('opens the show at the current visible slide', () => {
  const slides = [slide('a'), slide('b', true), slide('c')];
  const presentable = officePresentableSlides(slides);
  expect(officePresentStart(slides, presentable, 'a')).toBe(0);
  expect(officePresentStart(slides, presentable, 'c')).toBe(1);
});

it('falls back to the nearest visible slide before a hidden current slide', () => {
  const slides = [slide('a'), slide('b'), slide('c', true), slide('d')];
  const presentable = officePresentableSlides(slides);
  // 'c' is hidden; the show opens at 'b', the visible slide before it.
  expect(officePresentStart(slides, presentable, 'c')).toBe(1);
  // An unknown slide opens the show at the start.
  expect(officePresentStart(slides, presentable, 'missing')).toBe(0);
});

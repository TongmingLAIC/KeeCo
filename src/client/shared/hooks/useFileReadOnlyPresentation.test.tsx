import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useFileReadOnlyPresentation } from './useFileReadOnlyPresentation';

const state = vi.hoisted(() => ({ compact: false, native: false }));
vi.mock('./useMobileForm', () => ({ useMobileForm: () => state.compact }));
vi.mock('../api/mobileNativeTransport', () => ({ hasMobileNativeCarrier: () => state.native }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  [true, true, false, true],
  [true, false, false, false],
  [false, true, true, true],
  [false, true, false, false]
])('selects reading for compact=%s touch=%s native=%s', (compact, touch, native, expected) => {
  state.compact = compact;
  state.native = native;
  vi.stubGlobal('matchMedia', () => ({
    matches: touch,
    addEventListener() {},
    removeEventListener() {}
  }));
  expect(renderHook(useFileReadOnlyPresentation).result.current).toBe(expected);
});

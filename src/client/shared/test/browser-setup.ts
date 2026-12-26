import { configure } from '@testing-library/react';
import { vi } from 'vitest';
import { createRequire } from 'node:module';
import { useId } from 'react';

// Heavy jsdom/AntD mounts can take >1s on slower CI hosts while passing waits
// still resolve on the first matching poll.
configure({ asyncUtilTimeout: 5_000 });

// rc-util hardcodes every generated ID to "test-id" in test mode. A Select
// and Modal on the same page then share aria-labelledby and get the wrong
// accessible names. Use React's production ID behavior for integration tests.
const rcUseId = createRequire(import.meta.url)('@rc-component/util/lib/hooks/useId');
rcUseId.default = function useAccessibleTestId(id?: string) {
  const generated = useId();
  return id || generated;
};

vi.mock('lottie-web', () => ({
  default: {
    loadAnimation: () => ({
      addEventListener() {},
      destroy() {},
      pause() {},
      play() {},
      removeEventListener() {},
      stop() {}
    })
  }
}));

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}

    unobserve() {}

    disconnect() {}
  };
}

if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false
    })
  });
}

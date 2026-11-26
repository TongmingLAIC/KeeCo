import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { AuthContext, type AuthContextValue } from './auth/AuthContext';
import { defaultBrowserPreferences, useBrowserPreferences } from './browserPreferences';
import { browserAddressTarget, browserHomeAddress } from './browserAddress';

const key = 'keeco.browser.preferences.v1:guest';
afterEach(() => {
  cleanup();
  localStorage.removeItem(key);
  localStorage.removeItem('keeco.browser.preferences.v1:browser-test-account');
});

it('keeps existing settings and safely defaults invalid or newly added fields', () => {
  localStorage.setItem(
    key,
    JSON.stringify({
      searchEngine: 'Bing',
      fullAddress: true,
      homeAddress: 'javascript:alert(1)',
      viewMode: 'invalid'
    })
  );
  const { result } = renderHook(useBrowserPreferences);
  expect(result.current.preferences).toEqual({
    ...defaultBrowserPreferences,
    searchEngine: 'Bing',
    fullAddress: true
  });
});

it('shares changes between mounted tabs and scopes them to the current account', () => {
  const first = renderHook(useBrowserPreferences);
  const second = renderHook(useBrowserPreferences);
  act(() => {
    first.result.current.update({ showAgentPointer: false, newTabPage: 'blank' });
  });
  expect(second.result.current.preferences.showAgentPointer).toBe(false);
  const account = renderHook(useBrowserPreferences, {
    wrapper: ({ children }) => (
      <AuthContext.Provider
        value={{ user: { accountId: 'browser-test-account' } } as AuthContextValue}
      >
        {children}
      </AuthContext.Provider>
    )
  });
  expect(account.result.current.preferences).toEqual(defaultBrowserPreferences);
});

it.each([
  ['Google', 'https://www.google.com/search?q=C%2B%2B+%26+%E4%B8%AD%E6%96%87'],
  ['Bing', 'https://www.bing.com/search?q=C%2B%2B+%26+%E4%B8%AD%E6%96%87'],
  ['Baidu', 'https://www.baidu.com/s?wd=C%2B%2B+%26+%E4%B8%AD%E6%96%87'],
  ['DuckDuckGo', 'https://duckduckgo.com/?q=C%2B%2B+%26+%E4%B8%AD%E6%96%87']
] as const)('encodes searches with %s while preserving direct navigation', (engine, url) => {
  expect(browserAddressTarget('C++ & 中文', engine)).toEqual({ kind: 'search', url });
  expect(browserAddressTarget('https://example.test/path', engine)?.url).toBe(
    'https://example.test/path'
  );
  expect(browserHomeAddress('https://person:password@example.test/')).toBeNull();
});

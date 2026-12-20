import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { COMPACT_MEDIA_QUERIES, useCompactViewport } from './useCompactViewport';

function Probe() {
  return <output>{useCompactViewport() ? 'mobile' : 'desktop'}</output>;
}
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('follows viewport changes while ignoring retired style preferences and device identity', () => {
  localStorage.setItem('keeco.desktop.appearance.v1', '{"desktop":"macos","mobile":"ios"}');
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone)');
  const readStorage = vi.spyOn(Storage.prototype, 'getItem');
  const query = Object.assign(new EventTarget(), { matches: false });
  const remove = vi.spyOn(query, 'removeEventListener');
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => query)
  );
  const view = render(<Probe />);
  expect(screen.getByText('desktop')).toBeTruthy();
  act(() => {
    query.matches = true;
    query.dispatchEvent(new Event('change'));
  });
  expect(screen.getByText('mobile')).toBeTruthy();
  act(() => {
    query.matches = false;
    query.dispatchEvent(new Event('change'));
  });
  expect(screen.getByText('desktop')).toBeTruthy();
  expect(readStorage).not.toHaveBeenCalled();
  expect(document.documentElement.hasAttribute('data-system-style')).toBe(false);
  view.unmount();
  expect(remove).toHaveBeenCalledWith('change', expect.any(Function));
});

it('uses desktop layout when media queries are unavailable', () => {
  vi.stubGlobal('matchMedia', undefined);
  render(<Probe />);
  expect(screen.getByText('desktop')).toBeTruthy();
});

type QueryStub = { matches: boolean } & EventTarget;

/**
 * Stubs matchMedia with PER-QUERY answer objects (the real browser computes
 * one answer per media query), so a case is described by which of the two
 * shared compact rules its geometry satisfies — not by a blanket boolean.
 */
function stubViewportGeometry(matchesByQuery: Record<string, boolean>) {
  const queries = new Map<string, QueryStub>();
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => {
      let entry = queries.get(query);
      if (!entry) {
        entry = Object.assign(new EventTarget(), { matches: matchesByQuery[query] ?? false });
        queries.set(query, entry);
      }
      return entry;
    })
  );
  const setMatches = (query: string, matches: boolean) => {
    const entry = queries.get(query);
    if (!entry) throw new Error(`matchMedia was never asked for ${query}`);
    act(() => {
      entry.matches = matches;
      entry.dispatchEvent(new Event('change'));
    });
  };
  return { setMatches };
}

const [narrowQuery, shortCoarseQuery] = COMPACT_MEDIA_QUERIES;

it('keeps short coarse-pointer viewports compact while tablets and fine pointers stay wide', () => {
  // The rotated-phone regression: landscape width alone used to
  // select the desktop rail even though the phone had almost no height left.
  const cases: [name: string, expected: 'mobile' | 'desktop', matches: Record<string, boolean>][] =
    [
      // Portrait phone (390×844): narrow rule only.
      ['portrait phone', 'mobile', { [narrowQuery]: true }],
      // Phone rotated to landscape (864×378): wide, but short + touch.
      ['landscape phone', 'mobile', { [shortCoarseQuery]: true }],
      // Same phone with the soft keyboard open (864×122 CSS viewport).
      ['landscape phone with keyboard', 'mobile', { [shortCoarseQuery]: true }],
      // Tablet landscape (1280×800): wide AND tall enough for the rail.
      ['landscape tablet', 'desktop', {}],
      // Desktop browser window (1440×900, fine pointer).
      ['desktop window', 'desktop', {}],
      // Short FINE-pointer window (desktop split view): the pointer guard
      // keeps it on the wide layout.
      ['short desktop split view', 'desktop', {}]
    ];
  for (const [name, expected, matches] of cases) {
    stubViewportGeometry(matches);
    render(<Probe />);
    expect(screen.getByText(expected), name).toBeTruthy();
    cleanup();
    vi.unstubAllGlobals();
  }
});

it('follows rotation through both compact rules', () => {
  // Landscape phone → portrait phone → tablet-sized: every step changes a
  // DIFFERENT rule, proving both queries drive the layout (and subscribe).
  const { setMatches } = stubViewportGeometry({ [shortCoarseQuery]: true });
  render(<Probe />);
  expect(screen.getByText('mobile')).toBeTruthy();
  // Rotate to portrait: the short rule stops matching, the narrow one starts.
  setMatches(shortCoarseQuery, false);
  setMatches(narrowQuery, true);
  expect(screen.getByText('mobile')).toBeTruthy();
  // Move to a tablet-sized viewport: neither rule matches anymore.
  setMatches(narrowQuery, false);
  expect(screen.getByText('desktop')).toBeTruthy();
});

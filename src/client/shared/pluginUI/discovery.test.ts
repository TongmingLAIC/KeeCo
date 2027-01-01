import { describe, expect, it } from 'vitest';
import { discoverContributions, optionalContribution, uniqueEntries } from './discovery';

describe('shipped client contributions', () => {
  const path = (owner: string) => `../modules/${owner}/client/contributions/session.panels.ts`;
  const discover = (entries: Record<string, unknown>) =>
    discoverContributions<string>('session.panels', entries);
  it('orders nested owners deterministically within each priority', () => {
    expect(
      discover({
        [path('system/b')]: { value: 'b' },
        [path('system/a')]: { value: 'a' },
        [path('z')]: { order: -1, value: 'first' }
      })
    ).toEqual(['first', 'a', 'b']);
    expect(discover({})).toEqual([]);
  });
  it('rejects duplicate owners and malformed declarations', () => {
    expect(() =>
      discover({ [path('x')]: { value: 1 }, ['../' + path('x')]: { value: 2 } })
    ).toThrow(/贡献重复/);
    for (const invalid of [undefined, {}, { value: 1, order: NaN }])
      expect(() => discover({ [path('x')]: invalid })).toThrow(/session.panels.*x/);
    expect(() => discover({ [path('x').replace('panels', 'home')]: { value: 1 } })).toThrow(
      /贡献路径无效/
    );
  });
  it('allows removal and replacement of an exclusive provider without masking conflicts', () => {
    const read = (entries: Record<string, unknown>) =>
      optionalContribution('session.panels', entries);
    expect(read({})).toBeUndefined();
    expect(read({ [path('a')]: { value: 1 } })).toBe(1);
    expect(read({ [path('b')]: { value: 2 } })).toBe(2);
    expect(() => read({ [path('a')]: { value: 1 }, [path('b')]: { value: 2 } })).toThrow(
      /one provider/
    );
    expect(() => read({ [path('a')]: {} })).toThrow(/贡献无效/);
  });
  it('refuses ambiguous keys', () => {
    expect(() =>
      uniqueEntries('events', [
        ['open', 1],
        ['open', 2]
      ])
    ).toThrow(/events.*open/);
  });
});

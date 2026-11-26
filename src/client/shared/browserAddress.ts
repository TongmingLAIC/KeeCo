export const browserSearchEngines = ['Google', 'Bing', 'Baidu', 'DuckDuckGo'] as const;
export type AddressSearchEngine = (typeof browserSearchEngines)[number];

export function browserSearchHome(engine: AddressSearchEngine) {
  return {
    Google: 'https://www.google.com/',
    Bing: 'https://www.bing.com/',
    Baidu: 'https://www.baidu.com/',
    DuckDuckGo: 'https://duckduckgo.com/'
  }[engine];
}

export function browserSearchUrl(query: string, engine: AddressSearchEngine = 'Google') {
  const url = new URL(
    { Google: 'search', Bing: 'search', Baidu: 's', DuckDuckGo: '' }[engine],
    browserSearchHome(engine)
  );
  url.searchParams.set(engine === 'Baidu' ? 'wd' : 'q', query.trim());
  return url.href;
}

/** Saved home addresses must be web URLs, never search text or embedded credentials. */
export function browserHomeAddress(input: string): string | null {
  if (input.length > 2048) return null;
  const target = browserAddressTarget(input);
  if (target?.kind !== 'url') return null;
  const url = parseBrowserUrl(target.url);
  return url && !url.username && !url.password ? url.href : null;
}

export function parseBrowserUrl(address: string): URL | null {
  try {
    return new URL(address);
  } catch {
    return null;
  }
}

/** Resolve an address-bar submission locally. Only the resulting navigation contacts a site. */
export function browserAddressTarget(
  input: string,
  engine: AddressSearchEngine = 'Google'
): { kind: 'url' | 'search'; url: string } | null {
  const text = input.trim();
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) {
    return parseBrowserUrl(text) ? { kind: 'url', url: text } : null;
  }
  if (/^(?:[a-z][a-z\d+.-]*:\/\/|(?:https?|about|blob|data|file|javascript|mailto):)/i.test(text))
    return null;

  const hostAndPath = text.replace(/^\/\//, '');
  const authority = hostAndPath.split(/[/?#]/, 1)[0];
  const candidate = `https://${hostAndPath}`;
  const parsed = authority && !/\s/.test(authority) ? parseBrowserUrl(candidate) : null;
  if (parsed) {
    const { hostname } = parsed;
    if (
      hostname.includes('.') ||
      hostname.startsWith('[') ||
      hostname === 'localhost' ||
      /:\d+$/.test(authority) ||
      text.startsWith('//') ||
      (!/\s/.test(text) && hostAndPath.includes('/'))
    )
      return { kind: 'url', url: candidate };
  }
  return { kind: 'search', url: browserSearchUrl(text, engine) };
}

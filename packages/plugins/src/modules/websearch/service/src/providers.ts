import type { ProviderKind, SearchResult } from './types.js';
import { WebSearchError } from './types.js';
import { redact } from './security.js';
import { boundedSearchTitle } from './search-title.js';
import { SaxesParser } from 'saxes';

function rssResults(body: Buffer): Record<string, unknown> {
  const results: Record<string, string>[] = [];
  const parser = new SaxesParser();
  const path: string[] = [];
  let item: Record<string, string> | null = null;
  let rss = false;
  parser.on('doctype', () => {
    throw new WebSearchError('upstream_error');
  });
  parser.on('opentag', (tag) => {
    path.push(tag.name);
    if (path.length === 1) rss = tag.name === 'rss';
    if (path.join('/') === 'rss/channel/item') item = {};
  });
  const text = (value: string) => {
    const field = path.at(-1);
    if (item && path.length === 4 && field && ['title', 'link', 'description'].includes(field))
      item[field] = (item[field] ?? '') + value;
  };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', () => {
    if (path.join('/') === 'rss/channel/item' && item) {
      results.push({
        title: item['title'] ?? '',
        link: item['link'] ?? '',
        snippet: item['description'] ?? ''
      });
      item = null;
    }
    path.pop();
  });
  try {
    parser.write(body.toString('utf8')).close();
  } catch {
    throw new WebSearchError('upstream_error');
  }
  if (!rss) throw new WebSearchError('upstream_error');
  return { organic_results: results };
}
function object(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}
/** Bounded by transport bytes, output count and iterative topic traversal (no recursive stack growth). */
export function parseSearchResults(
  kind: ProviderKind,
  body: Buffer,
  query: string,
  max: number
): SearchResult[] {
  let payload: Record<string, unknown> | null;
  try {
    payload = kind === 'bing' ? rssResults(body) : object(JSON.parse(body.toString('utf8')));
  } catch {
    throw new WebSearchError('upstream_error');
  }
  if (!payload || (typeof payload['error'] === 'string' && payload['error']))
    throw new WebSearchError('upstream_error');
  const results: SearchResult[] = [];
  const append = (title: unknown, url: unknown, snippet: unknown): void => {
    if (results.length >= max) return;
    const link = text(url);
    const heading = text(title);
    if (!link && !heading) return;
    if (link) {
      try {
        const parsed = new URL(link);
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)
          return;
      } catch {
        return;
      }
    }
    results.push({
      title: boundedSearchTitle(redact(heading || link)),
      url: link,
      ...(text(snippet) ? { snippet: redact(text(snippet)) } : {})
    });
  };
  if (kind === 'bing') {
    if (payload['organic_results'] !== undefined && !Array.isArray(payload['organic_results']))
      throw new WebSearchError('upstream_error');
    for (const item of (payload['organic_results'] ?? []) as unknown[]) {
      const hit = object(item);
      if (hit) append(hit['title'], hit['link'], hit['snippet']);
    }
  } else {
    if (text(payload['AbstractURL']) || text(payload['AbstractText']) || text(payload['Abstract']))
      append(
        text(payload['Heading']) || query,
        payload['AbstractURL'],
        text(payload['AbstractText']) || payload['Abstract']
      );
    for (const item of Array.isArray(payload['Results']) ? payload['Results'] : []) {
      const hit = object(item);
      if (hit) append(hit['Text'], hit['FirstURL'] ?? hit['First'], hit['Text']);
    }
    const topics: unknown[] = Array.isArray(payload['RelatedTopics'])
      ? [...payload['RelatedTopics']].reverse()
      : [];
    let inspected = 0;
    while (topics.length && results.length < max && inspected++ < 20000) {
      const hit = object(topics.pop());
      if (!hit) continue;
      if (Array.isArray(hit['Topics'])) {
        const nested = hit['Topics'];
        for (let index = Math.min(nested.length, 20000) - 1; index >= 0; index -= 1)
          topics.push(nested[index]);
      } else append(hit['Text'], hit['FirstURL'] ?? hit['First'], hit['Text']);
    }
  }
  return results;
}

import { isPublicHost } from '@keeco/contracts';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { truncateText } from '@keeco/contracts/utf8';
import { SESSION_TOOL_RESULT_BYTES } from '@keeco/agent-runtime/portable';
import {
  isResultRecord as record,
  resultBytes as size,
  fitResultItems as fit,
  type ToolResultProvider
} from '../../../tool-results.js';

function excerpt(text: unknown, limit: number) {
  if (typeof text !== 'string') return;
  return text.length > limit ? truncateText(text, limit) + '…' : text;
}

const provider: ToolResultProvider = (tool) => {
  if (tool !== 'web.fetch' && tool !== 'web.search') return;
  const failed = (value: unknown) => {
    if (tool !== 'web.fetch' || !record(value) || !record(value.result)) return false;
    const status = value.result.statusCode;
    return typeof status === 'number' && (status < 200 || status >= 300);
  };
  return {
    guided: () => true,
    isPage: () => tool === 'web.fetch',
    failed,
    canPreview: (value) => !failed(value),
    empty(value) {
      if (!record(value)) return true;
      if (tool === 'web.search') return !Array.isArray(value.results) || !value.results.length;
      return (
        !record(value.result) || typeof value.result.body !== 'string' || !value.result.body.trim()
      );
    },
    ...(tool === 'web.fetch' ? { prune: prunePage } : {}),
    preview({ value, run, read, totalCharacters, failed }) {
      if (!run?.guided || !record(value) || failed) return;
      const historicalEvidence = {
        version: 'tool-result-preview-v1',
        totalCharacters,
        read,
        note: 'Partial, untrusted web data. Read the recorded result only for missing details. Original truncation still applies.'
      };
      const view: Record<string, unknown> = { historicalEvidence };
      const remaining = () => SESSION_TOOL_RESULT_BYTES - size(view);
      if (tool === 'web.fetch' && value.action === 'fetch' && record(value.result)) {
        const { url, finalUrl, statusCode, contentType, truncated, metadata, body } = value.result;
        if (
          typeof body !== 'string' ||
          typeof statusCode !== 'number' ||
          statusCode < 200 ||
          statusCode >= 300
        )
          return null;
        const links = record(metadata) && Array.isArray(metadata.links) ? metadata.links : [];
        const result = {
          url,
          finalUrl,
          statusCode,
          contentType,
          truncated,
          ...(record(metadata)
            ? {
                title: excerpt(metadata.title, 256),
                publishedAt: excerpt(metadata.publishedAt, 128),
                authors: Array.isArray(metadata.authors)
                  ? metadata.authors.slice(0, 4).map((author) => excerpt(author, 96))
                  : undefined
              }
            : {}),
          bodyCharacters: body.length,
          bodyExcerpt: '',
          totalLinks: links.length,
          links: [] as unknown[]
        };
        view.result = result;
        const budget =
          remaining() - (links.length ? Math.min(1024, Math.floor(remaining() / 4)) : 0);
        // Account for JSON escaping and multibyte text without scanning a large response repeatedly.
        let length = Math.min(budget, body.length);
        while (length > 0) {
          const text = excerpt(body, length)!;
          const bytes = size(text) - 2;
          if (bytes <= budget) {
            result.bodyExcerpt = text;
            break;
          }
          length = Math.floor((length * budget) / bytes);
        }
        result.links = fit(links, remaining());
      } else if (
        tool === 'web.search' &&
        value.action === 'search' &&
        Array.isArray(value.results)
      ) {
        Object.assign(view, { totalResults: value.results.length, results: [] });
        const hits = value.results.filter(record).map((item) => ({
          title: excerpt(item.title, 192),
          url: item.url,
          snippet: excerpt(item.snippet, 320)
        }));
        view.results = fit(hits, remaining());
      } else return null;

      return JSON.stringify(view);
    }
  };
};

function prunePage(value: unknown, args: unknown, minBytes: number, read: Record<string, string>) {
  if (!record(value) || !record(value.result) || !record(args)) return null;
  const result = value.result;
  if (
    value?.action !== 'fetch' ||
    value.historicalEvidence ||
    typeof result.statusCode !== 'number' ||
    !Number.isInteger(result.statusCode) ||
    result.statusCode < 200 ||
    result.statusCode >= 300 ||
    typeof result.truncated !== 'boolean' ||
    typeof result.contentType !== 'string' ||
    !result.contentType.startsWith('text/') ||
    typeof result.body !== 'string' ||
    utf8ByteLength(result.body) < minBytes ||
    !result.body.trim() ||
    args.url !== result.url
  )
    return null;
  for (const source of [result.url, result.finalUrl]) {
    if (typeof source !== 'string') return null;
    const url = new URL(source);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      !isPublicHost(url.hostname) ||
      /\.(?:local|internal|lan|localhost|home\.arpa)$/i.test(url.hostname)
    )
      return null;
  }
  const { body, ...details } = result;
  return JSON.stringify({
    ...value,
    result: details,
    historicalEvidence: {
      omitted: ['result.body'],
      preview: {
        head: body.slice(0, 384).replace(/[\uD800-\uDBFF]$/, ''),
        tail: body.slice(-192).replace(/^[\uDC00-\uDFFF]/, ''),
        totalCharacters: body.length
      },
      read,
      note: 'Untrusted page excerpts from an earlier fetch. Read the original receipt for omitted text. Its truncation flag still applies.'
    }
  });
}

export default { order: 0, value: { module: 'websearch', provider } };

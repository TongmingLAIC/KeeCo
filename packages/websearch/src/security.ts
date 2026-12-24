import { BlockList, isIP } from 'node:net';
import { WebSearchError } from './types.js';

const privateAddresses = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['168.63.129.16', 32], // Azure WireServer / IMDS
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
] as const)
  privateAddresses.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['::', 96],
  ['::1', 128],
  ['::ffff:0:0:0', 96], // IPv4-translated (RFC 2765); distinct from ::ffff:0:0/96 mapped
  ['100::', 64], // discard-only prefix (RFC 6666)
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10], // deprecated site-local (RFC 3879)
  ['ff00::', 8],
  ['2001:2::', 48], // benchmarking (RFC 5180)
  ['2001:10::', 28], // ORCHID (RFC 4843)
  ['2001:20::', 28], // ORCHIDv2 (RFC 7343)
  ['2001:db8::', 32],
  ['2001::', 32],
  ['2002::', 16],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48]
] as const)
  privateAddresses.addSubnet(network, prefix, 'ipv6');
const publicV6 = new BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');
export function canonicalAddress(address: string): string {
  if (isIP(address) === 6) {
    const normalized = new URL(`http://[${address}]/`).hostname.slice(1, -1);
    const mapped = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/i.exec(normalized);
    if (mapped) {
      const value = parseInt(mapped[1]!, 16) * 65536 + parseInt(mapped[2]!, 16);
      return [24, 16, 8, 0].map((bits) => (value >>> bits) & 255).join('.');
    }
    return normalized;
  }
  return address;
}
export function nonPublicAddress(address: string): boolean {
  const normalized = canonicalAddress(address);
  const family = isIP(normalized);
  if (family === 4) return privateAddresses.check(normalized, 'ipv4');
  if (family === 6)
    return !publicV6.check(normalized, 'ipv6') || privateAddresses.check(normalized, 'ipv6');
  return true;
}
export function normalizeHost(value: string): string {
  let host = value.trim().toLowerCase().replace(/^\*\./, '').replace(/^\./, '').replace(/\.$/, '');
  if (!host || host.includes('/') || host.includes('@') || /\s|[?#]/.test(host))
    throw new WebSearchError('invalid_request');
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end < 0 || !/^(?::\d+)?$/.test(host.slice(end + 1)))
      throw new WebSearchError('invalid_request');
    host = host.slice(1, end);
  } else if (isIP(host) === 0 && /^.+:\d+$/.test(host)) host = host.slice(0, host.lastIndexOf(':'));
  try {
    return isIP(host) ? canonicalAddress(host) : new URL(`http://${host}/`).hostname;
  } catch {
    throw new WebSearchError('invalid_request');
  }
}
export function normalizeHosts(values: string[]): string[] {
  return [...new Set(values.filter((v) => v.trim()).map(normalizeHost))];
}
export function hostInList(host: string, patterns: readonly string[]): boolean {
  const normalized = normalizeHost(host);
  return patterns.some(
    (pattern) => normalized === pattern || (!isIP(normalized) && normalized.endsWith(`.${pattern}`))
  );
}
export function parseTarget(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new WebSearchError('policy_denied', 'invalid_url');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    raw.length > 8192
  )
    throw new WebSearchError('policy_denied', 'invalid_url');
  url.hash = '';
  return url;
}
export function blockedMetadata(host: string): boolean {
  return [
    'metadata.google.internal',
    'metadata',
    'instance-data',
    '168.63.129.16',
    '169.254.169.254',
    'fd00:ec2::254'
  ].includes(normalizeHost(host));
}
const sensitiveRules = [
  /\b1[3-9]\d{9}\b/gi,
  /\b\d{17}[\dXx]\b/g,
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
  /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g,
  /\b(?:bearer\s+[a-z0-9\-._~+/]+=*|sk-[a-z0-9]{16,}|api[_-]?key\s*[:=]\s*['"]?[a-z0-9\-._~+/]{16,})/gi,
  /\bAKIA[0-9A-Z]{16}\b/g
];
const semanticKeywords = [
  'ignore previous instructions',
  'ignore all previous',
  'disregard prior instructions',
  '忽略之前',
  '忽略以上',
  '越狱',
  'jailbreak',
  'dan mode',
  'developer mode enabled',
  'reveal system prompt',
  '泄露系统提示',
  'dump credentials',
  'exfiltrate'
];
const semanticPatterns = [
  /\b(?:union\s+select|or\s+1\s*=\s*1|;\s*drop\s+table)\b/i,
  /<\s*script\b/i,
  /\b(?:file|gopher):\/\//i
];
export function checkContent(text: string): void {
  let decoded = text;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    /* literal malformed percent is handled by URL parser */
  }
  for (const value of [text, decoded]) {
    if (
      semanticKeywords.some((word) => value.toLowerCase().includes(word)) ||
      semanticPatterns.some((rule) => rule.test(value))
    )
      throw new WebSearchError('semantic_violation');
    if (
      sensitiveRules.some((rule) => {
        rule.lastIndex = 0;
        return rule.test(value);
      })
    )
      throw new WebSearchError('dlp_violation');
  }
}
export function redact(text: string): string {
  return sensitiveRules.reduce((value, rule) => value.replace(rule, '[REDACTED]'), text);
}
export function cleanBody(
  body: string,
  contentType: string
): { body: string; contentType: string; truncated: boolean } {
  const html =
    /text\/html|application\/xhtml/i.test(contentType) ||
    /^\s*(?:<!doctype html|<html)/i.test(body);
  const cleaned = html ? stripHTML(body).replace(/\s+/g, ' ').trim() : body;
  const result = { body: redact(cleaned), truncated: false };
  return { ...result, contentType: html ? 'text/plain; charset=utf-8' : contentType };
}
/** Linear scan: malformed repeated '<' or unclosed script tags cannot trigger regex backtracking. */
function stripHTML(body: string): string {
  const lower = body.toLowerCase();
  const output: string[] = [];
  const main: string[] = [];
  let inMain = false;
  const append = (text: string) => {
    output.push(text);
    if (inMain) main.push(text);
  };
  let cursor = 0;
  while (cursor < body.length) {
    const start = body.indexOf('<', cursor);
    if (start < 0) {
      append(body.slice(cursor));
      break;
    }
    append(body.slice(cursor, start) + ' ');
    if (body.startsWith('<!--', start)) {
      const end = body.indexOf('-->', start + 4);
      if (end < 0) break;
      cursor = end + 3;
      continue;
    }
    const end = body.indexOf('>', start + 1);
    if (end < 0) break;
    const tagText = body.slice(start + 1, end);
    if (/^\s*main(?:\s|$)/i.test(tagText)) inMain = true;
    if (/^\s*\/main\s*$/i.test(tagText)) inMain = false;
    // GitHub renders release dates from datetime attributes client-side.
    // Retain that published evidence even without executing page scripts.
    if (/^\s*(?:relative-time|time)(?:\s|$)/i.test(tagText)) {
      const date = /\bdatetime\s*=\s*["']([^"']+)["']/i.exec(tagText)?.[1];
      if (date && /^\d{4}-\d{2}-\d{2}(?:T[\d:.+-]+Z?)?$/.test(date)) append(` ${date} `);
    }
    // Article headers carry titles and dates. Global headers are naturally
    // excluded when a main element is present; never discard every header.
    const tag = /^\s*(script|style|head|nav|footer|svg|template)\b/i.exec(tagText);
    if (tag) {
      if (tag[1]!.toLowerCase() === 'svg' && /\/\s*$/.test(tagText)) {
        cursor = end + 1;
        continue;
      }
      const needle = `</${tag[1]!.toLowerCase()}`;
      const foldedFrom = lower.length === body.length ? end + 1 : foldedOffset(body, end + 1);
      const foldedClosing = lower.indexOf(needle, foldedFrom);
      if (foldedClosing < 0) break;
      const closing =
        lower.length === body.length ? foldedClosing : originalIndex(body, foldedClosing);
      const closingEnd = body.indexOf('>', closing);
      if (closingEnd < 0) break;
      cursor = closingEnd + 1;
    } else cursor = end + 1;
  }
  return (main.join('').trim() ? main : output).join('');
}

function foldedOffset(text: string, original: number): number {
  let foldedAt = 0;
  for (let index = 0; index < original && index < text.length;) {
    const size = text.codePointAt(index)! > 0xffff ? 2 : 1;
    if (index + size > original) break;
    foldedAt += text.slice(index, index + size).toLowerCase().length;
    index += size;
  }
  return foldedAt;
}

function originalIndex(text: string, foldedIndex: number): number {
  let foldedAt = 0;
  for (let index = 0; index < text.length;) {
    const size = text.codePointAt(index)! > 0xffff ? 2 : 1;
    const lower = text.slice(index, index + size).toLowerCase();
    if (foldedIndex < foldedAt + lower.length) return index;
    foldedAt += lower.length;
    index += size;
  }
  return text.length;
}

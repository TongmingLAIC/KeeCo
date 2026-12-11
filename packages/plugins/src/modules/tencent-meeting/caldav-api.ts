import { DOMParser, type Element } from '@xmldom/xmldom';
import { ConnectorInvokeError } from '@keeco/connections';
import { z } from 'zod';

export const caldavProviders = {
  'tencent-meeting': { label: '腾讯会议', origin: 'https://cal.meeting.tencent.com' }
} as const;
export type CaldavProvider = keyof typeof caldavProviders;
export const caldavLogin = z
  .object({
    username: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .regex(/^[^:\r\n\0]+$/),
    password: z
      .string()
      .min(1)
      .max(1024)
      .regex(/^[^\r\n\0]+$/)
  })
  .strict();
export const caldavCredential = caldavLogin.extend({ principal: z.string().min(1).max(1024) });
export type CaldavLogin = z.infer<typeof caldavLogin>;
export type CaldavCredential = z.infer<typeof caldavCredential>;
const DAV = 'DAV:',
  CAL = 'urn:ietf:params:xml:ns:caldav';
const children = (node: Element, ns: string, name: string) =>
  Array.from(node.childNodes).filter(
    (n): n is Element =>
      n.nodeType === 1 && (n as Element).namespaceURI === ns && (n as Element).localName === name
  );
function one(node: Element, ns: string, name: string) {
  const result = children(node, ns, name);
  if (result.length > 1) throw new Error('Duplicate DAV property');
  return result[0];
}
function text(node?: Element) {
  return node?.textContent?.trim() ?? '';
}
const propfind = (properties: string) => `<?xml version="1.0" encoding="UTF-8"?>
<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop>${properties}</D:prop></D:propfind>`;

function onDavXmlDiagnostic(level: string, message: string): void {
  if (level === 'warning' && message.includes('deprecated')) return;
  throw new Error('Invalid DAV XML');
}

/** Namespace-aware, bounded XML; upstream text and parser diagnostics never escape to logs/UI. */
function multistatus(xml: string) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml) || (xml.match(/</g)?.length ?? 0) > 60000)
    throw new Error('Invalid DAV XML');
  // Bound nesting before constructing a DOM. CDATA holds iCalendar text, never XML elements.
  let depth = 0;
  for (const match of xml
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
    .matchAll(/<\/?[A-Za-z_][^>]*>/g)) {
    if (match[0].startsWith('</')) depth--;
    else if (!match[0].endsWith('/>')) depth++;
    if (depth < 0 || depth > 32) throw new Error('Invalid DAV depth');
  }
  const root = new DOMParser({
    onError: onDavXmlDiagnostic,
    errorHandler: onDavXmlDiagnostic
  }).parseFromString(xml, 'application/xml').documentElement;
  if (!root || root.namespaceURI !== DAV || root.localName !== 'multistatus')
    throw new Error('Invalid DAV response');
  const rows = children(root, DAV, 'response');
  if (rows.length > 5000 || one(root, DAV, 'error')) throw new Error('Incomplete DAV response');
  return rows.map((row) => {
    if (one(row, DAV, 'status') || one(row, DAV, 'error')) throw new Error('Failed DAV resource');
    const href = text(one(row, DAV, 'href'));
    if (!href) throw new Error('Missing DAV resource');
    const props: Element[] = [];
    for (const part of children(row, DAV, 'propstat')) {
      const status = text(one(part, DAV, 'status'));
      if (/^HTTP\/\d(?:\.\d)? 404(?: |$)/.test(status)) continue; // Optional properties absent.
      if (!/^HTTP\/\d(?:\.\d)? 200(?: |$)/.test(status)) throw new Error('Failed DAV property');
      const prop = one(part, DAV, 'prop');
      if (!prop) throw new Error('Missing DAV property');
      props.push(prop);
    }
    return {
      href,
      get(ns: string, name: string) {
        const found = props.flatMap((prop) => children(prop, ns, name));
        if (found.length > 1) throw new Error('Duplicate DAV property');
        return found[0];
      }
    };
  });
}
export function createCaldavApi(provider: CaldavProvider, fetchImpl: typeof fetch = fetch) {
  const { origin, label } = caldavProviders[provider];
  const failure = () =>
    new ConnectorInvokeError('caldav_read_failed', `${label}日历读取失败，请检查同步授权后重试`);
  function urlFor(href: string, base = `${origin}/`) {
    if (!href || href.length > 1024 || /[\s\\\0]/.test(href)) throw failure();
    const url = new URL(href, base);
    if (
      url.origin !== origin ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      /%(?:2f|5c|00)/i.test(url.pathname)
    )
      throw failure();
    return url.toString();
  }
  async function request(
    login: CaldavLogin,
    href: string,
    method: 'PROPFIND' | 'REPORT',
    body: string,
    depth: '0' | '1',
    signal?: AbortSignal,
    revalidate?: () => Promise<void>
  ) {
    let url = urlFor(href);
    const seen = new Set<string>();
    for (let redirects = 0; redirects < 4; redirects++) {
      if (seen.has(url)) throw failure();
      seen.add(url);
      await revalidate?.();
      const response = await fetchImpl(url, {
        method,
        redirect: 'manual',
        headers: {
          authorization: `Basic ${Buffer.from(`${login.username}:${login.password}`, 'utf8').toString('base64')}`,
          'content-type': 'application/xml; charset=utf-8',
          accept: 'application/xml, text/xml',
          depth
        },
        body,
        signal: AbortSignal.any([AbortSignal.timeout(15000), ...(signal ? [signal] : [])])
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        // Credentials never cross origins, including discovery and server-supplied links.
        url = urlFor(response.headers.get('location') ?? '', url);
        continue;
      }
      if (response.status === 401) {
        await response.body?.cancel();
        throw new ConnectorInvokeError(
          'caldav_unauthorized',
          `${label}日历授权已失效，请更新同步密码`,
          true,
          true
        );
      }
      if (response.status !== 207 || !response.body) {
        await response.body?.cancel();
        throw failure();
      }
      const reader = response.body.getReader(),
        chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          size += next.value.byteLength;
          if (size > 8 * 1024 * 1024) throw failure();
          chunks.push(next.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      return {
        url,
        rows: multistatus(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
      };
    }
    throw failure();
  }
  async function guarded<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (cause) {
      if (cause instanceof ConnectorInvokeError) throw cause;
      throw failure();
    }
  }
  async function discover(
    login: CaldavLogin,
    signal?: AbortSignal,
    revalidate?: () => Promise<void>
  ) {
    signal = AbortSignal.any([AbortSignal.timeout(60000), ...(signal ? [signal] : [])]);
    return guarded(async () => {
      const root = await request(
        login,
        '/.well-known/caldav',
        'PROPFIND',
        propfind('<D:current-user-principal/>'),
        '0',
        signal,
        revalidate
      );
      const current = root.rows.find((row) => urlFor(row.href, root.url) === root.url);
      const principalNode = current?.get(DAV, 'current-user-principal');
      if (!principalNode) throw failure();
      const principal = urlFor(text(one(principalNode, DAV, 'href')), root.url);
      const details = await request(
        login,
        principal,
        'PROPFIND',
        propfind('<C:calendar-home-set/>'),
        '0',
        signal,
        revalidate
      );
      const owner = details.rows.find((row) => urlFor(row.href, details.url) === principal);
      const homeSet = owner?.get(CAL, 'calendar-home-set');
      if (!homeSet) throw failure();
      const homes = children(homeSet, DAV, 'href').map((node) => urlFor(text(node), details.url));
      if (!homes.length || homes.length > 16 || new Set(homes).size !== homes.length)
        throw failure();
      return { principal, homes };
    });
  }
  async function calendars(
    login: CaldavLogin,
    expectedPrincipal?: string,
    signal?: AbortSignal,
    revalidate?: () => Promise<void>
  ) {
    signal = AbortSignal.any([AbortSignal.timeout(60000), ...(signal ? [signal] : [])]);
    return guarded(async () => {
      const { principal, homes } = await discover(login, signal, revalidate);
      if (expectedPrincipal && principal !== expectedPrincipal) throw failure();
      const calendars: { id: string; title: string }[] = [];
      const seen = new Set<string>();
      for (const home of homes) {
        const result = await request(
          login,
          home,
          'PROPFIND',
          propfind('<D:resourcetype/><D:displayname/><C:supported-calendar-component-set/>'),
          '1',
          signal,
          revalidate
        );
        for (const row of result.rows) {
          const resource = row.get(DAV, 'resourcetype');
          if (!resource || !one(resource, CAL, 'calendar')) continue;
          const types = row.get(CAL, 'supported-calendar-component-set');
          if (
            types &&
            !children(types, CAL, 'comp').some((node) => node.getAttribute('name') === 'VEVENT')
          )
            continue;
          const id = urlFor(row.href, result.url);
          if (seen.has(id)) throw failure();
          seen.add(id);
          calendars.push({
            id,
            title: text(row.get(DAV, 'displayname')).slice(0, 500) || `${label}日历`
          });
          if (calendars.length > 128) throw failure();
        }
      }
      return { principal, calendars };
    });
  }
  async function read(
    credential: CaldavCredential,
    calendarId: string,
    from: string,
    to: string,
    signal?: AbortSignal,
    revalidate?: () => Promise<void>
  ) {
    signal = AbortSignal.any([AbortSignal.timeout(60000), ...(signal ? [signal] : [])]);
    return guarded(async () => {
      z.object({ from: z.iso.datetime(), to: z.iso.datetime() })
        .refine(
          (value) =>
            Date.parse(value.to) > Date.parse(value.from) &&
            Date.parse(value.to) - Date.parse(value.from) <= 31 * 86400000
        )
        .parse({ from, to });
      const id = urlFor(calendarId);
      const available = await calendars(credential, credential.principal, signal, revalidate);
      if (!available.calendars.some((item) => item.id === id)) throw failure();
      const start = from.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z'),
        end = to.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
      const result = await request(
        credential,
        id,
        'REPORT',
        `<?xml version="1.0" encoding="UTF-8"?><C:calendar-query xmlns:D="DAV:" xmlns:C="${CAL}">
        <D:prop><C:calendar-data><C:expand start="${start}" end="${end}"/></C:calendar-data></D:prop>
        <C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"><C:time-range start="${start}" end="${end}"/></C:comp-filter></C:comp-filter></C:filter>
        </C:calendar-query>`,
        '1',
        signal,
        revalidate
      );
      const seen = new Set<string>();
      return result.rows.map((row) => {
        const href = urlFor(row.href, result.url);
        if (!href.startsWith(id.endsWith('/') ? id : `${id}/`) || seen.has(href)) throw failure();
        seen.add(href);
        const data = row.get(CAL, 'calendar-data');
        if (!data || !data.textContent) throw failure();
        return data.textContent;
      });
    });
  }
  return { discover, calendars, read };
}
export type CaldavApi = ReturnType<typeof createCaldavApi>;

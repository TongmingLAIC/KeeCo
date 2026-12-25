import { z } from 'zod';

/** Explicit published consent. Prefixes end in / and never imply other hosts. */
export const researchSourceSchema = z
  .strictObject({
    url: z.string().url().max(4000),
    scope: z.enum(['page', 'prefix'])
  })
  .superRefine((source, ctx) => {
    const url = URL.parse(source.url);
    if (!url) return; // The URL validator already reports this as an input issue.
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hash ||
      (source.scope === 'prefix' && (!url.pathname.endsWith('/') || url.search))
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Use an HTTP(S) page or a directory ending in /, without credentials or fragments.'
      });
  });
export const agentResearchSchema = z.strictObject({
  sources: z.array(researchSourceSchema).max(20),
  htmlReports: z.boolean()
});
export type AgentResearch = z.infer<typeof agentResearchSchema>;

export function researchAllows(sources: AgentResearch['sources'], target: string): boolean {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return false;
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return false;
  url.hash = '';
  // Encoded separators/dot segments must not escape the approved directory.
  if (/%(?:2f|5c|2e|25)/i.test(url.pathname) || url.pathname.includes('\\')) return false;
  return sources.some((source) => {
    const base = new URL(source.url);
    return source.scope === 'page'
      ? url.href === base.href
      : url.origin === base.origin && url.pathname.startsWith(base.pathname);
  });
}

const fetchCapability = 'research.fetch';
const reportCapability = 'report.html';

export function isResearchCapability(id: string): boolean {
  return id === fetchCapability || id === reportCapability;
}

export function researchCapabilities(policy?: AgentResearch): string[] {
  return policy
    ? [
        ...(policy.sources.length ? [fetchCapability] : []),
        ...(policy.htmlReports ? [reportCapability] : [])
      ]
    : [];
}

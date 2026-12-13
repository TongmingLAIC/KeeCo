import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

export function registerDocumentationRedirects(
  app: FastifyInstance,
  siteOrigin = 'https://keeco.ac.cn'
): void {
  const origin = new URL(siteOrigin);
  if (
    !['http:', 'https:'].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    origin.pathname !== '/'
  ) {
    throw new Error('The documentation site must be an HTTP(S) origin.');
  }

  const forward = (request: FastifyRequest, reply: FastifyReply) => {
    // The separate documentation origin receives the document path only.
    const pathname = request.url.split(/[?#]/, 1)[0]!;
    const target = new URL(pathname === '/docs' ? '/docs/' : pathname, origin);
    if (
      target.origin !== origin.origin ||
      !target.pathname.startsWith('/docs/') ||
      /%2f|%5c/i.test(target.pathname)
    )
      return reply.callNotFound();
    return reply
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer')
      .redirect(target.href, 302);
  };
  app.get('/docs', forward);
  app.get('/docs/*', forward);
}

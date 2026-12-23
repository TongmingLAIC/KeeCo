/** Best-effort metadata, never a claim that a publisher's statement is verified. */
export function pageMetadata(html: string, baseUrl: string) {
  const decode = (text: string) =>
    text.replace(
      /&(?:amp|quot|apos|lt|gt|#39|#x27);/gi,
      (entity) =>
        ({
          '&amp;': '&',
          '&quot;': '"',
          '&apos;': "'",
          '&lt;': '<',
          '&gt;': '>',
          '&#39;': "'",
          '&#x27;': "'"
        })[entity.toLowerCase()] ?? entity
    );
  const attributes = (tag: string) => {
    const found: Record<string, string> = {};
    for (const match of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g))
      found[match[1]!.toLowerCase()] = decode(match[2] ?? match[3] ?? match[4] ?? '');
    return found;
  };
  let title: string | null = null,
    publishedAt: string | null = null;
  const authors: string[] = [];
  const links: { url: string; title: string }[] = [];
  for (const match of html.matchAll(/<meta\b[^>]{0,8192}>/gi)) {
    const attr = attributes(match[0]),
      key = (attr.name ?? attr.property ?? '').toLowerCase(),
      value = attr.content?.trim();
    if (!value) continue;
    if (['citation_title', 'og:title', 'twitter:title'].includes(key) && !title) title = value;
    if (['citation_author', 'author', 'article:author'].includes(key) && authors.length < 40)
      authors.push(value);
    if (
      ['citation_publication_date', 'article:published_time', 'date', 'dc.date'].includes(key) &&
      !publishedAt
    )
      publishedAt = value;
  }
  title ??=
    decode(/<title\b[^>]*>([^<]{0,2000})<\/title\s*>/i.exec(html)?.[1]?.trim() ?? '') || null;
  for (const match of html.matchAll(/<a\b([^>]{0,8192})>([\s\S]{0,4000}?)<\/a\s*>/gi)) {
    const href = attributes(match[1]!).href;
    if (!href) continue;
    try {
      const url = new URL(href, baseUrl);
      url.hash = '';
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue;
      if (!links.some((link) => link.url === url.href))
        links.push({
          url: url.href,
          title: decode(
            match[2]!
              .replace(/<[^>]*>/g, ' ')
              .replace(/\s+/g, ' ')
              .trim()
          ).slice(0, 500)
        });
    } catch {
      /* malformed/unusable link */
    }
    if (links.length === 100) break;
  }
  return { title, authors, publishedAt, links };
}

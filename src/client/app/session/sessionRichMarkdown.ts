import { isFileImage } from './sessionImageSources';
import type { Element, Root, RootContent, Text } from 'hast';
import { attachmentLinkId } from './SessionMedia';
import { catalogSetupLocation } from './catalogRequests';

const bareCatalogPath =
  /((?<![\w./:@?=#%&+\\-])\/market\/[a-z]+\?[\w%+./:@=&~-]+(?<!\.)(?=$|[\s,.;!?"'’”>)\]，。；：！？、）】」》]))/g;

function catalogText(value: string): (Text | Element)[] {
  return value.split(bareCatalogPath).map((part, index) => {
    const text: Text = { type: 'text', value: part };
    return index % 2 && catalogSetupLocation(part)
      ? { type: 'element', tagName: 'a', properties: { href: part }, children: [text] }
      : text;
  });
}

export function paragraphImages(node?: Element) {
  if (!node || node.tagName !== 'p') return [];
  const content = node.children.filter(
    (child) =>
      !(child.type === 'text' && !child.value.trim()) &&
      !(child.type === 'element' && child.tagName === 'br')
  );
  const photos = content.flatMap((child) => {
    if (child.type !== 'element' || child.tagName !== 'img') return [];
    const src = child.properties.src;
    return typeof src === 'string' &&
      (attachmentLinkId(src) || isFileImage(src) || /^https?:\/\//i.test(src))
      ? [{ src, caption: String(child.properties.alt ?? '') }]
      : [];
  });
  return photos.length === content.length ? photos : [];
}

export function articleLink(node?: Element) {
  if (node?.tagName !== 'a' || node.children.some((child) => child.type !== 'text')) return;
  const href = node.properties.href;
  if (typeof href !== 'string' || !/^https?:\/\//i.test(href)) return;
  try {
    const url = new URL(href);
    if (url.username || url.password) return;
  } catch {
    return;
  }
  const title = (node.children as Text[]).map((child) => child.value).join('');
  return title ? { href, title } : undefined;
}

export function sourceEntry(node?: Element) {
  if (node?.tagName !== 'li') return;
  const blocks = node.children.filter((child) => child.type !== 'text' || child.value.trim());
  const paragraph = blocks.length === 1 ? blocks[0] : undefined;
  const content =
    paragraph?.type === 'element' && paragraph.tagName === 'p' ? paragraph.children : node.children;
  if (content.length !== 2) return;
  const [prefix, anchor] = content;
  if (prefix?.type !== 'text' || anchor?.type !== 'element') return;
  const meta = /^([^·\n]+) · (\d{4}-\d{2}-\d{2}) · (.+) · $/.exec(prefix.value);
  const link = articleLink(anchor);
  return meta && link ? { ...link, key: meta[1]!, date: meta[2]!, publisher: meta[3]! } : undefined;
}

/** Match citations by both label and destination. Only image-only paragraphs can be joined. */
export function rehypeSessionMedia() {
  return (tree: Root) => {
    const sources = new Map<string, NonNullable<ReturnType<typeof sourceEntry>>>();
    const links: Element[] = [];
    function visit(parent: Root | Element, inLinkOrCode = false) {
      let group: Element | undefined;
      const children = [];
      for (const child of parent.children) {
        if (child.type === 'element') {
          if (child.tagName === 'a') links.push(child);
          const source = sourceEntry(child);
          if (source) sources.set(JSON.stringify([source.key, source.href]), source);
          if (child.tagName === 'code' && !inLinkOrCode) child.properties.dataInlineCode = true;
          visit(child, inLinkOrCode || ['a', 'pre', 'code'].includes(child.tagName));
          if (paragraphImages(child).length) {
            if (group) {
              group.children.push(...child.children);
              continue;
            }
            group = child;
          } else group = undefined;
        } else if (child.type !== 'text' || child.value.trim()) {
          group = undefined;
          if (!inLinkOrCode && child.type === 'text' && child.value.includes('/market/')) {
            children.push(...catalogText(child.value));
            continue;
          }
        }
        children.push(child);
      }
      parent.children = children as RootContent[];
    }
    visit(tree);
    for (const node of links) {
      const link = articleLink(node);
      if (!link) continue;
      const source = sources.get(JSON.stringify([link.title, link.href]));
      if (source) {
        node.properties.dataSourceTitle = source.title;
        node.properties.dataSourceMeta = source.date + ' · ' + source.publisher;
      }
    }
  };
}

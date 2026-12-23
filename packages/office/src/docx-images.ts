import { packagePath as posix } from './package-path.js';
import {
  attr,
  directChildren,
  parseXml,
  walkElements,
  OfficeError,
  type XmlElement
} from '@keeco/office-kernel';
import { OoxmlPackage } from './ooxml-package.js';
import { activeAlternateBranch } from './docx-alternate.js';
import { validateImage } from './image-platform.js';
import { editableWordImage } from './docx-image-edit.js';

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const WORD_DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const VML = 'urn:schemas-microsoft-com:vml';
const MARKUP_COMPAT = 'http://schemas.openxmlformats.org/markup-compatibility/2006';

export interface WordImageView {
  imageId: string;
  imageIndex: number;
  editable: boolean;
  textOffset: number;
  alt: string;
  widthPt?: number | undefined;
  heightPt?: number | undefined;
  placement: 'inline' | 'floating';
  previewable: boolean;
  reason?: 'external' | 'unsupported' | 'missing';
}

function dimension(value: string | undefined): number | undefined {
  const points = Number(value) / 12700;
  return Number.isFinite(points) && points > 0 && points < 10000 ? points : undefined;
}
function resolveTarget(raw: string): string | undefined {
  try {
    const path = decodeURIComponent(raw);
    if (
      !path ||
      path.includes('\\') ||
      // eslint-disable-next-line no-control-regex -- OPC paths cannot contain control characters.
      /[\u0000-\u001f]/u.test(path) ||
      /^[a-z][a-z0-9+.-]*:/i.test(path) ||
      path.startsWith('//')
    )
      return;
    const resolved = posix.normalize(
      path.startsWith('/') ? path.slice(1) : posix.join('word', path)
    );
    if (resolved === '..' || resolved.startsWith('../')) return;
    return resolved;
  } catch {
    return;
  }
}

/** Only internal OPC image relationships. No URL is returned or fetched. */
export class WordImageReader {
  private readonly relations = new Map<string, { path: string | undefined; external: boolean }>();
  constructor(private readonly archive: OoxmlPackage) {
    if (!archive.has('word/_rels/document.xml.rels')) return;
    const root = parseXml(archive.part('word/_rels/document.xml.rels'));
    for (const relation of directChildren(root, PACKAGE_REL, 'Relationship')) {
      const id = attr(relation, 'Id') ?? '';
      if (!id || id.length > 256 || !(attr(relation, 'Type') ?? '').endsWith('/image')) continue;
      if (this.relations.has(id))
        throw new OfficeError('packageInvalid', 'Duplicate Word image relationship.');
      const external = attr(relation, 'TargetMode') === 'External';
      this.relations.set(id, {
        external,
        path: external ? undefined : resolveTarget(attr(relation, 'Target') ?? '')
      });
    }
  }

  /** `scopes` must be built from the document root: a `mc:Choice/@Requires`
   * prefix is usually declared on `<w:document>`, not on the paragraph. */
  inspect(
    paragraph: XmlElement,
    scopes?: WeakMap<XmlElement, Map<string, string>>
  ): WordImageView[] {
    const images: WordImageView[] = [];
    let offset = 0;
    let pictureIndex = 0;
    // Same branch rule as text extraction: the first Choice whose Requires this
    // reader supports, else the Fallback. Sharing it keeps text offsets and image
    // discovery over the same content.
    const activeBranch = (node: XmlElement): XmlElement | undefined =>
      activeAlternateBranch(node, scopes ?? new Map());
    const walkActive = (root: XmlElement, callback: (item: XmlElement) => void) => {
      if (root.ns === MARKUP_COMPAT && root.localName === 'AlternateContent') {
        const selected = activeBranch(root);
        if (selected) walkActive(selected, callback);
        return;
      }
      callback(root);
      for (const item of root.children) if (item.kind === 'element') walkActive(item, callback);
    };
    const countText = (root: XmlElement): number => {
      if (root.ns === MARKUP_COMPAT && root.localName === 'AlternateContent') {
        const selected = activeBranch(root);
        return selected ? countText(selected) : 0;
      }
      // A text box's content is a nested story, not body text; it must not
      // advance the paragraph's image text offsets. Mirrors `wordText`.
      if (root.ns === WORD && root.localName === 'txbxContent') return 0;
      if (root.ns === WORD && ['t', 'tab', 'br', 'cr'].includes(root.localName)) {
        if (root.localName !== 't') return 1;
        let text = '';
        walkElements(root, (item) => {
          for (const part of item.children) if (part.kind === 'text') text += part.text;
        });
        return [...text].length;
      }
      let total = 0;
      for (const item of root.children) if (item.kind === 'element') total += countText(item);
      return total;
    };
    const visit = (node: XmlElement) => {
      if (node.ns === MARKUP_COMPAT && node.localName === 'AlternateContent') {
        const selected = activeBranch(node);
        if (selected) visit(selected);
        return;
      }
      if (node.ns === WORD && node.localName === 'txbxContent') return;
      if (node.ns === WORD && ['t', 'tab', 'br', 'cr'].includes(node.localName)) {
        if (node.localName === 't') {
          let text = '';
          walkElements(node, (item) => {
            for (const part of item.children) if (part.kind === 'text') text += part.text;
          });
          offset += [...text].length;
        } else offset += 1;
        return;
      }
      if (node.ns === WORD && ['drawing', 'pict'].includes(node.localName)) {
        const imageIndex = pictureIndex++;
        let widthPt: number | undefined, heightPt: number | undefined;
        let alt = '',
          placement: 'inline' | 'floating' = 'inline';
        const embedded: string[] = [];
        let linked = false;
        walkActive(node, (item) => {
          if (item.ns === WORD_DRAWING && item.localName === 'extent') {
            widthPt = dimension(attr(item, 'cx'));
            heightPt = dimension(attr(item, 'cy'));
          }
          if (item.ns === WORD_DRAWING && item.localName === 'anchor') placement = 'floating';
          if (item.ns === WORD_DRAWING && item.localName === 'docPr')
            alt = (attr(item, 'descr') || attr(item, 'title') || attr(item, 'name') || '').slice(
              0,
              1000
            );
          if (item.ns === DRAWING && item.localName === 'blip') {
            const id = attr(item, 'embed', REL);
            if (id) embedded.push(id);
            if (attr(item, 'link', REL)) linked = true;
          }
          if (item.ns === VML && item.localName === 'imagedata') {
            const id = attr(item, 'id', REL);
            if (id) embedded.push(id);
          }
        });
        if (images.length + Math.max(1, embedded.length) > 200)
          throw new OfficeError('packageRejected', 'Word paragraph has too many images.');
        for (const imageId of embedded.length ? embedded : ['']) {
          const relation = this.relations.get(imageId);
          const reason =
            relation?.external || linked
              ? 'external'
              : !relation
                ? 'unsupported'
                : !relation.path || !this.archive.has(relation.path)
                  ? 'missing'
                  : undefined;
          images.push({
            imageId,
            imageIndex,
            editable: reason === undefined && editableWordImage(node),
            textOffset: offset,
            alt: alt || '原件图片',
            widthPt,
            heightPt,
            placement,
            previewable: reason === undefined,
            ...(reason ? { reason } : {})
          });
        }
        offset += countText(node);
        return;
      }
      for (const item of node.children) if (item.kind === 'element') visit(item);
    };
    visit(paragraph);
    return images;
  }

  render(imageId: string) {
    const relation = this.relations.get(imageId);
    if (!relation || relation.external || !relation.path || !this.archive.has(relation.path))
      throw new OfficeError('targetMissing', 'Embedded Word image is unavailable.');
    const imageBytes = this.archive.part(relation.path);
    if (imageBytes.length > 8 * 1024 * 1024)
      throw new OfficeError(
        'operationUnsupported',
        'Word image exceeds the preview size limit; the original is preserved.'
      );
    try {
      const valid = validateImage(imageBytes);
      return {
        imageBytes,
        imageMediaType: valid.format === 'png' ? 'image/png' : 'image/jpeg',
        width: valid.width,
        height: valid.height
      };
    } catch {
      throw new OfficeError(
        'operationUnsupported',
        'Word image is not a supported PNG/JPEG preview; the original is preserved.'
      );
    }
  }
}

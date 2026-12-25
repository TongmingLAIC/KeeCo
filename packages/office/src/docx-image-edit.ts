import {
  OfficeError,
  applyBytePatches,
  attr,
  directChildren,
  escapeXmlText,
  parseXml,
  walkElements,
  type XmlElement
} from '@keeco/office-kernel';
import { OoxmlPackage } from './ooxml-package.js';
import { validateImage } from './image-platform.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture';
const PR = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const esc = (text: string) => escapeXmlText(text).replace(/"/g, '&quot;');
const name = (node: XmlElement, local: string) => (node.prefix ? `${node.prefix}:${local}` : local);
type ImageProperties = { widthPt?: number; heightPt?: number; alt?: string };
export type WordImageCommand = ImageProperties & { blockId: string } & (
    | { type: 'insertImage'; segmentIndex: number; start: number; assetId: string }
    | { type: 'replaceImage'; imageId: string; imageIndex?: number; assetId: string }
    | { type: 'setImageProperties'; imageId: string; imageIndex?: number }
    | { type: 'deleteImage'; imageId: string; imageIndex?: number }
  );

export const WORD_IMAGE_SCHEMAS = Object.fromEntries(
  ['insertImage', 'replaceImage', 'setImageProperties', 'deleteImage'].map((type) => [
    type,
    {
      type: 'object',
      additionalProperties: false,
      required:
        type === 'insertImage'
          ? ['type', 'blockId', 'segmentIndex', 'start', 'assetId']
          : ['type', 'blockId', 'imageId', ...(type === 'replaceImage' ? ['assetId'] : [])],
      properties: {
        type: { const: type },
        blockId: { type: 'string', pattern: '^p[1-9]\\d{0,9}$' },
        ...(type === 'insertImage'
          ? {
              segmentIndex: { type: 'integer', minimum: 0 },
              start: { type: 'integer', minimum: 0, maximum: 65536 }
            }
          : {
              imageId: { type: 'string', maxLength: 256 },
              imageIndex: { type: 'integer', minimum: 0, maximum: 199 }
            }),
        ...(['insertImage', 'replaceImage'].includes(type)
          ? {
              assetId: {
                type: 'string',
                description: 'Authorized PNG/JPEG attachment ID; no paths, URLs or base64.'
              }
            }
          : {}),
        ...(type !== 'deleteImage'
          ? {
              widthPt: { type: 'number', minimum: 1, maximum: 1440 },
              heightPt: { type: 'number', minimum: 1, maximum: 1440 },
              alt: { type: 'string', maxLength: 1000 }
            }
          : {})
      },
      description:
        type === 'insertImage'
          ? 'Insert an inline picture at a Unicode scalar offset start within textSegments[segmentIndex] (plain paragraph: segmentIndex 0). Existing text, formatting and pictures stay in native order. Inspect after saving before addressing new image IDs.'
          : 'Choose the exact imageId and imageIndex returned by inspect. Only images with editable:true support this command. Replacement preserves current dimensions unless provided; only the chosen occurrence is rebound, even when another picture shares its resource. Setting one dimension preserves the existing aspect ratio.'
    }
  ])
);

export function parseWordImageCommand(raw: Record<string, unknown>): WordImageCommand | undefined {
  const type = raw['type'];
  if (!['insertImage', 'replaceImage', 'setImageProperties', 'deleteImage'].includes(String(type)))
    return;
  const insert = type === 'insertImage',
    remove = type === 'deleteImage';
  const fields = [
    'type',
    'blockId',
    ...(insert ? ['segmentIndex', 'start'] : ['imageId', 'imageIndex']),
    ...(['insertImage', 'replaceImage'].includes(String(type)) ? ['assetId'] : []),
    ...(remove ? [] : ['widthPt', 'heightPt', 'alt'])
  ];
  const validAlt = (value: unknown) =>
    typeof value === 'string' &&
    [...value].length <= 1000 &&
    // eslint-disable-next-line no-control-regex -- Reject invalid XML controls and lone surrogates in alt text.
    !/[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(value);
  if (
    Object.keys(raw).some((key) => !fields.includes(key)) ||
    !/^p[1-9]\d{0,9}$/.test(String(raw['blockId'])) ||
    (insert
      ? !Number.isSafeInteger(raw['segmentIndex']) ||
        Number(raw['segmentIndex']) < 0 ||
        !Number.isInteger(raw['start']) ||
        Number(raw['start']) < 0 ||
        Number(raw['start']) > 65536
      : typeof raw['imageId'] !== 'string' ||
        !raw['imageId'] ||
        raw['imageId'].length > 256 ||
        (raw['imageIndex'] !== undefined &&
          (!Number.isInteger(raw['imageIndex']) ||
            Number(raw['imageIndex']) < 0 ||
            Number(raw['imageIndex']) >= 200))) ||
    (['insertImage', 'replaceImage'].includes(String(type)) &&
      (typeof raw['assetId'] !== 'string' || !raw['assetId'] || raw['assetId'].length > 256)) ||
    ['widthPt', 'heightPt'].some(
      (key) =>
        raw[key] !== undefined &&
        (typeof raw[key] !== 'number' ||
          !Number.isFinite(raw[key]) ||
          Number(raw[key]) < 1 ||
          Number(raw[key]) > 1440)
    ) ||
    (raw['alt'] !== undefined && !validAlt(raw['alt'])) ||
    (type === 'setImageProperties' &&
      !['widthPt', 'heightPt', 'alt'].some((key) => raw[key] !== undefined))
  )
    throw new OfficeError(
      'operationInvalid',
      'Word image command requires blockId and the exact imageId/imageIndex from inspect; insertImage requires segmentIndex, start and authorized assetId. Dimensions are 1–1440 points; alt is at most 1000 characters.'
    );
  return raw as unknown as WordImageCommand;
}

function descendants(node: XmlElement, ns: string, local: string) {
  const found: XmlElement[] = [];
  walkElements(node, (item) => {
    if (item.ns === ns && item.localName === local) found.push(item);
  });
  return found;
}

/** Native single inline DrawingML picture. Composite stories, VML and rotated
 * shapes retain their original bytes and remain unavailable for image edits. */
export function editableWordImage(node: XmlElement): boolean {
  if (node.ns !== W || node.localName !== 'drawing') return false;
  if (descendants(node, WP, 'inline').length !== 1 || descendants(node, WP, 'anchor').length)
    return false;
  if (
    descendants(node, PIC, 'pic').length !== 1 ||
    descendants(node, A, 'blip').length !== 1 ||
    descendants(node, WP, 'docPr').length !== 1 ||
    descendants(node, WP, 'extent').length !== 1
  )
    return false;
  const blip = descendants(node, A, 'blip')[0]!;
  if (!attr(blip, 'embed', R) || attr(blip, 'link', R)) return false;
  let unsafe = false;
  walkElements(node, (item) => {
    if (item !== node && item.ns === W) unsafe = true;
    if (
      item.ns === A &&
      item.localName === 'xfrm' &&
      ['rot', 'flipH', 'flipV'].some(
        (key) => attr(item, key) && attr(item, key) !== '0' && attr(item, key) !== 'false'
      )
    )
      unsafe = true;
  });
  const extents = [
    ...descendants(node, WP, 'extent'),
    ...descendants(node, A, 'xfrm').flatMap((item) => directChildren(item, A, 'ext'))
  ];
  return (
    !unsafe &&
    extents.length === 2 &&
    extents.every((item) =>
      ['cx', 'cy'].every(
        (key) => Number.isSafeInteger(Number(attr(item, key))) && Number(attr(item, key)) > 0
      )
    )
  );
}

function append(part: Uint8Array, root: XmlElement, xml: string): Uint8Array {
  const open = decode(part.subarray(root.start, root.openEnd));
  return open.endsWith('/>')
    ? applyBytePatches(part, [
        {
          start: root.start,
          end: root.end,
          bytes: encode(`${open.slice(0, -2)}>${xml}</${root.rawName}>`)
        }
      ])
    : applyBytePatches(part, [
        { start: root.closeStart, end: root.closeStart, bytes: encode(xml) }
      ]);
}
function attributePatch(
  part: Uint8Array,
  node: XmlElement,
  local: string,
  value: string,
  ns = '',
  qualified = local
) {
  const found = node.attrs.find((item) => item.ns === ns && item.localName === local);
  if (found) return { start: found.valueStart, end: found.valueEnd, bytes: encode(esc(value)) };
  const open = decode(part.subarray(node.start, node.openEnd));
  const at = node.openEnd - (open.endsWith('/>') ? 2 : 1);
  return { start: at, end: at, bytes: encode(` ${qualified}="${esc(value)}"`) };
}
function dimensions(properties: ImageProperties, width: number, height: number) {
  const w =
    properties.widthPt ??
    (properties.heightPt === undefined ? width : (properties.heightPt * width) / height);
  const h =
    properties.heightPt ??
    (properties.widthPt === undefined ? height : (properties.widthPt * height) / width);
  if (![w, h].every((value) => Number.isFinite(value) && value >= 1 && value <= 1440))
    throw new OfficeError('operationInvalid', 'Word image dimensions exceed 1–1440 points.');
  return { cx: String(Math.round(w * 12700)), cy: String(Math.round(h * 12700)) };
}
function assetParts(
  archive: OoxmlPackage,
  assetId: string,
  assets: ReadonlyMap<string, Uint8Array>
) {
  const bytes = assets.get(assetId);
  if (!bytes?.length || bytes.length > 8 * 1024 * 1024)
    throw new OfficeError(
      'operationInvalid',
      'Choose an authorized PNG/JPEG attachment up to 8 MiB.'
    );
  const image = validateImage(bytes);
  let relations = archive.has('word/_rels/document.xml.rels')
    ? archive.part('word/_rels/document.xml.rels')
    : encode(`<Relationships xmlns="${PR}"/>`);
  const root = parseXml(relations);
  const ids = new Set(directChildren(root, PR, 'Relationship').map((item) => attr(item, 'Id')));
  let index = 1;
  while (
    ids.has(`rIdOfficeImage${index}`) ||
    archive.has(`word/media/officeImage${index}.png`) ||
    archive.has(`word/media/officeImage${index}.jpeg`)
  )
    index++;
  const id = `rIdOfficeImage${index}`,
    path = `word/media/officeImage${index}.${image.format}`;
  relations = append(
    relations,
    root,
    `<${name(root, 'Relationship')} Id="${id}" Type="${R}/image" Target="media/officeImage${index}.${image.format}"/>`
  );
  let types = archive.part('[Content_Types].xml');
  const typesRoot = parseXml(types);
  if (typesRoot.ns !== CT)
    throw new OfficeError('packageInvalid', 'Word content types are invalid.');
  types = append(
    types,
    typesRoot,
    `<${name(typesRoot, 'Override')} PartName="/${path}" ContentType="image/${image.format}"/>`
  );
  return {
    id,
    image,
    parts: {
      [path]: bytes,
      'word/_rels/document.xml.rels': relations,
      '[Content_Types].xml': types
    }
  };
}

function text(node: XmlElement): string {
  if (node.ns !== W) return '';
  if (node.localName === 'tab') return '\t';
  if (['br', 'cr'].includes(node.localName)) return '\n';
  if (node.localName !== 't') return '';
  return node.children.map((item) => (item.kind === 'text' ? item.text : '')).join('');
}
function insertPicture(
  part: Uint8Array,
  paragraph: XmlElement,
  segmentIndex: number,
  start: number,
  picture: string
): Uint8Array {
  const regions: { run: XmlElement; node: XmlElement; value: string }[][] = [[]];
  const pictures: { run: XmlElement; node: XmlElement }[] = [];
  for (const run of directChildren(paragraph, W, 'r'))
    for (const node of run.children) {
      if (node.kind !== 'element' || node.ns !== W) continue;
      if (['drawing', 'pict'].includes(node.localName)) {
        pictures.push({ run, node });
        regions.push([]);
      } else if (['t', 'tab', 'br', 'cr'].includes(node.localName))
        regions.at(-1)!.push({ run, node, value: text(node) });
    }
  const region = regions[segmentIndex];
  if (
    !region ||
    start > [...region.map((item) => item.value).join('')].length ||
    pictures.length >= 200
  )
    throw new OfficeError(
      'targetMissing',
      'Word image insertion position is missing. Inspect current textSegments.'
    );
  const value = region.map((item) => item.value).join(''),
    units = [...value].slice(0, start).join('').length;
  const boundaries = new Set([
    0,
    value.length,
    ...[...new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(value)].map(
      (item) => item.index
    )
  ]);
  if (!boundaries.has(units))
    throw new OfficeError('unsupportedFeature', 'Word image insertion splits a grapheme.');
  let offset = 0,
    run: XmlElement | undefined,
    at = 0,
    split: XmlElement | undefined,
    local = 0;
  for (const item of region) {
    if (start <= offset + [...item.value].length) {
      run = item.run;
      at = item.node.start;
      split = item.node;
      local = start - offset;
      break;
    }
    offset += [...item.value].length;
  }
  if (!run && pictures[segmentIndex]) {
    run = pictures[segmentIndex]!.run;
    at = pictures[segmentIndex]!.node.start;
  }
  if (!run && pictures[segmentIndex - 1]) {
    run = pictures[segmentIndex - 1]!.run;
    at = pictures[segmentIndex - 1]!.node.end;
  }
  const imageRun = `<${name(paragraph, 'r')}>${picture}</${name(paragraph, 'r')}>`;
  if (!run) return append(part, paragraph, imageRun);
  const props = directChildren(run, W, 'rPr')[0];
  const propsXml = props ? decode(part.subarray(props.start, props.end)) : '';
  let left = decode(part.subarray(run.openEnd, at)),
    right: string;
  if (split && local > 0 && local < [...text(split)].length) {
    if (split.localName !== 't' || split.attrs.some((item) => item.rawName !== 'xml:space'))
      throw new OfficeError('unsupportedFeature', 'Word text node cannot be split safely.');
    const chars = [...text(split)];
    left += `<${split.rawName} xml:space="preserve">${escapeXmlText(chars.slice(0, local).join(''))}</${split.rawName}>`;
    right =
      `<${split.rawName} xml:space="preserve">${escapeXmlText(chars.slice(local).join(''))}</${split.rawName}>` +
      decode(part.subarray(split.end, run.closeStart));
  } else {
    if (split && local === [...text(split)].length) at = split.end;
    left = decode(part.subarray(run.openEnd, at));
    right = decode(part.subarray(at, run.closeStart));
  }
  const open = decode(part.subarray(run.start, run.openEnd)),
    close = `</${run.rawName}>`;
  const leftRun = left ? `${open}${left}${close}` : '';
  const rightRun = right
    ? `${open}${props && at >= props.end ? propsXml : ''}${right}${close}`
    : '';
  return applyBytePatches(part, [
    { start: run.start, end: run.end, bytes: encode(leftRun + imageRun + rightRun) }
  ]);
}

export function applyWordImageCommand(
  archive: OoxmlPackage,
  part: Uint8Array,
  paragraph: XmlElement,
  command: WordImageCommand,
  assets: ReadonlyMap<string, Uint8Array>
) {
  if (command.type === 'insertImage') {
    const asset = assetParts(archive, command.assetId, assets);
    const width = Math.min(144, asset.image.width * 0.75),
      height = (width * asset.image.height) / asset.image.width;
    const size = dimensions(command, width, height);
    let docPr = 0;
    walkElements(parseXml(part), (node) => {
      if (node.ns === WP && node.localName === 'docPr')
        docPr = Math.max(docPr, Number(attr(node, 'id')) || 0);
    });
    if (!Number.isSafeInteger(docPr) || docPr >= 4294967295)
      throw new OfficeError('operationInvalid', 'Word drawing identifier limit reached.');
    const picture = `<${name(paragraph, 'drawing')} xmlns:wp="${WP}" xmlns:a="${A}" xmlns:pic="${PIC}" xmlns:r="${R}"><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${size.cx}" cy="${size.cy}"/><wp:docPr id="${docPr + 1}" name="Picture ${docPr + 1}" descr="${esc(command.alt ?? '')}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic><a:graphicData uri="${PIC}"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="Picture"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${asset.id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${size.cx}" cy="${size.cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></${name(paragraph, 'drawing')}>`;
    return {
      document: insertPicture(part, paragraph, command.segmentIndex, command.start, picture),
      parts: asset.parts
    };
  }
  const pictures = directChildren(paragraph, W, 'r').flatMap((run) =>
    run.children.filter(
      (node): node is XmlElement =>
        node.kind === 'element' && node.ns === W && ['drawing', 'pict'].includes(node.localName)
    )
  );
  const matches = pictures.filter((node) =>
    descendants(node, A, 'blip').some((blip) => attr(blip, 'embed', R) === command.imageId)
  );
  const target =
    command.imageIndex === undefined
      ? matches.length === 1
        ? matches[0]
        : undefined
      : pictures[command.imageIndex];
  if (!target || !matches.includes(target))
    throw new OfficeError(
      'targetMissing',
      'Word image target is missing or ambiguous. Use imageId and imageIndex from inspect.'
    );
  if (!editableWordImage(target))
    throw new OfficeError(
      'unsupportedFeature',
      'Only simple inline DrawingML pictures support image edits. Original object preserved.'
    );
  const relations = archive.has('word/_rels/document.xml.rels')
    ? directChildren(parseXml(archive.part('word/_rels/document.xml.rels')), PR, 'Relationship')
    : [];
  const relation = relations.find((item) => attr(item, 'Id') === command.imageId);
  if (
    !relation ||
    attr(relation, 'TargetMode') === 'External' ||
    attr(relation, 'Type') !== `${R}/image`
  )
    throw new OfficeError(
      'unsupportedFeature',
      'External or invalid Word image relationship is protected.'
    );
  if (command.type === 'deleteImage')
    return {
      document: applyBytePatches(part, [
        { start: target.start, end: target.end, bytes: new Uint8Array() }
      ]),
      parts: {}
    };
  const blip = descendants(target, A, 'blip')[0]!;
  const extents = [
    ...descendants(target, WP, 'extent'),
    ...descendants(target, A, 'xfrm').flatMap((item) => directChildren(item, A, 'ext'))
  ];
  const extent = extents[0]!;
  const changes = [];
  if (command.widthPt !== undefined || command.heightPt !== undefined) {
    const size = dimensions(
      command,
      Number(attr(extent, 'cx')) / 12700,
      Number(attr(extent, 'cy')) / 12700
    );
    for (const node of extents)
      for (const key of ['cx', 'cy'] as const)
        changes.push(attributePatch(part, node, key, size[key]));
  }
  if (command.alt !== undefined)
    changes.push(attributePatch(part, descendants(target, WP, 'docPr')[0]!, 'descr', command.alt));
  let parts: Record<string, Uint8Array> = {};
  if (command.type === 'replaceImage') {
    const asset = assetParts(archive, command.assetId, assets);
    parts = asset.parts;
    const reference = blip.attrs.find((item) => item.ns === R && item.localName === 'embed')!;
    changes.push(attributePatch(part, blip, 'embed', asset.id, R, reference.rawName));
  }
  return { document: changes.length ? applyBytePatches(part, changes) : part, parts };
}

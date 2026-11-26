import { OfficeError } from './protocol.js';
import { THEME_COLOR_ROLES } from './theme-ids.js';
import { wrapParagraph } from './render-tree.js';
import { escapeXmlText, NS } from './xml.js';

import { DRAWING_KINDS } from './drawing-kinds.js';
export { DRAWING_KINDS } from './drawing-kinds.js';

/** Coordinates are percentages of the actual slide. A path uses its own 0–100 coordinate space. */
export interface CanvasFrame {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CanvasHeadline extends CanvasFrame {
  size: number;
}

export function isCanvasHeadline(value: CanvasHeadline): boolean {
  return (
    isCanvasFrame(value) &&
    Number.isFinite(value.size) &&
    value.size >= 8 &&
    value.size <= 144 &&
    Object.keys(value).every((key) => ['x', 'y', 'w', 'h', 'size'].includes(key))
  );
}

export function canvasBox(frame: CanvasFrame, width: number, height: number) {
  return {
    x: Math.round((frame.x * width) / 100),
    y: Math.round((frame.y * height) / 100),
    cx: Math.round((frame.w * width) / 100),
    cy: Math.round((frame.h * height) / 100)
  };
}

interface DrawingStyle {
  name: string;
  fill?: string;
  gradientTo?: string;
  gradientAngle?: number;
  opacity?: number;
  stroke?: string;
  strokeWidth?: number;
  headEnd?: 'triangle';
  tailEnd?: 'triangle';
  path?: string;
  text?: string;
  color?: string;
  size?: number;
  bold?: boolean;
  align?: 'left' | 'center' | 'right';
}

// Unframed paths use slide percentages directly. Other layers always have local geometry.
export type DrawingLayer = DrawingStyle &
  (
    | ({ kind: (typeof DRAWING_KINDS)[number] } & CanvasFrame)
    | { kind: 'path'; x?: never; y?: never; w?: never; h?: never }
  );

const fullSlide: CanvasFrame = { x: 0, y: 0, w: 100, h: 100 };

const propertyNames = new Set([
  'kind',
  'name',
  'x',
  'y',
  'w',
  'h',
  'fill',
  'gradientTo',
  'gradientAngle',
  'opacity',
  'stroke',
  'strokeWidth',
  'headEnd',
  'tailEnd',
  'path',
  'text',
  'color',
  'size',
  'bold',
  'align'
]);
const range = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const validColor = (value: string) =>
  Object.hasOwn(THEME_COLOR_ROLES, value) ||
  /^(?:#[0-9a-fA-F]{6}|accent[1-6]|dk[12]|lt[12])$/.test(value);
export function isCanvasFrame(box: CanvasFrame): boolean {
  return (
    !!box &&
    [box.x, box.y, box.w, box.h].every((n) => range(n, 0, 100)) &&
    box.w > 0 &&
    box.h > 0 &&
    box.x + box.w <= 100.000001 &&
    box.y + box.h <= 100.000001
  );
}

function invalid(message: string): never {
  throw new OfficeError('operationInvalid', '自由绘图：' + message);
}

function customPath(input: string): string {
  // A small absolute path grammar. Coordinates are parsed and emitted as integers; no XML or SVG is embedded.
  const tokens = input.match(/[MLQCZ]|(?:\d+(?:\.\d+)?|\.\d+)|[^\s,]/g) ?? [];
  if (tokens[0] !== 'M') invalid('路径须以 M 开始，可用 M、L、Q、C、Z。');
  const operations: Record<string, readonly [string, number]> = {
    M: ['moveTo', 1],
    L: ['lnTo', 1],
    Q: ['quadBezTo', 2],
    C: ['cubicBezTo', 3],
    Z: ['close', 0]
  };
  const result: string[] = [];
  let hasSegment = false;
  for (let i = 0; i < tokens.length;) {
    const command = tokens[i++]!;
    const operation = operations[command];
    if (!operation) invalid('路径指令无效，请为每段指定 M、L、Q、C 或 Z。');
    const [tag, count] = operation;
    if (!count) {
      result.push('<a:close/>');
      continue;
    }
    const points: string[] = [];
    for (let j = 0; j < count; j++) {
      const x = Number(tokens[i++]),
        y = Number(tokens[i++]);
      if (!range(x, 0, 100) || !range(y, 0, 100)) invalid('路径控制点缺失或超出 0–100。');
      points.push(`<a:pt x="${Math.round(x * 100)}" y="${Math.round(y * 100)}"/>`);
    }
    if (command !== 'M') hasSegment = true;
    result.push(`<a:${tag}>${points.join('')}</a:${tag}>`);
  }
  if (!hasSegment) invalid('路径至少需要一条线段或曲线。');
  return `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="l" t="t" r="r" b="b"/><a:pathLst><a:path w="10000" h="10000">${result.join('')}</a:path></a:pathLst></a:custGeom>`;
}

export function validateDrawing(value: unknown): asserts value is DrawingLayer[] {
  if (!Array.isArray(value) || !value.length) invalid('至少需要一个图层。');
  for (const layer of value) {
    if (
      !layer ||
      !DRAWING_KINDS.includes(layer.kind) ||
      typeof layer.name !== 'string' ||
      !layer.name.trim() ||
      Object.keys(layer).some((key) => !propertyNames.has(key))
    )
      invalid('请给每个图层指定名称、有效类型和位置。');
    const pagePath = layer.kind === 'path' && ['x', 'y', 'w', 'h'].every((key) => !(key in layer));
    if (!pagePath && !isCanvasFrame(layer))
      invalid('图层的位置和宽高使用整页百分比，须位于画布内。');
    if (
      [layer.fill, layer.gradientTo, layer.color, layer.stroke].some(
        (c) => c !== undefined && (typeof c !== 'string' || !validColor(c))
      )
    )
      invalid('颜色应使用主题色或 #RRGGBB。');
    if (
      (layer.opacity !== undefined && !range(layer.opacity, 0, 100)) ||
      (layer.gradientAngle !== undefined && !range(layer.gradientAngle, 0, 360)) ||
      (layer.strokeWidth !== undefined && !range(layer.strokeWidth, 0.1, 32)) ||
      (layer.gradientTo && !layer.fill) ||
      (layer.gradientAngle !== undefined && !layer.gradientTo) ||
      (layer.strokeWidth !== undefined && !layer.stroke)
    )
      invalid('请检查透明度、线宽和渐变的起止颜色。');
    if (
      (layer.headEnd !== undefined && layer.headEnd !== 'triangle') ||
      (layer.tailEnd !== undefined && layer.tailEnd !== 'triangle')
    )
      invalid('箭头端点仅支持 triangle。');
    if ((layer.headEnd || layer.tailEnd) && !layer.stroke) invalid('箭头端点需要描边。');
    if (layer.kind === 'path') {
      if (typeof layer.path !== 'string') invalid('自定义路径缺少 path。');
      customPath(layer.path);
    } else if (layer.path !== undefined) invalid('仅 path 图层接受路径。');
    if (layer.kind === 'text' && (typeof layer.text !== 'string' || !layer.text.trim()))
      invalid('文字图层缺少正文。');
    if (layer.text !== undefined && typeof layer.text !== 'string') invalid('正文需为文本。');
    if (
      (layer.size !== undefined && !range(layer.size, 6, 144)) ||
      (layer.bold !== undefined && typeof layer.bold !== 'boolean') ||
      (layer.align !== undefined && !['left', 'center', 'right'].includes(layer.align))
    )
      invalid('文字字号、粗细或对齐方式无效。');
    if (!layer.text && !layer.fill && !layer.stroke) invalid('图层需要文字、填充或描边。');
  }
}

function colorXml(color: string, opacity = 100): string {
  const tag = color.startsWith('#') ? 'srgbClr' : 'schemeClr';
  return `<a:${tag} val="${(THEME_COLOR_ROLES[color] ?? color).replace('#', '')}"><a:alpha val="${Math.round(opacity * 1000)}"/></a:${tag}>`;
}

export function drawingXml(
  layers: DrawingLayer[],
  firstId: number,
  width: number,
  height: number
): string {
  return layers
    .map((layer, index) => {
      const { x, y, cx, cy } = canvasBox(layer.x === undefined ? fullSlide : layer, width, height);
      const geom =
        layer.kind === 'path'
          ? customPath(layer.path!)
          : `<a:prstGeom prst="${layer.kind === 'text' ? 'rect' : layer.kind}"><a:avLst/></a:prstGeom>`;
      const fill = layer.gradientTo
        ? `<a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0">${colorXml(layer.fill!, layer.opacity)}</a:gs><a:gs pos="100000">${colorXml(layer.gradientTo, layer.opacity)}</a:gs></a:gsLst><a:lin ang="${Math.round(((layer.gradientAngle ?? 0) % 360) * 60000)}" scaled="1"/></a:gradFill>`
        : layer.fill
          ? `<a:solidFill>${colorXml(layer.fill, layer.opacity)}</a:solidFill>`
          : '<a:noFill/>';
      const line = layer.stroke
        ? `<a:ln w="${Math.round((layer.strokeWidth ?? 1.5) * 12700)}" cap="rnd"><a:solidFill>${colorXml(layer.stroke, layer.opacity)}</a:solidFill><a:round/>${layer.headEnd ? '<a:headEnd type="triangle" w="med" len="med"/>' : ''}${layer.tailEnd ? '<a:tailEnd type="triangle" w="med" len="med"/>' : ''}</a:ln>`
        : '<a:ln><a:noFill/></a:ln>';
      let body = '';
      if (layer.text) {
        const size = layer.size ?? 18,
          align = layer.align ?? 'left';
        const paragraphs = layer.text.split('\n');
        const lines = paragraphs.reduce(
          (count, text) =>
            count +
            wrapParagraph(
              { runs: [{ text, fontSizePt: size, bold: layer.bold ?? false }], align, level: 0 },
              cx / 9525,
              []
            ).length,
          0
        );
        if (lines * size * 1.2 > cy / 12700)
          invalid(`「${layer.name}」文字放不下，请增大文本框或缩短正文，将细节写入备注。`);
        const para = paragraphs
          .map(
            (text) =>
              `<a:p><a:pPr algn="${{ left: 'l', center: 'ctr', right: 'r' }[align]}"/><a:r><a:rPr lang="zh-CN" sz="${Math.round(size * 100)}" b="${layer.bold ? 1 : 0}"><a:solidFill>${colorXml(layer.color ?? 'dk1')}</a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/></a:rPr><a:t>${escapeXmlText(text)}</a:t></a:r></a:p>`
          )
          .join('');
        body = `<p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="ctr"/><a:lstStyle/>${para}</p:txBody>`;
      }
      const name = escapeXmlText(layer.name).replaceAll('"', '&quot;');
      return `<p:sp xmlns:p="${NS.presentation}" xmlns:a="${NS.drawing}"><p:nvSpPr><p:cNvPr id="${firstId + index}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>${geom}${fill}${line}</p:spPr>${body}</p:sp>`;
    })
    .join('');
}

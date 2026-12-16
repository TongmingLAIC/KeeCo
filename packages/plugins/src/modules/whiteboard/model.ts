import { z } from 'zod';
import { getStroke } from 'perfect-freehand';

export interface WhiteboardListRow {
  id: string;
  title: string;
  updatedAt: string;
}

export const entityId = z.uuidv7().regex(/^[0-9a-f-]+$/);
const coordinate = z.number().finite().min(-1_000_000).max(1_000_000);
export const stickyFills = {
  yellow: '#fff0bb',
  blue: '#d7e8ff',
  green: '#d1f5ea',
  pink: '#ffe0ec'
} as const;
const color = z.string().regex(/^(#[0-9a-fA-F]{6}|none)$/);
export const objectBody = z.strictObject({
  kind: z.enum([
    'text',
    'stroke',
    'rect',
    'ellipse',
    'diamond',
    'arrow',
    'sticky',
    'frame',
    'image'
  ]),
  x: coordinate,
  y: coordinate,
  width: z.number().finite().min(1).max(20000),
  height: z.number().finite().min(1).max(20000),
  text: z.string().max(12000).default(''),
  stroke: color.default('#334155'),
  fill: color.default('none'),
  lineWidth: z.number().min(0.5).max(24).default(2),
  // Absent on existing boards: preserve their original polyline rendering.
  brush: z.enum(['pen', 'mouse']).optional(),
  brushEngine: z.literal('excalidraw').optional(),
  fontSize: z.number().min(10).max(120).default(18),
  points: z
    .array(z.tuple([coordinate, coordinate, z.number().min(0).max(1)]))
    .max(10000)
    .default([]),
  from: z.string().max(100).optional(),
  to: z.string().max(100).optional(),
  group: z.string().max(100).optional(),
  locked: z.boolean().default(false),
  // Embedded raster content is bounded, self-contained and never fetched as a URL.
  image: z
    .string()
    .max(1_400_000)
    .regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/)
    .optional()
});
export type ObjectBody = z.infer<typeof objectBody>;
export type BoardObject = ObjectBody & { id: string; version: number };
export const backupSchema = z.strictObject({
  format: z.literal('keeco.whiteboard'),
  schemaVersion: z.literal(1),
  title: z.string().trim().min(1).max(160),
  sourceVersion: z.number().int().positive(),
  objects: z
    .array(objectBody.extend({ id: entityId, version: z.number().int().positive() }))
    .max(2000)
});
const expectation = z.strictObject({ id: entityId, version: z.number().int().positive() });
export const batchSchema = z.strictObject({
  key: z.string().min(1).max(200),
  reads: z.array(expectation).max(2000).default([]),
  creates: z
    .array(z.strictObject({ ref: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/), body: objectBody }))
    .max(2000)
    .default([]),
  updates: z
    .array(z.strictObject({ ...expectation.shape, body: objectBody }))
    .max(200)
    .default([]),
  deletes: z.array(expectation).max(200).default([])
});
export type BoardBatch = z.infer<typeof batchSchema>;
export interface BoardOperation {
  id: string;
  key: string;
  digest: string;
  version: number;
  at: string;
  source: 'human' | 'agent';
  runId?: string;
  before: BoardObject[];
  after: BoardObject[];
  revertedBy?: string;
}
export interface BoardScope {
  /** Immutable original scope creation snapshot; absent on historical scopes. */
  createdAtBoardVersion?: number;
  id: string;
  sessionId: string;
  ids: string[];
  reads: { id: string; version: number }[];
  createdIds: string[];
  expiresAt: string;
}
export interface BoardNote {
  id: string;
  title: string;
  markdown: string;
  version: number;
  sourceVersion: number;
  objectIds: string[];
  svg: string;
  createdAt: string;
}
export interface Whiteboard {
  id: string;
  ownerId: string;
  title: string;
  version: number;
  objects: BoardObject[];
  operations: BoardOperation[];
  scopes: BoardScope[];
  notes: BoardNote[];
  createdAt: string;
  updatedAt: string;
}
export const commandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('apply'), batch: batchSchema }),
  z.strictObject({
    action: z.literal('revert'),
    operationId: entityId,
    key: z.string().min(1).max(200)
  }),
  z.strictObject({
    action: z.literal('rename'),
    title: z.string().trim().min(1).max(160),
    version: z.number().int().positive()
  }),
  z.strictObject({
    action: z.literal('scope'),
    sessionId: entityId,
    version: z.number().int().positive(),
    ids: z.array(entityId).max(2000)
  }),
  z.strictObject({
    action: z.literal('note'),
    key: z.string().min(1).max(200),
    version: z.number().int().positive(),
    ids: z.array(entityId).min(1).max(2000),
    title: z.string().trim().min(1).max(160),
    markdown: z.string().max(60000).optional()
  }),
  z.strictObject({
    action: z.literal('editNote'),
    noteId: entityId,
    version: z.number().int().positive(),
    markdown: z.string().max(60000)
  })
]);
export type BoardCommand = z.infer<typeof commandSchema>;

export function bounds(objects: readonly BoardObject[]) {
  if (!objects.length) return { x: 0, y: 0, width: 800, height: 600 };
  const x = Math.min(...objects.map((o) => o.x)) - 24;
  const y = Math.min(...objects.map((o) => o.y)) - 24;
  return {
    x,
    y,
    width: Math.max(...objects.map((o) => o.x + o.width)) - x + 24,
    height: Math.max(...objects.map((o) => o.y + o.height)) - y + 24
  };
}
export const escapeXml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!
  );
export function arrowEnds(o: BoardObject, objects: readonly BoardObject[]) {
  const start = objects.find((n) => n.id === o.from),
    end = objects.find((n) => n.id === o.to);
  return {
    x1: start ? start.x + start.width / 2 : o.x + (o.points[0]?.[0] ?? 0),
    y1: start ? start.y + start.height / 2 : o.y + (o.points[0]?.[1] ?? 0),
    x2: end ? end.x + end.width / 2 : o.x + (o.points[1]?.[0] ?? o.width),
    y2: end ? end.y + end.height / 2 : o.y + (o.points[1]?.[1] ?? o.height)
  };
}
export function objectSvg(o: BoardObject, objects: readonly BoardObject[]) {
  const style = `stroke="${escapeXml(o.stroke)}" fill="${escapeXml(o.fill)}" stroke-width="${o.lineWidth}"`;
  let shape = '';
  if (o.kind === 'stroke' && o.brush) {
    const outline = getStroke(o.points, {
      size: o.lineWidth,
      thinning: o.brush === 'pen' ? 0.45 : 0,
      smoothing: 0.5,
      streamline: 0.2,
      simulatePressure: false,
      last: true,
      ...(o.brushEngine === 'excalidraw'
        ? {
            thinning: 0.6,
            streamline: 0.5,
            simulatePressure: o.brush !== 'pen',
            easing: (t: number) => Math.sin((t * Math.PI) / 2)
          }
        : {})
    });
    const first = outline[0];
    if (first) {
      const path = outline
        .map(([x, y], i) => {
          const next = outline[(i + 1) % outline.length]!;
          return `Q${o.x + x!} ${o.y + y!} ${o.x + (x! + next[0]!) / 2} ${o.y + (y! + next[1]!) / 2}`;
        })
        .join(' ');
      const last = outline[outline.length - 1]!;
      shape = `<path d="M${o.x + (first[0]! + last[0]!) / 2} ${o.y + (first[1]! + last[1]!) / 2} ${path}Z" fill="${escapeXml(o.stroke)}"/>`;
    }
  } else if (o.kind === 'stroke')
    shape = `<path d="${o.points.map(([x, y], i) => `${i ? 'L' : 'M'}${o.x + x} ${o.y + y}`).join(' ')}" ${style} stroke-linecap="round" stroke-linejoin="round"/>`;
  else if (o.kind === 'arrow') {
    const { x1, y1, x2, y2 } = arrowEnds(o, objects);
    const a = Math.atan2(y2 - y1, x2 - x1),
      size = 12;
    shape = `<path d="M${x1} ${y1}L${x2} ${y2}M${x2 - size * Math.cos(a - 0.5)} ${y2 - size * Math.sin(a - 0.5)}L${x2} ${y2}L${x2 - size * Math.cos(a + 0.5)} ${y2 - size * Math.sin(a + 0.5)}" stroke="${escapeXml(o.stroke)}" stroke-width="${o.lineWidth}" fill="none"/>`;
  } else if (o.kind === 'ellipse')
    shape = `<ellipse cx="${o.x + o.width / 2}" cy="${o.y + o.height / 2}" rx="${o.width / 2}" ry="${o.height / 2}" ${style}/>`;
  else if (o.kind === 'diamond')
    shape = `<path d="M${o.x + o.width / 2} ${o.y}L${o.x + o.width} ${o.y + o.height / 2}L${o.x + o.width / 2} ${o.y + o.height}L${o.x} ${o.y + o.height / 2}Z" ${style}/>`;
  else if (o.kind === 'image' && o.image)
    shape = `<image x="${o.x}" y="${o.y}" width="${o.width}" height="${o.height}" href="${escapeXml(o.image)}"/>`;
  else if (o.kind !== 'text')
    shape = `<rect x="${o.x}" y="${o.y}" width="${o.width}" height="${o.height}" rx="${o.kind === 'sticky' ? 3 : 0}" ${style} ${o.kind === 'frame' ? 'stroke-dasharray="6 4"' : ''}/>`;
  const lines = textLines(o);
  const text = lines
    .map(
      (line, i) =>
        `<text x="${o.x + 10}" y="${o.y + o.fontSize + 8 + i * o.fontSize * 1.4}" fill="${o.stroke === 'none' ? '#334155' : escapeXml(o.stroke)}" font-size="${o.fontSize}" font-family="sans-serif">${escapeXml(line)}</text>`
    )
    .join('');
  return shape + text;
}
/** Conservative glyph budgets keep CJK and long words inside the editable box and exports. */
export function textLines(o: Pick<ObjectBody, 'text' | 'width' | 'fontSize'>): string[] {
  const available = Math.max(o.fontSize, o.width - 20);
  return o.text.split('\n').flatMap((paragraph) => {
    const result: string[] = [];
    let line = '',
      width = 0;
    for (const char of paragraph) {
      const next =
        o.fontSize * (/\s/u.test(char) ? 0.4 : char.codePointAt(0)! <= 127 ? 0.72 : 1.05);
      if (line && width + next > available) {
        result.push(line);
        line = '';
        width = 0;
      }
      line += char;
      width += next;
    }
    result.push(line);
    return result;
  });
}
export function boardSvg(objects: readonly BoardObject[]) {
  const b = bounds(objects);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${b.width}" height="${b.height}" viewBox="${b.x} ${b.y} ${b.width} ${b.height}"><rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="white"/>${objects.map((o) => objectSvg(o, objects)).join('')}</svg>`;
}

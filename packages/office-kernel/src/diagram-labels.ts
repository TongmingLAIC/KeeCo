import type { CanvasFrame, DrawingLayer } from './drawing.js';
import { advanceText, wrapParagraph } from './render-tree.js';

function intersects(a: CanvasFrame, b: CanvasFrame) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function contains(a: CanvasFrame, b: CanvasFrame) {
  return a.x <= b.x && a.y <= b.y && a.x + a.w >= b.x + b.w && a.y + a.h >= b.y + b.h;
}

/** Measure the printed label, rather than treating unused space in its text box as ink. */
function labelBounds(
  layer: DrawingLayer & CanvasFrame,
  width: number,
  height: number
): CanvasFrame {
  const size = layer.size ?? 18;
  const align = layer.align ?? 'left';
  const lines = wrapParagraph(
    { runs: [{ text: layer.text!, fontSizePt: size, bold: layer.bold ?? false }], align, level: 0 },
    (layer.w * width) / 100,
    []
  );
  const widestLine = lines.reduce(
    (maximum, line) => Math.max(maximum, advanceText(line.join(''), (size * 4) / 3, [])),
    0
  );
  const w = Math.min(layer.w, (widestLine * 100) / width);
  const h = Math.min(layer.h, (lines.length * size * 1.35 * 100) / (height * 0.75));
  return {
    w,
    h,
    x: layer.x + (align === 'right' ? layer.w - w : align === 'center' ? (layer.w - w) / 2 : 0),
    y: layer.y + (layer.h - h) / 2
  };
}

/** Keep standalone annotations legible while preserving diagram geometry and labels inside symbols. */
export function placeDiagramLabels(
  layers: DrawingLayer[],
  reserved: CanvasFrame[],
  widthEmu: number,
  heightEmu: number
): DrawingLayer[] {
  const shapes = layers.filter(
    (layer): layer is DrawingLayer & CanvasFrame =>
      layer.x !== undefined && layer.kind !== 'path' && !!layer.fill && (layer.opacity ?? 100) >= 50
  );
  const labels: CanvasFrame[] = [...reserved];
  return layers.map((layer) => {
    if (layer.kind !== 'text' || !layer.text || layer.fill || layer.stroke) return layer;
    const original = labelBounds(layer, widthEmu / 9525, heightEmu / 9525);
    const parents = new Set(shapes.filter((shape) => contains(shape, original)));
    const obstacles = [...labels, ...shapes.filter((shape) => !parents.has(shape))];
    const collisions = obstacles.filter((object) => intersects(original, object));
    if (collisions.length === 0) {
      labels.push(original);
      return layer;
    }
    // Nearest clear edge wins. Keep any enclosing symbol and full text frame on the page.
    const offsets = collisions.slice(0, 12).flatMap((b) => [
      { x: 0, y: b.y - original.y - original.h - 1 },
      { x: 0, y: b.y + b.h - original.y + 1 },
      { x: b.x - original.x - original.w - 0.7, y: 0 },
      { x: b.x + b.w - original.x + 0.7, y: 0 }
    ]);
    const distance = (delta: { x: number; y: number }) =>
      Math.hypot(delta.x * widthEmu, delta.y * heightEmu);
    for (const move of offsets.sort((a, b) => distance(a) - distance(b))) {
      const ink = { ...original, x: original.x + move.x, y: original.y + move.y };
      const frame = { ...layer, x: layer.x + move.x, y: layer.y + move.y };
      if (
        contains({ x: 0, y: 0, w: 100, h: 100 }, frame) &&
        [...parents].every((parent) => contains(parent, ink)) &&
        !obstacles.some((object) => intersects(ink, object))
      ) {
        labels.push(ink);
        return frame;
      }
    }
    labels.push(original);
    return layer;
  });
}

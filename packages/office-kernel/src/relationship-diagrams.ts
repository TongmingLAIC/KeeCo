/** Editable DrawingML for three common relationships on a 720 × 405 pt canvas. */
export type RelationshipDiagram = 'architecture' | 'pipeline' | 'cycle';
type Point = readonly [number, number];
type Box = { x: number; y: number; cx: number; cy: number };

export function isRelationshipDiagram(name: string): name is RelationshipDiagram {
  return name === 'architecture' || name === 'pipeline' || name === 'cycle';
}

const rect = (x: number, y: number, cx: number, cy: number): Box => ({
  x: x * 12700,
  y: y * 12700,
  cx: cx * 12700,
  cy: cy * 12700
});

export const relationshipLayouts = {
  architecture: {
    title: rect(38, 17, 646, 72),
    bodies: [rect(348, 95, 331, 87), rect(348, 195, 331, 87), rect(348, 295, 331, 87)]
  },
  pipeline: {
    title: rect(38, 17, 646, 72),
    bodies: [rect(40, 226, 188, 147), rect(265, 226, 188, 147), rect(488, 226, 194, 147)]
  },
  cycle: {
    title: rect(38, 17, 646, 72),
    bodies: [rect(335, 95, 344, 87), rect(335, 195, 344, 87), rect(335, 295, 344, 87)]
  }
} satisfies Record<RelationshipDiagram, { title: Box; bodies: Box[] }>;

type Ink = 'accent1' | 'dk1' | 'lt1';
type Paint = { ink: Ink; tint?: number; shade?: number };
const accent: Paint = { ink: 'accent1' };
const middle: Paint = { ink: 'accent1', tint: 39000 };
const pale: Paint = { ink: 'accent1', tint: 72000 };
const dark: Paint = { ink: 'dk1' };

function solid(paint: Paint): string {
  return `<a:solidFill><a:schemeClr val="${paint.ink}">${paint.shade ? `<a:shade val="${paint.shade}"/>` : ''}${paint.tint ? `<a:tint val="${paint.tint}"/>` : ''}</a:schemeClr></a:solidFill>`;
}

export function relationshipShapes(
  layout: RelationshipDiagram,
  width = 9144000,
  height = 5143500
): string {
  const shapes: string[] = [];
  const xScale = width / 720,
    yScale = height / 405;
  let id = 30;
  function path(name: string, points: Point[], fill?: Paint, stroke?: Paint, weight = 1.8) {
    const xs = points.map((p) => p[0]),
      ys = points.map((p) => p[1]);
    const x = Math.min(...xs),
      y = Math.min(...ys),
      w = Math.max(0.1, Math.max(...xs) - x),
      h = Math.max(0.1, Math.max(...ys) - y);
    const commands = points
      .map(([px, py], i) => {
        const tag = i === 0 ? 'moveTo' : 'lnTo';
        return `<a:${tag}><a:pt x="${Math.round((px - x) * 100)}" y="${Math.round((py - y) * 100)}"/></a:${tag}>`;
      })
      .join('');
    shapes.push(
      `<p:sp><p:nvSpPr><p:cNvPr id="${++id}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${Math.round(x * xScale)}" y="${Math.round(y * yScale)}"/><a:ext cx="${Math.round(w * xScale)}" cy="${Math.round(h * yScale)}"/></a:xfrm><a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="l" t="t" r="r" b="b"/><a:pathLst><a:path w="${Math.round(w * 100)}" h="${Math.round(h * 100)}" fill="${fill ? 'norm' : 'none'}">${commands}${fill ? '<a:close/>' : ''}</a:path></a:pathLst></a:custGeom>${fill ? solid(fill) : '<a:noFill/>'}<a:ln w="${Math.round(weight * xScale)}">${stroke ? solid(stroke) : '<a:noFill/>'}</a:ln></p:spPr></p:sp>`
    );
  }
  function rule(name: string, points: Point[], paint = accent, weight = 1.5) {
    path(name, points, undefined, paint, weight);
  }
  if (layout === 'architecture') {
    // Back-to-front order makes the exploded stack legible; leaders track each corresponding face.
    for (const i of [2, 1, 0]) {
      const y = 105 + i * 85;
      const color = [accent, middle, pale][i]!;
      path(
        `Layer ${i + 1} front`,
        [
          [44, y + 28],
          [158, y + 65],
          [158, y + 82],
          [44, y + 45]
        ],
        dark
      );
      path(
        `Layer ${i + 1} side`,
        [
          [158, y + 65],
          [271, y + 30],
          [271, y + 47],
          [158, y + 82]
        ],
        accent
      );
      path(
        `Layer ${i + 1} surface`,
        [
          [44, y + 28],
          [154, y - 7],
          [271, y + 30],
          [158, y + 65]
        ],
        color
      );
      rule(
        `Layer ${i + 1} leader`,
        [
          [270, y + 35],
          [294, y + 35],
          [311, 126 + i * 100],
          [334, 126 + i * 100]
        ],
        middle
      );
    }
  } else if (layout === 'pipeline') {
    for (let i = 0; i < 3; i++) {
      const x = 38 + i * 224,
        y = 111;
      const color = [pale, middle, { ink: 'accent1' as const, tint: 20000 }][i]!;
      path(
        `Stage ${i + 1} arrow`,
        [
          [x, y],
          [x + 178, y],
          [x + 210, y + 42],
          [x + 178, y + 84],
          [x, y + 84],
          [x + 23, y + 42]
        ],
        color
      );
      const icon: Paint = { ink: 'accent1', shade: 18000 };
      if (i === 0) {
        rule(
          'Input document',
          [
            [x + 82, y + 19],
            [x + 108, y + 19],
            [x + 120, y + 31],
            [x + 120, y + 65],
            [x + 82, y + 65],
            [x + 82, y + 19]
          ],
          icon,
          2.8
        );
        rule(
          'Page fold',
          [
            [x + 108, y + 19],
            [x + 108, y + 31],
            [x + 120, y + 31]
          ],
          icon
        );
        for (const dy of [40, 49, 58])
          rule(
            'Input line ' + dy,
            [
              [x + 90, y + dy],
              [x + 111, y + dy]
            ],
            icon,
            2
          );
      } else if (i === 1) {
        for (const [dy, knob] of [
          [26, 94],
          [42, 111],
          [58, 98]
        ] as const) {
          rule(
            'Control track ' + dy,
            [
              [x + 79, y + dy],
              [x + 127, y + dy]
            ],
            icon,
            2.7
          );
          path(
            'Control handle ' + dy,
            [
              [x + knob - 3, y + dy - 6],
              [x + knob + 3, y + dy - 6],
              [x + knob + 3, y + dy + 6],
              [x + knob - 3, y + dy + 6]
            ],
            icon
          );
        }
      } else {
        rule(
          'Delivery outline',
          [
            [x + 80, y + 21],
            [x + 126, y + 21],
            [x + 126, y + 63],
            [x + 80, y + 63],
            [x + 80, y + 21]
          ],
          icon,
          2.8
        );
        rule(
          'Delivery check',
          [
            [x + 89, y + 42],
            [x + 98, y + 51],
            [x + 116, y + 32]
          ],
          icon,
          3.3
        );
      }
    }
  } else {
    const center: Point = [159, 236];
    const polar = (r: number, degrees: number): Point => {
      const a = (degrees * Math.PI) / 180;
      return [center[0] + r * Math.cos(a), center[1] + r * Math.sin(a)];
    };
    for (let i = 0; i < 3; i++) {
      const a = -90 + i * 120,
        b = a + 111;
      const outer = Array.from({ length: 22 }, (_, n) => polar(111, a + ((b - a - 7) * n) / 21));
      const inner = Array.from({ length: 22 }, (_, n) => polar(63, b - 7 - ((b - a - 7) * n) / 21));
      path(
        `Cycle stage ${i + 1} arrow`,
        [...outer, polar(87, b + 5), ...inner, polar(87, a + 9)],
        [accent, middle, pale][i]
      );
      path(
        `Stage ${i + 1} key`,
        [
          [312, 112 + i * 100],
          [322, 112 + i * 100],
          [322, 129 + i * 100],
          [312, 129 + i * 100]
        ],
        [accent, middle, pale][i]
      );
    }
  }
  return shapes.join('');
}

import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// c:explosion on a pie slice (c:dPt) pushes that slice out from the centre.
// A whole-series c:explosion on the pieChart applies to every slice.
const pieXml = (explosion: string) =>
  parseXml(
    utf8Encode(
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:pieChart><c:varyColors val="1"/>' +
        '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
        '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
        '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>1</c:v></c:pt></c:numCache></c:numRef></c:val>' +
        `<c:dPt><c:idx val="0"/><c:explosion val="${explosion}"/></c:dPt>` +
        '</c:ser></c:pieChart></c:plotArea></c:chart></c:chartSpace>'
    )
  );

function renderChart(chart: NonNullable<ReturnType<typeof parseChart>>): string {
  const list: DisplayList = {
    slideId: 'chart',
    width: 600,
    height: 360,
    profile: 'high-fidelity-vector',
    coverage: { total: 1, rendered: 1, missing: [] },
    unsupportedVisuals: [],
    items: [
      {
        elementId: 'chart',
        kind: 'graphicFrame',
        name: 'Chart 1',
        x: 0,
        y: 0,
        width: 600,
        height: 360,
        chartView: chart
      }
    ]
  };
  return renderSvg(list);
}

const sliceCentre = (svg: string, index: number) => {
  const paths = [...svg.matchAll(/<path d="M([\d.]+),([\d.]+)A/g)];
  return paths[index] ? { x: Number(paths[index][1]), y: Number(paths[index][2]) } : undefined;
};

test('an exploded slice sits farther from the centre', () => {
  const plain = sliceCentre(renderChart(parseChart(pieXml('0'))!), 0)!;
  const exploded = sliceCentre(renderChart(parseChart(pieXml('50'))!), 0)!;
  const centre = { x: 300, y: 180 };
  const dist = (p: { x: number; y: number }) => Math.hypot(p.x - centre.x, p.y - centre.y);
  expect(dist(exploded)).toBeGreaterThan(dist(plain) + 10);
});

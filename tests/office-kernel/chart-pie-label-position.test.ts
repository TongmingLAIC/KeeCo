import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// c:dLblPos on a pie slice moves its label radially: inEnd sits near the centre,
// outEnd near the rim. The pie renderer placed every label at a fixed radius.
const chartXml = (dLblPos: string) =>
  parseXml(
    utf8Encode(
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:pieChart><c:varyColors val="1"/>' +
        '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
        '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
        '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>5</c:v></c:pt><c:pt idx="1"><c:v>5</c:v></c:pt></c:numCache></c:numRef></c:val>' +
        `<c:dLbls><c:dLblPos val="${dLblPos}"/><c:showVal val="1"/></c:dLbls></c:ser>` +
        '</c:pieChart></c:plotArea></c:chart></c:chartSpace>'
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

const labelX = (svg: string) => {
  const match = /<text x="([\d.]+)" y="[\d.]+"[^>]*>5<\/text>/.exec(svg);
  return match ? Number(match[1]) : undefined;
};

test('a pie label honours dLblPos: inEnd sits closer to centre than outEnd', () => {
  const outEnd = labelX(renderChart(parseChart(chartXml('outEnd'))!))!;
  const inEnd = labelX(renderChart(parseChart(chartXml('inEnd'))!))!;
  // The centre is at x≈300; the first slice's label is on the right half, so a
  // smaller x means closer to the centre.
  expect(inEnd).toBeLessThan(outEnd);
});

import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// c:dLblPos places a data label relative to its bar: outEnd sits outside the
// bar end, inEnd/inBase inside it, ctr centred. The renderer always draws the
// label above the column regardless.
const chartXml = (dLblPos: string) =>
  parseXml(
    utf8Encode(
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>' +
        '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
        '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
        '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>2.5</c:v></c:pt></c:numCache></c:numRef></c:val>' +
        `<c:dLbls><c:dLblPos val="${dLblPos}"/><c:showVal val="1"/></c:dLbls></c:ser>` +
        '<c:axId val="1"/><c:axId val="2"/></c:barChart>' +
        '<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="nextTo"/></c:catAx>' +
        '<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="4"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/><c:majorUnit val="1"/></c:valAx>' +
        '</c:plotArea></c:chart></c:chartSpace>'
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

const labelY = (svg: string) => {
  const match = /<text x="[\d.]+" y="([\d.]+)"[^>]*>2\.5<\/text>/.exec(svg);
  return match ? Number(match[1]) : undefined;
};

test('dLblPos reads from the label block', () => {
  expect(parseChart(chartXml('inEnd'))!.dataLabelPosition).toBe('inEnd');
});

test('inEnd sits lower (inside the bar top) than outEnd', () => {
  const outEnd = labelY(renderChart(parseChart(chartXml('outEnd'))!))!;
  const inEnd = labelY(renderChart(parseChart(chartXml('inEnd'))!))!;
  // The bar top is the same; inEnd moves the label down into the bar.
  expect(inEnd).toBeGreaterThan(outEnd);
});

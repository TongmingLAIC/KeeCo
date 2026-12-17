import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// c:ser/c:errBars is read for every series but the renderer only drew whiskers
// in the line/area branch, so a column/bar chart silently lost its error bars.
const chartXml = (dir: 'col' | 'bar', errBars: string) =>
  parseXml(
    utf8Encode(
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:barChart>' +
        `<c:barDir val="${dir}"/><c:grouping val="clustered"/>` +
        '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
        '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
        '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>2</c:v></c:pt><c:pt idx="1"><c:v>3</c:v></c:pt></c:numCache></c:numRef></c:val>' +
        errBars +
        '</c:ser></c:barChart>' +
        '<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="nextTo"/></c:catAx>' +
        '<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="6"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/><c:majorUnit val="1"/></c:valAx>' +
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

const errBars =
  '<c:errBars><c:errValType val="fixedVal"/><c:val val="0.5"/><c:errDir val="y"/></c:errBars>';

test('a column chart draws error-bar whiskers', () => {
  const plain = [...renderChart(parseChart(chartXml('col', ''))!).matchAll(/<line /g)].length;
  const withBars = [...renderChart(parseChart(chartXml('col', errBars))!).matchAll(/<line /g)]
    .length;
  // Two points → two whisker stems plus their caps.
  expect(withBars).toBeGreaterThanOrEqual(plain + 2);
});

test('a horizontal bar chart draws error-bar whiskers', () => {
  const plain = [...renderChart(parseChart(chartXml('bar', ''))!).matchAll(/<line /g)].length;
  const withBars = [...renderChart(parseChart(chartXml('bar', errBars))!).matchAll(/<line /g)]
    .length;
  expect(withBars).toBeGreaterThanOrEqual(plain + 2);
});

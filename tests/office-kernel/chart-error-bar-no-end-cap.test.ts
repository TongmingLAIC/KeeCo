import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// c:errBars/c:noEndCap val="1" draws the whisker stem without the little caps
// at each end.
const chartXml = (noEndCap: boolean) =>
  parseXml(
    utf8Encode(
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:lineChart><c:grouping val="standard"/>' +
        '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
        '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
        '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>3</c:v></c:pt></c:numCache></c:numRef></c:val>' +
        `<c:errBars><c:errValType val="fixedVal"/><c:val val="1"/>${noEndCap ? '<c:noEndCap val="1"/>' : ''}</c:errBars>` +
        '</c:ser>' +
        '<c:axId val="1"/><c:axId val="2"/></c:lineChart>' +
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

// The whisker caps are the two short horizontal lines crossing the stem.
const capCount = (svg: string): number => {
  const marker = /<circle cx="([\d.]+)" cy="([\d.]+)"/.exec(svg);
  if (!marker) return 0;
  const x = Number(marker[1]);
  return [...svg.matchAll(/<line x1="([\d.]+)" y1="([\d.]+)" x2="([\d.]+)" y2="([\d.]+)"/g)].filter(
    (m) => {
      const x1 = Number(m[1]);
      const x2 = Number(m[3]);
      const mid = (x1 + x2) / 2;
      return m[2] === m[4] && Math.abs(mid - x) < 0.5 && x1 !== x2;
    }
  ).length;
};

test('c:noEndCap drops the whisker caps', () => {
  // The caps add two short horizontal lines at the stem; noEndCap removes both.
  const withCaps = capCount(renderChart(parseChart(chartXml(false))!));
  const withoutCaps = capCount(renderChart(parseChart(chartXml(true))!));
  expect(withCaps - withoutCaps).toBe(2);
});

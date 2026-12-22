import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// c:invertIfNegative/c:spPr names the exact fill a negative bar takes. The
// renderer only inverted the series RGB as a fallback, so an author-chosen
// negative colour was ignored.
const chartXml = parseXml(
  utf8Encode(
    '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>' +
      '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
      '<c:spPr><a:solidFill><a:srgbClr val="0000FF"/></a:solidFill></c:spPr>' +
      '<c:invertIfNegative><c:spPr><a:solidFill><a:srgbClr val="FF00FF"/></a:solidFill></c:spPr></c:invertIfNegative>' +
      '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
      '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>-5</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>' +
      '<c:axId val="1"/><c:axId val="2"/></c:barChart>' +
      '<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="nextTo"/></c:catAx>' +
      '<c:valAx><c:axId val="2"/><c:scaling><c:min val="-6"/><c:max val="2"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/><c:majorUnit val="2"/></c:valAx>' +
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

test('the negative bar uses the c:invertIfNegative fill, not the RGB inverse', () => {
  const svg = renderChart(parseChart(chartXml)!);
  // The explicit magenta fill wins; the RGB inverse of #0000FF (#FFFF00) must not.
  expect(svg).toContain('fill="#FF00FF"');
  expect(svg).not.toContain('fill="#FFFF00"');
});

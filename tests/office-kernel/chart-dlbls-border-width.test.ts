import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// c:dLbls/c:spPr/a:ln@w sets the label-box outline width.
const chartXml = (lnAttrs: string) =>
  parseXml(
    utf8Encode(
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>' +
        '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
        '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
        '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>2</c:v></c:pt></c:numCache></c:numRef></c:val>' +
        `<c:dLbls><c:showVal val="1"/><c:spPr><a:ln w="${lnAttrs}"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln></c:spPr></c:dLbls>` +
        '</c:ser></c:barChart>' +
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

// The label box is the rect that carries a stroke (not the plot area).
const labelStrokeWidth = (svg: string): number | undefined => {
  const rect = /<rect[^>]*fill="none"[^>]*stroke="#000000" stroke-width="([\d.]+)"/.exec(svg);
  return rect ? Number(rect[1]) : undefined;
};

test('c:dLbls/c:spPr/a:ln@w widens the label-box stroke', () => {
  // w=25400 EMU = 2pt → ~2.67px; the default 1pt is ~1.33px.
  const thin = labelStrokeWidth(renderChart(parseChart(chartXml('12700'))!));
  const thick = labelStrokeWidth(renderChart(parseChart(chartXml('25400'))!));
  expect(thin).toBeDefined();
  expect(thick).toBeDefined();
  expect(thick!).toBeGreaterThan(thin!);
});

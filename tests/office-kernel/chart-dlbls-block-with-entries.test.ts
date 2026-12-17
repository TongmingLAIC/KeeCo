import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// A c:dLbls block carries both block-level settings (showLegendKey, spPr fill,
// txPr rotation) and per-point c:dLbl entries. The block settings apply to every
// label that has no entry of its own; the parser only read them when the block
// had no entries at all, so a single per-point label dropped them for the rest.
const chartXml = parseXml(
  utf8Encode(
    '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>' +
      '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
      '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
      '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>3</c:v></c:pt></c:numCache></c:numRef></c:val>' +
      '<c:dLbls><c:showVal val="1"/><c:showLegendKey val="1"/><c:txPr><a:bodyPr rot="5400000"/><a:lstStyle/><a:p><a:pPr><a:defRPr/></a:pPr></a:p></c:txPr>' +
      '<c:dLbl><c:idx val="0"/><c:showVal val="1"/></c:dLbl></c:dLbls>' +
      '</c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>'
  )
);

test('block-level showLegendKey survives a per-point dLbl entry', () => {
  const chart = parseChart(chartXml)!;
  expect(chart.showLegendKey).toBe(true);
});

test('block-level data-label rotation survives a per-point dLbl entry', () => {
  const chart = parseChart(chartXml)!;
  expect(chart.dataLabelRotation).toBeCloseTo(90, 3);
});

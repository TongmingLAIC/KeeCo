import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

function chartXml(plot: string) {
  return parseXml(
    utf8Encode(
      `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea>${plot}</c:plotArea></c:chart></c:chartSpace>`
    )
  );
}

const categories =
  '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt><c:pt idx="2"><c:v>C</c:v></c:pt></c:strCache></c:strRef></c:cat>';
const values =
  '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt><c:pt idx="2"><c:v>3</c:v></c:pt></c:numCache></c:numRef></c:val>';
const series = (spPr = '') =>
  `<c:ser><c:tx><c:v>S</c:v></c:tx>${spPr}${categories}${values}</c:ser>`;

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

const column = (vary: string, spPr = '') =>
  parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>${vary}${series(spPr)}<c:axId val="1"/><c:axId val="2"/></c:barChart>`
    )
  )!;

const pie = (vary: string, spPr = '') =>
  parseChart(chartXml(`<c:pieChart>${vary}${series(spPr)}</c:pieChart>`))!;

test('a column chart with varyColors colours each point from the palette', () => {
  const svg = renderChart(column('<c:varyColors val="1"/>'));
  expect(svg).toContain('fill="#4F81BD"');
  expect(svg).toContain('fill="#C0504D"');
  expect(svg).toContain('fill="#9BBB59"');
});

test('a column chart without varyColors keeps one series colour', () => {
  const svg = renderChart(column(''));
  expect(svg).toContain('fill="#4F81BD"');
  expect(svg).not.toContain('fill="#C0504D"');
});

test('a pie with varyColors=0 paints every slice in the series colour', () => {
  const svg = renderChart(
    pie(
      '<c:varyColors val="0"/>',
      '<c:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></c:spPr>'
    )
  );
  expect(svg).toContain('fill="#FF0000"');
  expect(svg).not.toContain('fill="#C0504D"');
});

test('a pie without varyColors varies its slices', () => {
  const svg = renderChart(
    pie('', '<c:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></c:spPr>')
  );
  expect(svg).toContain('fill="#FF0000"');
  expect(svg).toContain('fill="#C0504D"');
});

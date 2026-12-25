import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/office-kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/office-kernel/src/document.js';
import { validateCommands } from '../../packages/office-kernel/src/validate-command.js';
import type { DocumentCommand } from '../../packages/office-kernel/src/protocol.js';
import { parseXml, elementsByNs, NS } from '../../packages/office-kernel/src/xml.js';
import { testHost } from './host.js';

function insertSingleSeriesChart(opened: ReturnType<typeof openDocument>, showLegend?: boolean) {
  const slideId = opened.model.slides[0]!.slideId;
  return applyCommands(
    opened,
    [
      {
        type: 'insertChart',
        slideId,
        clientRef: 'chart',
        chartType: 'column',
        title: '趋势',
        ...(showLegend !== undefined ? { showLegend } : {}),
        categories: ['Q1', 'Q2'],
        series: [{ name: '收入', values: [12, 18] }],
        xEmu: 900000,
        yEmu: 1500000,
        cxEmu: 6400000,
        cyEmu: 3000000
      }
    ],
    testHost
  );
}

function chartView(opened: ReturnType<typeof openDocument>, elementId: string) {
  return inspectDocument(opened).slides[0]!.elements.find((item) => item.elementId === elementId)!;
}

test('a single-series chart hides its legend by default and can show it', () => {
  const source = openDocument(createPresentation('图例'), testHost);
  const hidden = insertSingleSeriesChart(source);
  expect(hidden.certificate.f2).toBe('pass');
  const reopenedHidden = openDocument(hidden.output, testHost);
  expect(chartView(reopenedHidden, hidden.allocatedIds.chart!).chart!.showLegend).toBe(false);

  const shown = applyCommands(
    reopenedHidden,
    [
      {
        type: 'setChartData',
        elementId: hidden.allocatedIds.chart!,
        chartType: 'column',
        title: '趋势',
        showLegend: true,
        categories: ['Q1', 'Q2'],
        series: [{ name: '收入', values: [12, 18] }]
      }
    ],
    testHost
  );
  expect(shown.certificate.f2).toBe('pass');
  const reopened = openDocument(shown.output, testHost);
  expect(chartView(reopened, hidden.allocatedIds.chart!).chart!.showLegend).toBe(true);

  const chartPart = [...reopened.parts].find(([name]) =>
    /^ppt\/charts\/chart\d+\.xml$/.test(name)
  )![1];
  expect(elementsByNs(parseXml(chartPart), NS.chart, 'legend').length).toBe(1);
});

test('showLegend false removes a multi-series chart legend', () => {
  const source = openDocument(createPresentation('图例'), testHost);
  const slideId = source.model.slides[0]!.slideId;
  const inserted = applyCommands(
    source,
    [
      {
        type: 'insertChart',
        slideId,
        clientRef: 'chart',
        chartType: 'column',
        categories: ['Q1', 'Q2'],
        series: [
          { name: 'A', values: [1, 2] },
          { name: 'B', values: [2, 3] }
        ],
        xEmu: 900000,
        yEmu: 1500000,
        cxEmu: 6400000,
        cyEmu: 3000000
      }
    ],
    testHost
  );
  expect(inserted.certificate.f2).toBe('pass');
  const reopened = openDocument(inserted.output, testHost);
  expect(chartView(reopened, inserted.allocatedIds.chart!).chart!.showLegend).toBe(true);

  const removed = applyCommands(
    reopened,
    [
      {
        type: 'setChartData',
        elementId: inserted.allocatedIds.chart!,
        chartType: 'column',
        showLegend: false,
        categories: ['Q1', 'Q2'],
        series: [
          { name: 'A', values: [1, 2] },
          { name: 'B', values: [2, 3] }
        ]
      }
    ],
    testHost
  );
  expect(removed.certificate.f2).toBe('pass');
  const final = openDocument(removed.output, testHost);
  expect(chartView(final, inserted.allocatedIds.chart!).chart!.showLegend).toBe(false);
});

test('rejects a non-boolean showLegend', () => {
  const bad = {
    type: 'setChartData',
    elementId: 'x',
    chartType: 'column',
    showLegend: 'yes',
    categories: ['Q1'],
    series: [{ name: 'A', values: [1] }]
  } as unknown as DocumentCommand;
  expect(() => validateCommands([bad])).toThrow();
});

import { attr, directChildren, elementsByNs, NS, type XmlElement } from './xml.js';

export type ChartKind = 'bar' | 'column' | 'line' | 'pie' | 'area' | 'doughnut';
export type ChartLegendPosition = 'bottom' | 'top' | 'left' | 'right' | 'topRight';

export interface ChartTextStyle {
  fontSizePt?: number | undefined;
  color?: string | undefined;
  bold?: boolean | undefined;
  italic?: boolean | undefined;
  fontFamily?: string | undefined;
  eaFontFamily?: string | undefined;
}

/** c:dLblPos: where a bar/column data label sits relative to its mark. */
export type ChartDataLabelPosition =
  'outEnd' | 'inEnd' | 'inBase' | 'ctr' | 'bestFit' | 'top' | 'bottom' | 'left' | 'right';

export interface ChartPointLabel {
  /** c:dLbl/c:delete val="1": suppress this point's label entirely. */
  deleted?: boolean | undefined;
  showValues?: boolean | undefined;
  showPercent?: boolean | undefined;
  showCategoryName?: boolean | undefined;
  showSeriesName?: boolean | undefined;
  /** Separator between label parts (c:separator); " · " when unset. */
  separator?: string | undefined;
  /** c:dLblPos on this point, overriding the block-level position. */
  position?: ChartDataLabelPosition | undefined;
  /** c:dLbl/c:numFmt@formatCode, overriding the block-level number format. */
  format?: string | undefined;
  /** c:dLbl/c:tx: custom label text that replaces the computed value. */
  text?: string | undefined;
  /** c:dLbl/c:txPr/a:bodyPr@rot: this point's label rotation in degrees. */
  rotation?: number | undefined;
  /** c:dLbl/c:spPr/a:solidFill: this point's label background fill. */
  fill?: string | undefined;
  /** c:dLbl/c:spPr/a:ln: this point's label box outline colour. */
  border?: string | undefined;
  /** c:dLbl/c:spPr/a:ln@w: this point's label box outline width in points. */
  borderWidth?: number | undefined;
  /** c:dLbl/c:showLegendKey: a colour swatch precedes this point's label. */
  legendKey?: boolean | undefined;
  style?: ChartTextStyle | undefined;
}

export interface DisplayChart {
  kind: ChartKind;
  title?: string | undefined;
  titleSourceDeleted?: boolean | undefined;
  titleStyle?: ChartTextStyle | undefined;
  /** c:title/c:overlay val="1": the title floats over the plot, reserving no
   *  top band. */
  titleOverlay?: boolean | undefined;
  /** c:title/c:txPr/a:bodyPr@rot: chart title rotation in degrees. */
  titleRotation?: number | undefined;
  /** c:title/c:spPr fill: the title's background box colour. */
  titleFill?: string | undefined;
  /** c:title/c:spPr/a:ln: the title box outline colour. */
  titleBorder?: string | undefined;
  /** c:title/c:spPr/a:ln@w: the title box outline width in points. */
  titleBorderWidth?: number | undefined;
  /** c:title/c:spPr/a:ln/a:prstDash: the title box outline dash pattern. */
  titleBorderDash?: string | undefined;
  highlightCategory?: string | undefined;
  /** c:varyColors: colour each point from the palette instead of the series.
   *  Absent keeps each chart kind's default (bar/column no, pie/doughnut yes). */
  varyColors?: boolean | undefined;
  /** c:grouping: clustered (default) bars sit side by side, stacked bars share
   *  one column per category, percentStacked normalises each category to 100. */
  grouping?: 'clustered' | 'stacked' | 'percentStacked' | 'standard' | undefined;
  /** c:invertIfNegative: a negative bar draws in its inverted fill. */
  invertIfNegative?: boolean | undefined;
  showValues?: boolean | undefined;
  showPercent?: boolean | undefined;
  showCategoryName?: boolean | undefined;
  showSeriesName?: boolean | undefined;
  /** Separator between data-label parts (c:dLbls/c:separator); " · " when unset. */
  dataLabelSeparator?: string | undefined;
  /** c:dLbls/c:numFmt@formatCode: the data-label number format. */
  dataLabelFormat?: string | undefined;
  /** c:dLbls/c:dLblPos: where bar/column data labels sit relative to their mark. */
  dataLabelPosition?: ChartDataLabelPosition | undefined;
  /** c:dLbls/c:showLeaderLines: an outside pie/doughnut label is joined to its
   *  slice by a connector line. Defaults on (c:showLeaderLines val="0" turns it
   *  off). */
  showLeaderLines?: boolean | undefined;
  /** c:dLbls/c:showLegendKey: a small colour swatch precedes each data label. */
  showLegendKey?: boolean | undefined;
  /** c:dLbls/c:leaderLines/c:spPr/a:ln: the outside-label leader line colour. */
  leaderLineColor?: string | undefined;
  /** c:dLbls/c:leaderLines/c:spPr/a:ln@w: the leader line width in points. */
  leaderLineWidth?: number | undefined;
  /** c:dLbls/c:spPr fill: a background box behind each data label. */
  dataLabelFill?: string | undefined;
  /** c:dLbls/c:spPr/a:ln: the data-label box outline colour. */
  dataLabelBorder?: string | undefined;
  /** c:dLbls/c:spPr/a:ln@w: the data-label box outline width in points. */
  dataLabelBorderWidth?: number | undefined;
  /** c:dLbls/c:txPr/a:bodyPr@rot: data-label text rotation in degrees. */
  dataLabelRotation?: number | undefined;
  showMarkers?: boolean | undefined;
  /** c:barChart/c:serLines: a connector line joins each stacked series
   *  boundary across categories. */
  serLines?: boolean | undefined;
  /** c:lineChart/c:dropLines: a vertical line from each point to the axis. */
  dropLines?: boolean | undefined;
  /** c:lineChart/c:hiLowLines: a vertical line spanning each category's
   *  highest and lowest series values. */
  hiLowLines?: boolean | undefined;
  /** c:lineChart/c:upDownBars: a filled bar between two series per category.
   *  upBars/upColor colour a rising bar, downBars/downColor a falling one. */
  upDownBars?: { upColor: string; downColor: string; gapWidth?: number | undefined } | undefined;
  /** Line marker symbol (c:marker/c:symbol@val); 'circle' when unset. */
  markerSymbol?: string | undefined;
  /** Line marker size in points (c:marker/c:size@val); 4px when unset. */
  markerSizePt?: number | undefined;
  /** c:lineChart/c:marker/c:spPr fill: the default marker colour. */
  markerColor?: string | undefined;
  background?: string | undefined;
  /** c:chartSpace/c:spPr/a:ln: the chart-area outline colour. */
  areaBorder?: string | undefined;
  /** c:chartSpace/c:spPr/a:ln@w: the chart-area outline width in points. */
  areaBorderWidth?: number | undefined;
  ink?: string | undefined;
  /** c:chartSpace/c:txPr: the chart-wide default text style (font, size). */
  chartTextStyle?: ChartTextStyle | undefined;
  pointColors?: Record<number, string>;
  /** c:dPt/c:spPr/a:gradFill: per-slice gradient fills, keyed by index. */
  pointGradients?:
    | Record<number, { stops: Array<{ offset: number; color: string }>; angleDeg: number }>
    | undefined;
  /** c:dPt/c:spPr/a:pattFill: per-slice hatch pattern fills, keyed by index. */
  pointPatterns?:
    Record<number, { preset: string; foreground: string; background: string }> | undefined;
  /** c:dPt/c:spPr/a:ln fills on a pie/doughnut slice: per-slice border colours. */
  pointBorders?: Record<number, string> | undefined;
  /** c:explosion on a pie/doughnut slice (c:dPt/c:explosion), as a percent of
   *  the radius pushed outward. A series-wide c:explosion lives in
   *  explosionPercent and applies to slices without their own value. */
  pointExplosion?: Record<number, number> | undefined;
  explosionPercent?: number | undefined;
  showLegend?: boolean;
  /** Series indices hidden from the legend by c:legendEntry/c:delete. */
  hiddenLegendSeries?: number[] | undefined;
  /** c:legend/c:overlay val="1": the legend floats over the plot instead of
   *  reserving a band, so the plot keeps its full height. */
  legendOverlay?: boolean | undefined;
  /** c:legendPos: where the legend band sits. The renderer lays out the top and
   *  bottom bands; left/right and the absent default keep the bottom band. */
  legendPosition?: ChartLegendPosition | undefined;
  legendStyle?: ChartTextStyle | undefined;
  /** c:legend/c:spPr fill: the legend box background. */
  legendFill?: string | undefined;
  /** c:legend/c:spPr/a:ln: the legend box outline colour. */
  legendBorder?: string | undefined;
  /** c:legend/c:spPr/a:ln@w: the legend box outline width in points. */
  legendBorderWidth?: number | undefined;
  /** c:legend/c:spPr/a:ln/a:prstDash: the legend box outline dash pattern. */
  legendBorderDash?: string | undefined;
  axisLabelStyle?: ChartTextStyle | undefined;
  /** c:valAx/c:txPr/a:bodyPr@rot: value-axis tick-label rotation in degrees. */
  axisLabelRotation?: number | undefined;
  categoryLabelStyle?: ChartTextStyle | undefined;
  /** c:catAx/c:txPr/a:bodyPr@rot: category-axis tick-label rotation in degrees. */
  categoryLabelRotation?: number | undefined;
  dataLabelStyle?: ChartTextStyle | undefined;
  pointLabels?: Record<number, ChartPointLabel> | undefined;
  axisLineColor?: string | undefined;
  axisLineWidth?: number | undefined;
  axisLineDash?: string | undefined;
  gridlineColor?: string | undefined;
  gridlineWidth?: number | undefined;
  gridlineDash?: string | undefined;
  /** Category-axis major gridlines (vertical lines on a column chart). */
  showCategoryGridlines?: boolean | undefined;
  categoryGridlineColor?: string | undefined;
  categoryGridlineWidth?: number | undefined;
  categoryGridlineDash?: string | undefined;
  categoryAxisLineColor?: string | undefined;
  categoryAxisLineWidth?: number | undefined;
  categoryAxisLineDash?: string | undefined;
  /** False when c:catAx is deleted (c:delete), hiding the axis and its labels. */
  categoryAxisVisible?: boolean | undefined;
  /** False when c:catAx/c:tickLblPos is "none", hiding only its labels. */
  categoryAxisLabelsVisible?: boolean | undefined;
  /** c:catAx/c:tickLblPos "high": draw the labels at the far end of the plot. */
  categoryLabelAtFarEnd?: boolean | undefined;
  /** c:catAx/c:tickLblPos "low": keep the labels at the plot's low end even when the
   *  axis itself crosses higher up. */
  categoryLabelsAtLow?: boolean | undefined;
  /** c:catAx/c:lblAlgn: category-label alignment within its slot (ctr default). */
  categoryLabelAlign?: 'ctr' | 'l' | 'r' | undefined;
  /** c:catAx/c:lblOffset: distance of the category labels from the axis as a
   *  percentage of the default (100 = default). */
  categoryLabelOffset?: number | undefined;
  /** c:catAx/c:crosses val="max": the value axis crosses the category axis at
   *  its maximum, so on a column chart the value axis moves to the right edge. */
  valueAxisAtMax?: boolean | undefined;
  /** c:valAx/c:crosses val="max": the category axis crosses the value axis at
   *  its maximum, so on a column chart the category axis moves to the top edge. */
  categoryAxisAtMax?: boolean | undefined;
  /** c:valAx/c:crosses val="min": the category axis is pinned to the value
   *  axis's minimum (the bottom edge), overriding the all-negative top rule. */
  categoryAxisAtMin?: boolean | undefined;
  /** c:valAx/c:crossesAt: the value at which the category axis crosses the value
   *  axis, overriding the default zero (a column chart rides the category axis
   *  up to this value). */
  categoryAxisCrossesAt?: number | undefined;
  /** c:valAx/c:crossBetween "midCat": category-axis gridlines and tick marks sit
   *  at the category centres instead of on the boundaries. */
  categoryAxisMidCategory?: boolean | undefined;
  /** c:catAx/c:tickLblSkip: label every nth category (2 = every other one). */
  categoryLabelSkip?: number | undefined;
  /** c:catAx/c:majorTickMark: a stub at each category boundary. */
  categoryTickMark?: 'none' | 'out' | 'in' | 'cross' | undefined;
  /** c:catAx/c:tickMarkSkip: draw a tick mark every nth category (2 = every other). */
  categoryTickMarkSkip?: number | undefined;
  roundedCorners?: boolean | undefined;
  /** c:plotArea/c:spPr fill: the inner plotting rectangle's background. */
  plotAreaFill?: string | undefined;
  /** c:plotArea/c:spPr/a:ln: the plotting rectangle's outline colour. */
  plotAreaBorder?: string | undefined;
  /** c:plotArea/c:spPr/a:ln@w: the plot-area outline width in points. */
  plotAreaBorderWidth?: number | undefined;
  /** c:plotArea/c:spPr/a:ln/a:prstDash: the plot-area outline dash pattern. */
  plotAreaBorderDash?: string | undefined;
  gapWidth?: number | undefined;
  overlap?: number | undefined;
  borderColor?: string | undefined;
  borderWidth?: number | undefined;
  /** c:ser/c:spPr/a:ln/a:prstDash: a pie/doughnut slice border dash pattern. */
  borderDash?: string | undefined;
  /** Doughnut inner radius as a percent of the outer (c:holeSize); 50 when unset. */
  holeSizePercent?: number | undefined;
  /** Pie/doughnut first slice angle in degrees clockwise from 12 o'clock
   *  (c:firstSliceAng); 0 when unset. */
  firstSliceAngle?: number | undefined;
  valueAxis?:
    | {
        min?: number | undefined;
        max?: number | undefined;
        majorUnit?: number | undefined;
        visible: boolean;
        /** False when c:valAx/c:tickLblPos is "none", hiding only its labels. */
        labelsVisible?: boolean | undefined;
        /** c:valAx/c:tickLblPos "high": draw the value labels at the far end of
         *  the category axis instead of next to the value axis. */
        labelsAtFarEnd?: boolean | undefined;
        showGridlines: boolean;
        /** c:valAx/c:minorUnit: the step for faint minor gridlines. */
        minorUnit?: number | undefined;
        /** True when c:valAx/c:minorGridlines draws gridlines between majors. */
        showMinorGridlines?: boolean | undefined;
        /** c:valAx/c:minorGridlines/c:spPr/a:ln: the minor-gridline colour/width/dash. */
        minorGridlineColor?: string | undefined;
        minorGridlineWidth?: number | undefined;
        minorGridlineDash?: string | undefined;
        /** c:valAx/c:minorTickMark: a small stub at each minor unit. */
        minorTickMark?: 'none' | 'out' | 'in' | 'cross' | undefined;
        /** c:majorTickMark: 'none' | 'out' | 'in' | 'cross'. */
        majorTickMark?: 'none' | 'out' | 'in' | 'cross' | undefined;
        /** c:scaling/c:orientation val="maxMin" runs the axis top to bottom. */
        reversed?: boolean | undefined;
        /** c:scaling/c:logBase: the axis runs on a logarithmic scale. */
        logBase?: number | undefined;
        /** c:numFmt@formatCode: the value-axis label format (percent/grouped). */
        formatCode?: string | undefined;
        /** c:dispUnits/c:builtInUnit: the divisor applied to axis labels
         *  (thousands → 1000, millions → 1e6, ...). */
        displayUnit?: number | undefined;
        /** c:dispUnits/c:dispUnitsLbl: the unit caption drawn beside the axis
         *  ("Thousands"), taken from its rich-text run. */
        displayUnitLabel?: string | undefined;
      }
    | undefined;
  categories: string[];
  /** c:catAx/c:scaling/c:orientation val="maxMin" runs categories right to left. */
  categoriesReversed?: boolean | undefined;
  /** c:catAx/c:title: the category-axis caption, when present. */
  categoryAxisTitle?: string | undefined;
  /** c:catAx/c:title/c:txPr/a:bodyPr@rot: caption rotation in degrees. */
  categoryAxisTitleRotation?: number | undefined;
  /** c:catAx/c:title/c:txPr: the category-axis caption's own text style. */
  categoryAxisTitleStyle?: ChartTextStyle | undefined;
  /** c:valAx/c:title: the value-axis caption, when present. */
  valueAxisTitle?: string | undefined;
  /** c:valAx/c:title/c:txPr/a:bodyPr@rot: caption rotation in degrees. */
  valueAxisTitleRotation?: number | undefined;
  /** c:valAx/c:title/c:txPr: the value-axis caption's own text style. */
  valueAxisTitleStyle?: ChartTextStyle | undefined;
  /** Names of the series whose value or category references broke (`#REF!`).
   * Their cached values are a historical snapshot only: the renderer skips
   * them and shows a data-source-deleted notice instead. */
  deletedSources?: string[] | undefined;
  /** c:dispBlanksAs: how a blank cell (a cache gap) is plotted; 'gap' (the
   *  default) breaks the line, 'span' connects across it, 'zero' plots at 0. */
  blankMode?: 'gap' | 'span' | 'zero' | undefined;
  series: Array<{
    name: string;
    values: number[];
    /** Indices whose cache value was a gap (a blank cell), not a real zero. */
    blanks?: number[] | undefined;
    broken?: boolean | undefined;
    color: string;
    width?: number | undefined;
    /** Line dash pattern from a:ln/a:prstDash, when the series is dashed. */
    dash?: string | undefined;
    /** c:ser/c:spPr/a:ln outline: a bar/column border, distinct from the line
     *  series stroke which uses `color`/`width`. */
    outlineColor?: string | undefined;
    outlineWidth?: number | undefined;
    /** c:marker/c:spPr fill: the marker's own colour, distinct from the line. */
    markerColor?: string | undefined;
    /** c:marker/c:spPr/a:ln outline colour, distinct from the marker fill. */
    markerOutlineColor?: string | undefined;
    /** c:marker/c:spPr/a:ln@w outline stroke width in pt. */
    markerOutlineWidth?: number | undefined;
    /** c:invertIfNegative/c:spPr fill: the explicit colour a negative bar takes. */
    negativeColor?: string | undefined;
    /** c:invertIfNegative on this series: its negative bars draw inverted. */
    invertNegative?: boolean | undefined;
    /** c:ser/c:spPr/a:noFill: the series draws outline only, with no fill. */
    noFill?: boolean | undefined;
    /** c:ser/c:spPr/a:gradFill: a gradient fill for the bars/slices. */
    gradient?: { stops: Array<{ offset: number; color: string }>; angleDeg: number } | undefined;
    /** c:ser/c:spPr/a:pattFill: a hatch pattern fill for the bars/slices. */
    pattern?: { preset: string; foreground: string; background: string } | undefined;
    /** c:ser/c:dPt fills: per-point colours on this series, keyed by index. */
    pointColors?: Record<number, string> | undefined;
    /** c:dPt/c:marker: per-point marker overrides, keyed by index. */
    pointMarkers?:
      Record<number, { symbol?: string | undefined; sizePt?: number | undefined }> | undefined;
    /** c:dPt/c:delete val="1": this series' point is removed from the plot. */
    deletedPoints?: number[] | undefined;
    /** c:marker/c:symbol@val on this series; falls back to the chart-level symbol. */
    markerSymbol?: string | undefined;
    /** c:marker/c:size@val on this series, in points. */
    markerSizePt?: number | undefined;
    /** c:marker val="0" or symbol val="none" hides this series' markers. */
    hideMarkers?: boolean | undefined;
    /** c:smooth: draw the line as a smooth curve through its points. Absent
     *  and false keep straight segments. */
    smooth?: boolean | undefined;
    /** Fill opacity (0–1) from a:solidFill/a:srgbClr/a:alpha; absent uses the
     *  renderer's area default. */
    alpha?: number | undefined;
    /** c:errBars: how the whisker half-length is derived. fixedVal reads
     *  c:val as absolute units, stdErr uses the series standard error, stdDev
     *  scales the sample deviation by c:val, percentage scales each point by
     *  c:val percent. c:errBarType picks which side(s) draw: both (default),
     *  plus (above only) or minus (below only). c:noEndCap val="1" omits the
     *  caps at the whisker ends. */
    errorBar?:
      | {
          type: 'fixedVal' | 'stdDev' | 'stdErr' | 'percentage';
          value?: number | undefined;
          direction?: 'both' | 'plus' | 'minus' | undefined;
          noEndCap?: boolean | undefined;
          /** c:errBars/c:spPr/a:ln: the whisker's own line colour/width. */
          color?: string | undefined;
          width?: number | undefined;
        }
      | undefined;
    /** c:trendline: the fit line's type, plus c:order (polynomial) or c:period
     *  (moving average). c:spPr/a:ln gives the line its own colour/width. */
    trendline?:
      | {
          type: 'linear' | 'exp' | 'log' | 'poly' | 'power' | 'movingAvg';
          order?: number | undefined;
          period?: number | undefined;
          color?: string | undefined;
          width?: number | undefined;
          /** c:trendline/c:forward|c:backward: extend the fit N categories past
           *  the last / before the first point. */
          forward?: number | undefined;
          backward?: number | undefined;
          /** c:trendline/c:intercept: pin the fit's y-intercept to this value. */
          intercept?: number | undefined;
          /** c:trendline/c:dispEqn: print the fitted equation on the chart. */
          dispEqn?: boolean | undefined;
          /** c:trendline/c:dispRSqr: print R² beside the equation. */
          dispRSqr?: boolean | undefined;
        }
      | undefined;
  }>;
}

export interface DisplaySmartArt {
  nodes: Array<{ text: string; fill: string }>;
}

const PALETTE = ['#4F81BD', '#C0504D', '#9BBB59', '#8064A2', '#4BACC6', '#F79646'];

/** Per-point palette colour for varyColors, or undefined to keep the series
 *  colour. A chart kind's own default applies when c:varyColors is absent:
 *  bar/column paint one series colour, pie/doughnut vary their slices (the
 *  first slice keeps the series colour, matching the renderer's baseline). */
export function chartPointColor(chart: DisplayChart, index: number): string | undefined {
  const palette = PALETTE[index % PALETTE.length];
  if (chart.kind === 'pie' || chart.kind === 'doughnut') {
    if (chart.varyColors === false) return chart.series[0]?.color;
    if (chart.varyColors === true) return palette;
    return index === 0 ? chart.series[0]?.color : palette;
  }
  return chart.varyColors ? palette : undefined;
}

/** a:prstDash presets mapped to an SVG stroke-dasharray, matching the shape
 *  renderer's fixed gap sequences. */
const CHART_DASH: Record<string, string> = {
  dash: '4 3',
  dot: '1 3',
  sysDash: '3 1',
  sysDot: '1 1',
  sysDashDot: '3 1 1 1',
  sysDashDotDot: '3 1 1 1 1 1',
  lgDash: '8 3',
  lgDashDot: '8 3 1 3',
  lgDashDotDot: '8 3 1 3 1 3'
};

function xmlText(node: XmlElement | undefined): string {
  if (!node) return '';
  let out = '';
  for (const child of node.children) {
    if (child.kind === 'text') out += child.text;
    else if (child.kind === 'element') out += xmlText(child);
  }
  return out;
}

/** A rich title's a:p paragraphs are separate lines. Joining every a:t with no
 *  separator would fuse them; keep each paragraph on its own line. */
function titleText(node: XmlElement | undefined): string {
  if (!node) return '';
  const paragraphs = elementsByNs(node, NS.drawing, 'p');
  if (!paragraphs.length) return xmlText(node);
  return paragraphs
    .map((paragraph) => xmlText(paragraph).trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

/** c:lineChart/c:upDownBars: a filled bar between two series per category. The
 *  up/down bars carry their own fills via c:upBars/c:spPr and c:downBars/c:spPr,
 *  defaulting to PowerPoint's green/red. */
function upDownBarsValue(
  host: XmlElement,
  resolveColor?: ResolveColor
): { upColor: string; downColor: string; gapWidth?: number | undefined } | undefined {
  const node = directChildren(host, NS.chart, 'upDownBars')[0];
  if (!node) return undefined;
  const barFill = (name: string, fallback: string) => {
    const bars = directChildren(node, NS.chart, name)[0];
    // Read spPr's own solidFill, not the a:ln outline's inner solidFill.
    const props = bars && directChildren(bars, NS.chart, 'spPr')[0];
    const fill = props && directChildren(props, NS.drawing, 'solidFill')[0];
    return colorValue(fill, resolveColor) ?? fallback;
  };
  const gap = numberValue(directChildren(node, NS.chart, 'gapWidth')[0]);
  return {
    upColor: barFill('upBars', '#4F81BD'),
    downColor: barFill('downBars', '#C0504D'),
    ...(gap !== undefined ? { gapWidth: gap } : {})
  };
}

/** A cache omits the points for blank cells but keeps each surviving point's
 *  `idx`; reading the list positionally would shift later values onto the wrong
 *  category. Place every point at its idx and pad the gaps with an empty value. */
function cacheValues(host: XmlElement | undefined, tag: 'v'): string[] {
  if (!host) return [];
  const points = elementsByNs(host, NS.chart, 'pt');
  const indexed = points.map((point) => {
    const raw = attr(point, 'idx');
    const index = raw === undefined ? NaN : Number(raw);
    return { index: Number.isInteger(index) && index >= 0 ? index : undefined, point };
  });
  const countNode = directChildren(host, NS.chart, 'ptCount')[0];
  const declared = Number(countNode && attr(countNode, 'val'));
  const declaredSize = Number.isInteger(declared) && declared >= 0 ? declared : 0;
  const highest = indexed.reduce((max, item) => Math.max(max, (item.index ?? 0) + 1), 0);
  const size = Math.min(10000, Math.max(declaredSize, highest));
  if (size === 0) return [];
  const values = new Array<string>(size).fill('');
  indexed.forEach((item, position) => {
    const index = item.index ?? position;
    if (index < size) values[index] = xmlText(directChildren(item.point, NS.chart, tag)[0]);
  });
  return values;
}

function numberValue(node: XmlElement | undefined): number | undefined {
  const raw = node && attr(node, 'val');
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

type ResolveColor = (fill: XmlElement | undefined) => string | undefined;

/** c:varyColors, an on/off element on the plot kind; absent means the chart
 *  kind's own default (bar/column single colour, pie/doughnut per slice). */
function varyColorsValue(host: XmlElement): boolean | undefined {
  const node = directChildren(host, NS.chart, 'varyColors')[0];
  if (!node) return undefined;
  return !['0', 'false'].includes(attr(node, 'val') ?? '1');
}

/** c:invertIfNegative on a bar/column series: a negative bar draws inverted.
 *  Absent leaves it undefined so a series without the element inherits the
 *  chart-level default instead of forcing it off. */
function invertIfNegativeValue(series: XmlElement | undefined): boolean | undefined {
  const node = series && directChildren(series, NS.chart, 'invertIfNegative')[0];
  return node ? !['0', 'false'].includes(attr(node, 'val') ?? '1') : undefined;
}

/** c:dispBlanksAs: 'gap' (default) breaks the line at a blank, 'span' connects
 *  across it, 'zero' plots it at zero. */
function blankModeValue(chartRoot: XmlElement): 'gap' | 'span' | 'zero' {
  const node = elementsByNs(chartRoot, NS.chart, 'dispBlanksAs')[0];
  const value = node ? attr(node, 'val') : undefined;
  return value === 'span' || value === 'zero' ? value : 'gap';
}

/** c:valAx/c:dispUnits/c:builtInUnit@val: the divisor shown on axis labels. */
function displayUnitValue(axis: XmlElement | undefined): number | undefined {
  const dispUnits = axis && directChildren(axis, NS.chart, 'dispUnits')[0];
  const unit = dispUnits && directChildren(dispUnits, NS.chart, 'builtInUnit')[0];
  switch (unit ? attr(unit, 'val') : undefined) {
    case 'hundreds':
      return 100;
    case 'thousands':
      return 1000;
    case 'tenThousands':
      return 10000;
    case 'hundredThousands':
      return 100000;
    case 'millions':
      return 1_000_000;
    case 'tenMillions':
      return 10_000_000;
    case 'hundredMillions':
      return 100_000_000;
    case 'billions':
      return 1_000_000_000;
    case 'trillions':
      return 1_000_000_000_000;
    default:
      return undefined;
  }
}

const BUILT_IN_UNIT_LABELS: Record<string, string> = {
  hundreds: 'Hundreds',
  thousands: 'Thousands',
  tenThousands: 'Ten Thousands',
  hundredThousands: 'Hundred Thousands',
  millions: 'Millions',
  tenMillions: 'Ten Millions',
  hundredMillions: 'Hundred Millions',
  billions: 'Billions',
  trillions: 'Trillions'
};

/** c:dispUnits/c:dispUnitsLbl: the caption drawn beside the unit-scaled axis.
 *  A custom c:tx run overrides the built-in English label; the block without
 *  one still shows the default caption. */
function displayUnitLabelValue(axis: XmlElement | undefined): string | undefined {
  const dispUnits = axis && directChildren(axis, NS.chart, 'dispUnits')[0];
  const label = dispUnits && directChildren(dispUnits, NS.chart, 'dispUnitsLbl')[0];
  if (!label) return undefined;
  const custom = titleText(directChildren(label, NS.chart, 'tx')[0]).trim();
  if (custom) return custom;
  const unit = directChildren(dispUnits!, NS.chart, 'builtInUnit')[0];
  return unit ? BUILT_IN_UNIT_LABELS[attr(unit, 'val') ?? ''] : undefined;
}

/** c:valAx/c:numFmt@formatCode: the value-axis label format, when the author
 *  overrode the linked source format. */
function valueAxisFormat(axis: XmlElement | undefined): string | undefined {
  const node = axis && directChildren(axis, NS.chart, 'numFmt')[0];
  return node ? attr(node, 'formatCode') : undefined;
}

/** c:scaling/c:orientation val="maxMin" reverses an axis; minMax (the default)
 *  keeps it ascending. */
function axisReversed(scaling: XmlElement | undefined): boolean {
  const node = scaling && directChildren(scaling, NS.chart, 'orientation')[0];
  return node ? attr(node, 'val') === 'maxMin' : false;
}

/** c:legend/c:overlay val="1" floats the legend over the plot. */
function legendOverlayValue(legend: XmlElement | undefined): boolean | undefined {
  const node = legend && directChildren(legend, NS.chart, 'overlay')[0];
  return node ? !['0', 'false'].includes(attr(node, 'val') ?? '1') : undefined;
}

/** c:legend/c:legendEntry/c:delete val="1" hides that series from the legend;
 *  returns the hidden series indices. */
function hiddenLegendEntries(legend: XmlElement | undefined): number[] | undefined {
  if (!legend) return undefined;
  const hidden: number[] = [];
  for (const entry of directChildren(legend, NS.chart, 'legendEntry')) {
    const idxNode = directChildren(entry, NS.chart, 'idx')[0];
    const index = idxNode ? Number(attr(idxNode, 'val')) : NaN;
    if (!Number.isInteger(index) || index < 0) continue;
    const del = directChildren(entry, NS.chart, 'delete')[0];
    if (del && !['0', 'false'].includes(attr(del, 'val') ?? '1')) hidden.push(index);
  }
  return hidden.length ? hidden : undefined;
}

/** c:legend/c:legendPos: the legend band position; PowerPoint's default is
 *  bottom. l/r/tr keep the bottom band in this renderer (left/right bands are
 *  not laid out), so only t and b move the legend. */
function legendPositionValue(legend: XmlElement): ChartLegendPosition {
  const node = directChildren(legend, NS.chart, 'legendPos')[0];
  const value = node ? attr(node, 'val') : undefined;
  switch (value) {
    case 't':
      return 'top';
    case 'l':
      return 'left';
    case 'r':
      return 'right';
    case 'tr':
      return 'topRight';
    default:
      return 'bottom';
  }
}

/** c:grouping, the series arrangement for bar/column/line/area charts. */
function groupingValue(
  host: XmlElement
): 'clustered' | 'stacked' | 'percentStacked' | 'standard' | undefined {
  const node = directChildren(host, NS.chart, 'grouping')[0];
  if (!node) return undefined;
  const value = attr(node, 'val');
  return value === 'clustered' || value === 'stacked' || value === 'percentStacked'
    ? value
    : value === 'standard'
      ? 'standard'
      : undefined;
}

function colorValue(node: XmlElement | undefined, resolveColor?: ResolveColor): string | undefined {
  if (!node) return undefined;
  const raw =
    resolveColor?.(node) ?? attr(elementsByNs(node, NS.drawing, 'srgbClr')[0] ?? node, 'val');
  if (!raw) return undefined;
  return /^[0-9A-Fa-f]{6}$/.test(raw) ? `#${raw}` : raw;
}

/** c:ser/c:spPr/a:gradFill: the gradient's colour stops and linear angle.
 *  A gradient with fewer than two resolvable stops cannot be painted. */
function gradientFill(
  node: XmlElement | undefined,
  resolveColor?: ResolveColor
): { stops: Array<{ offset: number; color: string }>; angleDeg: number } | undefined {
  if (!node) return undefined;
  const grad = directChildren(node, NS.drawing, 'gradFill')[0];
  if (!grad) return undefined;
  const list = directChildren(grad, NS.drawing, 'gsLst')[0];
  const stops = (list ? directChildren(list, NS.drawing, 'gs') : [])
    .map((stop) => ({
      offset: Number(attr(stop, 'pos') ?? '0') / 100000,
      color: colorValue(directChildren(stop, NS.drawing, 'srgbClr')[0] ?? stop, resolveColor)
    }))
    .filter((stop): stop is { offset: number; color: string } => Boolean(stop.color))
    .sort((left, right) => left.offset - right.offset);
  if (stops.length < 2) return undefined;
  const linear = directChildren(grad, NS.drawing, 'lin')[0];
  const angleDeg = linear ? Number(attr(linear, 'ang') ?? '0') / 60000 : 0;
  return { stops, angleDeg };
}

/** c:ser/c:spPr/a:pattFill: a hatch pattern's preset name and its foreground
 *  and background colours. A pattern missing either colour cannot be painted. */
function patternFill(
  node: XmlElement | undefined,
  resolveColor?: ResolveColor
): { preset: string; foreground: string; background: string } | undefined {
  if (!node) return undefined;
  const pattern = directChildren(node, NS.drawing, 'pattFill')[0];
  if (!pattern) return undefined;
  const foreground = colorValue(directChildren(pattern, NS.drawing, 'fgClr')[0], resolveColor);
  const background = colorValue(directChildren(pattern, NS.drawing, 'bgClr')[0], resolveColor);
  if (!foreground || !background) return undefined;
  return { preset: attr(pattern, 'prst') ?? 'pct20', foreground, background };
}

function textStyle(
  node: XmlElement | undefined,
  resolveColor?: ResolveColor
): ChartTextStyle | undefined {
  if (!node) return undefined;
  const def =
    elementsByNs(node, NS.drawing, 'defRPr')[0] ?? elementsByNs(node, NS.drawing, 'rPr')[0];
  if (!def) return undefined;
  const style: ChartTextStyle = {};
  const size = attr(def, 'sz');
  if (size) style.fontSizePt = Number(size) / 100;
  const color = colorValue(elementsByNs(def, NS.drawing, 'solidFill')[0], resolveColor);
  if (color) style.color = color;
  const bold = attr(def, 'b');
  if (bold !== undefined) style.bold = ['1', 'true'].includes(bold);
  const italic = attr(def, 'i');
  if (italic !== undefined) style.italic = ['1', 'true'].includes(italic);
  const latin = directChildren(def, NS.drawing, 'latin')[0];
  const family = latin && attr(latin, 'typeface');
  if (family) style.fontFamily = family;
  const ea = directChildren(def, NS.drawing, 'ea')[0];
  const eaFamily = ea && attr(ea, 'typeface');
  if (eaFamily) style.eaFontFamily = eaFamily;
  return Object.keys(style).length ? style : undefined;
}

function lineStyle(
  node: XmlElement | undefined,
  resolveColor?: ResolveColor
): { color?: string | undefined; width?: number | undefined; dash?: string | undefined } {
  const line = node && directChildren(node, NS.drawing, 'ln')[0];
  if (!line) return {};
  const color = colorValue(directChildren(line, NS.drawing, 'solidFill')[0], resolveColor);
  const width = attr(line, 'w');
  const dashNode = directChildren(line, NS.drawing, 'prstDash')[0];
  const dash = dashNode ? CHART_DASH[attr(dashNode, 'val') ?? ''] : undefined;
  return {
    ...(color ? { color } : {}),
    ...(width ? { width: Number(width) / 12700 } : {}),
    ...(dash ? { dash } : {})
  };
}

/** c:majorTickMark@val, defaulting to 'out' (PowerPoint's default). */
function tickMarkValue(axis: XmlElement | undefined): 'none' | 'out' | 'in' | 'cross' {
  const node = axis && directChildren(axis, NS.chart, 'majorTickMark')[0];
  const val = node ? attr(node, 'val') : undefined;
  return val === 'none' || val === 'in' || val === 'cross' ? val : 'out';
}

/** c:minorTickMark@val, defaulting to 'none' (PowerPoint's default). */
function minorTickMarkValue(
  axis: XmlElement | undefined
): 'none' | 'out' | 'in' | 'cross' | undefined {
  const node = axis && directChildren(axis, NS.chart, 'minorTickMark')[0];
  const val = node ? attr(node, 'val') : undefined;
  return val === 'out' || val === 'in' || val === 'cross' ? val : undefined;
}

function hasLabelFlag(node: XmlElement | undefined, name: string): boolean {
  return !!node && directChildren(node, NS.chart, name).length > 0;
}

function labelFlag(node: XmlElement | undefined, name: string): boolean {
  const child = node && directChildren(node, NS.chart, name)[0];
  return !!child && ['1', 'true'].includes(attr(child, 'val') ?? '1');
}

/** c:separator@val: the text between label parts, or undefined when unset. */
function labelSeparator(node: XmlElement | undefined): string | undefined {
  const child = node && directChildren(node, NS.chart, 'separator')[0];
  return child ? (attr(child, 'val') ?? '') : undefined;
}

const DATA_LABEL_POSITIONS = new Set<string>([
  'outEnd',
  'inEnd',
  'inBase',
  'ctr',
  'bestFit',
  'top',
  'bottom',
  'left',
  'right'
]);

/** c:dLblPos@val: the data label's position, or undefined when unset. */
function labelPosition(node: XmlElement | undefined): ChartDataLabelPosition | undefined {
  const child = node && directChildren(node, NS.chart, 'dLblPos')[0];
  const val = child ? attr(child, 'val') : undefined;
  return val && DATA_LABEL_POSITIONS.has(val) ? (val as ChartDataLabelPosition) : undefined;
}

function parseDataLabels(
  host: XmlElement,
  firstSeries: XmlElement | undefined,
  resolveColor?: ResolveColor
): {
  showValues: boolean;
  showPercent: boolean;
  showCategoryName: boolean;
  showSeriesName: boolean;
  separator: string | undefined;
  format: string | undefined;
  position: ChartDataLabelPosition | undefined;
  style: ChartTextStyle | undefined;
  leaderLines: boolean | undefined;
  leaderColor: string | undefined;
  leaderWidth: number | undefined;
  legendKey: boolean;
  fill: string | undefined;
  border: string | undefined;
  borderWidth: number | undefined;
  rotation: number | undefined;
  points: Record<number, ChartPointLabel>;
} {
  const blocks = [
    ...directChildren(host, NS.chart, 'dLbls'),
    ...(firstSeries ? directChildren(firstSeries, NS.chart, 'dLbls') : [])
  ];
  const global = {
    showValues: false,
    showPercent: false,
    showCategoryName: false,
    showSeriesName: false,
    legendKey: false
  };
  let separator: string | undefined;
  let format: string | undefined;
  let position: ChartDataLabelPosition | undefined;
  let style: ChartTextStyle | undefined;
  let leaderLines: boolean | undefined;
  let leaderColor: string | undefined;
  let leaderWidth: number | undefined;
  let fill: string | undefined;
  let border: string | undefined;
  let borderWidth: number | undefined;
  let rotation: number | undefined;
  const points: Record<number, ChartPointLabel> = {};
  for (const block of blocks) {
    // c:dLbls/c:delete val="1" turns every label off for the series, overriding
    // any show* flags still present.
    const blockDeleted = labelFlag(block, 'delete') === true;
    const defaults = {
      showValues: !blockDeleted && labelFlag(block, 'showVal'),
      showPercent: !blockDeleted && labelFlag(block, 'showPercent'),
      showCategoryName: !blockDeleted && labelFlag(block, 'showCatName'),
      showSeriesName: !blockDeleted && labelFlag(block, 'showSerName')
    };
    const blockSeparator = labelSeparator(block) ?? separator;
    const numFmt = directChildren(block, NS.chart, 'numFmt')[0];
    const blockFormat = (numFmt && attr(numFmt, 'formatCode')) ?? format;
    const blockPosition = labelPosition(block) ?? position;
    const blockStyle = textStyle(directChildren(block, NS.chart, 'txPr')[0], resolveColor) ?? style;
    const blockLeaderLines = hasLabelFlag(block, 'showLeaderLines')
      ? labelFlag(block, 'showLeaderLines')
      : leaderLines;
    // Block-level settings apply to every label that has no c:dLbl entry of its
    // own, so read them whether or not the block also carries per-point entries.
    global.showValues ||= defaults.showValues;
    global.showPercent ||= defaults.showPercent;
    global.showCategoryName ||= defaults.showCategoryName;
    global.showSeriesName ||= defaults.showSeriesName;
    global.legendKey ||= labelFlag(block, 'showLegendKey');
    separator = blockSeparator;
    format = blockFormat;
    position = blockPosition;
    style = blockStyle;
    leaderLines = blockLeaderLines;
    // c:dLbls/c:leaderLines/c:spPr/a:ln styles the outside-label connector.
    const leaderNode = directChildren(block, NS.chart, 'leaderLines')[0];
    const leaderProps = leaderNode && directChildren(leaderNode, NS.chart, 'spPr')[0];
    const leaderLine = lineStyle(leaderProps, resolveColor);
    leaderColor = leaderLine.color ?? leaderColor;
    leaderWidth = leaderLine.width ?? leaderWidth;
    const blockSpPr = directChildren(block, NS.chart, 'spPr')[0];
    // Read the fill from spPr's own solidFill, not the a:ln outline's inner
    // solidFill (which is the border colour).
    const blockFill = blockSpPr && directChildren(blockSpPr, NS.drawing, 'solidFill')[0];
    fill = colorValue(blockFill, resolveColor) ?? fill;
    // c:dLbls/c:spPr/a:ln outlines the label boxes; its w is the stroke width.
    const blockLine = lineStyle(blockSpPr, resolveColor);
    border = blockLine.color ?? border;
    borderWidth = blockLine.width ?? borderWidth;
    // c:txPr/a:bodyPr@rot rotates the data-label text (1/60000 degree).
    const blockTxPr = directChildren(block, NS.chart, 'txPr')[0];
    const blockBodyPr = blockTxPr && elementsByNs(blockTxPr, NS.drawing, 'bodyPr')[0];
    const blockRotRaw = blockBodyPr && attr(blockBodyPr, 'rot');
    const blockRot = blockRotRaw !== undefined ? Number(blockRotRaw) : NaN;
    if (Number.isFinite(blockRot)) rotation = blockRot / 60000;
    const entries = directChildren(block, NS.chart, 'dLbl');
    for (const entry of entries) {
      const index = Number(attr(directChildren(entry, NS.chart, 'idx')[0] ?? entry, 'val'));
      if (!Number.isInteger(index) || index < 0) continue;
      const entrySeparator = labelSeparator(entry) ?? blockSeparator;
      const entryPosition = labelPosition(entry) ?? blockPosition;
      const entryNumFmt = directChildren(entry, NS.chart, 'numFmt')[0];
      const entryFormat = entryNumFmt ? attr(entryNumFmt, 'formatCode') : undefined;
      // c:dLbl/c:tx carries custom label text (a rich run) for this point.
      const entryTx = directChildren(entry, NS.chart, 'tx')[0];
      const entryText = entryTx ? titleText(entryTx).trim() : '';
      // c:dLbl/c:txPr/a:bodyPr@rot rotates this point's label (1/60000 degree).
      const entryTxPr = directChildren(entry, NS.chart, 'txPr')[0];
      const entryBodyPr = entryTxPr && elementsByNs(entryTxPr, NS.drawing, 'bodyPr')[0];
      const entryRotRaw = entryBodyPr && attr(entryBodyPr, 'rot');
      const entryRot = entryRotRaw !== undefined ? Number(entryRotRaw) : NaN;
      const entryRotation = Number.isFinite(entryRot) ? entryRot / 60000 : undefined;
      // c:delete val="1" on the entry turns that point's label off outright.
      const deleted = labelFlag(entry, 'delete') === true;
      // c:dLbl/c:spPr/a:solidFill paints this point's label background; a:ln
      // outlines it.
      const entrySpPr = directChildren(entry, NS.chart, 'spPr')[0];
      const entryFill = entrySpPr
        ? colorValue(directChildren(entrySpPr, NS.drawing, 'solidFill')[0], resolveColor)
        : undefined;
      const entryLine = lineStyle(entrySpPr, resolveColor);
      const entryBorder = entryLine.color;
      const entryBorderWidth = entryLine.width;
      points[index] = {
        ...(deleted ? { deleted: true } : {}),
        showValues: deleted
          ? false
          : hasLabelFlag(entry, 'showVal')
            ? labelFlag(entry, 'showVal')
            : defaults.showValues,
        showPercent: deleted
          ? false
          : hasLabelFlag(entry, 'showPercent')
            ? labelFlag(entry, 'showPercent')
            : defaults.showPercent,
        showCategoryName: deleted
          ? false
          : hasLabelFlag(entry, 'showCatName')
            ? labelFlag(entry, 'showCatName')
            : defaults.showCategoryName,
        showSeriesName: deleted
          ? false
          : hasLabelFlag(entry, 'showSerName')
            ? labelFlag(entry, 'showSerName')
            : defaults.showSeriesName,
        ...(entrySeparator !== undefined ? { separator: entrySeparator } : {}),
        ...(entryPosition !== undefined ? { position: entryPosition } : {}),
        ...(entryFormat !== undefined ? { format: entryFormat } : {}),
        ...(entryText ? { text: entryText } : {}),
        ...(entryRotation !== undefined ? { rotation: entryRotation } : {}),
        ...(entryFill !== undefined ? { fill: entryFill } : {}),
        ...(entryBorder ? { border: entryBorder } : {}),
        ...(entryBorderWidth ? { borderWidth: entryBorderWidth } : {}),
        ...(hasLabelFlag(entry, 'showLegendKey')
          ? { legendKey: labelFlag(entry, 'showLegendKey') }
          : {}),
        style: textStyle(directChildren(entry, NS.chart, 'txPr')[0], resolveColor) ?? blockStyle
      };
    }
  }
  for (const point of Object.values(points)) {
    global.showValues ||= point.showValues === true;
    global.showPercent ||= point.showPercent === true;
    global.showCategoryName ||= point.showCategoryName === true;
    global.showSeriesName ||= point.showSeriesName === true;
    separator ??= point.separator;
    position ??= point.position;
  }
  return {
    ...global,
    separator,
    format,
    position,
    style,
    leaderLines,
    leaderColor,
    leaderWidth,
    fill,
    border,
    borderWidth,
    rotation,
    points
  };
}

function seriesOf(
  plot: XmlElement,
  kind: ChartKind,
  resolveColor?: ResolveColor
): DisplayChart['series'] {
  return elementsByNs(plot, NS.chart, 'ser')
    .map((series, index) => {
      const tx = elementsByNs(series, NS.chart, 'tx')[0];
      // A series name is a c:tx/c:v, a c:tx/c:strRef/c:strCache, or rich text
      // c:tx/c:rich/a:p/a:r/a:t. The direct c:v read returns '' (not undefined)
      // when absent, so a `??` chain short-circuits before the rich fallback;
      // use `||` to fall through empty results.
      const name =
        cacheValues(tx && elementsByNs(tx, NS.chart, 'strCache')[0], 'v')[0] ||
        xmlText(tx && directChildren(tx, NS.chart, 'v')[0]) ||
        titleText(tx && directChildren(tx, NS.chart, 'rich')[0]) ||
        `系列 ${index + 1}`;
      // A `#REF!` in a series value or category reference means the source
      // range is gone - usually the worksheet it read was deleted. Excel keeps
      // the cached values in the file as a historical snapshot, but they must
      // never be drawn as current data again: the series renders empty and
      // the chart carries a data-source-deleted notice instead.
      const broken =
        brokenReference(elementsByNs(series, NS.chart, 'val')[0]) ||
        brokenReference(elementsByNs(series, NS.chart, 'cat')[0]);
      // cacheValues pads a blank cell with an empty string; keep those indices
      // so dispBlanksAs can decide whether the blank breaks, spans or zeros.
      const rawValues = broken
        ? []
        : cacheValues(
            elementsByNs(series, NS.chart, 'numCache')[0] ??
              elementsByNs(series, NS.chart, 'val')[0],
            'v'
          );
      const blanks: number[] = [];
      const values = rawValues.map((item, at) => {
        if (item === '') {
          blanks.push(at);
          return 0;
        }
        const value = Number(item);
        return Number.isFinite(value) ? value : 0;
      });
      const properties = directChildren(series, NS.chart, 'spPr')[0];
      const fill = properties && directChildren(properties, NS.drawing, 'solidFill')[0];
      const line = properties && directChildren(properties, NS.drawing, 'ln')[0];
      const lineFill = line && directChildren(line, NS.drawing, 'solidFill')[0];
      // c:ser/c:spPr/a:noFill: a bar/column with no fill draws outline only.
      const noFill = !!properties && directChildren(properties, NS.drawing, 'noFill').length > 0;
      // c:ser/c:spPr/a:gradFill paints the bars with a gradient.
      const gradient = gradientFill(properties, resolveColor);
      // c:ser/c:spPr/a:pattFill paints the bars with a hatch pattern.
      const pattern = patternFill(properties, resolveColor);
      const marker = directChildren(series, NS.chart, 'marker')[0];
      const markerProps = marker && directChildren(marker, NS.chart, 'spPr')[0];
      const markerFill = markerProps && directChildren(markerProps, NS.drawing, 'solidFill')[0];
      // c:marker/c:spPr/a:ln is the marker's own outline, distinct from its fill.
      const markerLine = markerProps && directChildren(markerProps, NS.drawing, 'ln')[0];
      const markerLineFill = markerLine && directChildren(markerLine, NS.drawing, 'solidFill')[0];
      const seriesMarkerSymbol = marker && directChildren(marker, NS.chart, 'symbol')[0];
      const seriesMarkerSymbolName = seriesMarkerSymbol
        ? attr(seriesMarkerSymbol, 'val')
        : undefined;
      const seriesMarkerSize = marker
        ? numberValue(directChildren(marker, NS.chart, 'size')[0])
        : undefined;
      // c:marker val="0" or symbol val="none" hides this series' markers only.
      const seriesMarkerHidden =
        !!marker &&
        (['0', 'false'].includes(attr(marker, 'val') ?? '') ||
          (seriesMarkerSymbolName !== undefined && seriesMarkerSymbolName === 'none'));
      // A line series draws its stroke from a:ln; the spPr solidFill is the
      // unused area fill. Other kinds fill from spPr and outline from a:ln.
      const lineKind = kind === 'line';
      const colorNode = (lineKind ? lineFill : fill) ?? lineFill ?? fill ?? markerFill;
      const color =
        colorNode && attr(elementsByNs(colorNode, NS.drawing, 'srgbClr')[0] ?? colorNode, 'val');
      const width = line && attr(line, 'w');
      const dashNode = line && directChildren(line, NS.drawing, 'prstDash')[0];
      const dash = dashNode ? CHART_DASH[attr(dashNode, 'val') ?? ''] : undefined;
      // The a:ln outline of a bar/column: its fill is the border colour, its w
      // the border width. A line series reuses the same a:ln as its stroke, so
      // this only reaches the bar/column renderer.
      const outlineColor = colorValue(lineFill, resolveColor);
      const markerColor = colorValue(markerFill, resolveColor);
      const markerOutline = colorValue(markerLineFill, resolveColor);
      const markerOutlineWidth = markerLine && attr(markerLine, 'w');
      // c:invertIfNegative/c:spPr names the explicit fill a negative bar takes.
      const invertNode = directChildren(series, NS.chart, 'invertIfNegative')[0];
      const invertProps = invertNode && directChildren(invertNode, NS.chart, 'spPr')[0];
      const negativeColor = colorValue(
        invertProps && directChildren(invertProps, NS.drawing, 'solidFill')[0],
        resolveColor
      );
      const invertNegative = invertIfNegativeValue(series);
      // a:solidFill/a:srgbClr/a:alpha@val is the remaining opacity in 1/100000.
      const alphaNode = colorNode && elementsByNs(colorNode, NS.drawing, 'alpha')[0];
      const alphaVal = alphaNode ? Number(attr(alphaNode, 'val')) : NaN;
      const alpha = Number.isFinite(alphaVal)
        ? Math.min(1, Math.max(0, alphaVal / 100000))
        : undefined;
      // c:smooth draws the line as a curve; an explicit 0 keeps straight
      // segments, and absent leaves it undefined so the default (straight)
      // applies. PowerPoint's own line charts write smooth val="0".
      const smoothNode = directChildren(series, NS.chart, 'smooth')[0];
      const smooth = smoothNode
        ? !['0', 'false'].includes(attr(smoothNode, 'val') ?? '1')
        : undefined;
      // c:errBars draws a whisker with caps at each point. c:errValType picks
      // how the half-length derives; c:val is the fixed amount, the deviation
      // multiplier or the percentage, depending on the type.
      const errBarsNode = directChildren(series, NS.chart, 'errBars')[0];
      const errBarsTypeNode = errBarsNode && directChildren(errBarsNode, NS.chart, 'errValType')[0];
      const errBarsType = errBarsTypeNode ? attr(errBarsTypeNode, 'val') : undefined;
      const errorBarValue = errBarsNode
        ? numberValue(directChildren(errBarsNode, NS.chart, 'val')[0])
        : undefined;
      const errorBarType: 'fixedVal' | 'stdDev' | 'stdErr' | 'percentage' | undefined =
        errBarsType === 'fixedVal' ||
        errBarsType === 'stdDev' ||
        errBarsType === 'stdErr' ||
        errBarsType === 'percentage'
          ? errBarsType
          : undefined;
      // c:errBarType "plus"/"minus" draws a one-sided whisker; "both" is default.
      const errBarTypeNode = errBarsNode && directChildren(errBarsNode, NS.chart, 'errBarType')[0];
      const errBarDirectionRaw = errBarTypeNode ? attr(errBarTypeNode, 'val') : undefined;
      const errBarDirection: 'both' | 'plus' | 'minus' | undefined =
        errBarDirectionRaw === 'plus' || errBarDirectionRaw === 'minus'
          ? errBarDirectionRaw
          : undefined;
      // c:noEndCap val="1" omits the caps at the whisker ends.
      const noEndCapNode = errBarsNode && directChildren(errBarsNode, NS.chart, 'noEndCap')[0];
      const noEndCap = !!noEndCapNode && !['0', 'false'].includes(attr(noEndCapNode, 'val') ?? '1');
      // c:errBars/c:spPr/a:ln colours the whisker independently of the series.
      const errBarsProps = errBarsNode && directChildren(errBarsNode, NS.chart, 'spPr')[0];
      const errBarsLine = lineStyle(errBarsProps, resolveColor);
      const errorBar = errorBarType
        ? {
            type: errorBarType,
            value: errorBarValue,
            ...(errBarDirection !== undefined ? { direction: errBarDirection } : {}),
            ...(noEndCap ? { noEndCap } : {}),
            ...(errBarsLine.color ? { color: errBarsLine.color } : {}),
            ...(errBarsLine.width ? { width: errBarsLine.width } : {})
          }
        : undefined;
      // c:trendline/c:trendlineType picks the fit: linear, exp, log, poly,
      // power or movingAvg. c:order is the polynomial degree, c:period the
      // moving-average window.
      const trendlineNode = directChildren(series, NS.chart, 'trendline')[0];
      const trendlineTypeNode =
        trendlineNode && directChildren(trendlineNode, NS.chart, 'trendlineType')[0];
      const trendlineType = trendlineTypeNode ? attr(trendlineTypeNode, 'val') : undefined;
      const trendlineKind: 'linear' | 'exp' | 'log' | 'poly' | 'power' | 'movingAvg' | undefined =
        trendlineType === 'linear' ||
        trendlineType === 'exp' ||
        trendlineType === 'log' ||
        trendlineType === 'poly' ||
        trendlineType === 'power' ||
        trendlineType === 'movingAvg'
          ? trendlineType
          : undefined;
      // c:trendline/c:spPr/a:ln gives the line its own colour/width.
      const trendlineProps = trendlineNode && directChildren(trendlineNode, NS.chart, 'spPr')[0];
      const trendlineLine = lineStyle(trendlineProps, resolveColor);
      // c:forward/c:backward extend the fit N categories past/before the data.
      const trendForward = numberValue(
        trendlineNode && directChildren(trendlineNode, NS.chart, 'forward')[0]
      );
      const trendBackward = numberValue(
        trendlineNode && directChildren(trendlineNode, NS.chart, 'backward')[0]
      );
      const trendIntercept = numberValue(
        trendlineNode && directChildren(trendlineNode, NS.chart, 'intercept')[0]
      );
      // c:dispEqn/c:dispRSqr print the fitted equation and R² on the chart.
      const trendDispEqnNode =
        trendlineNode && directChildren(trendlineNode, NS.chart, 'dispEqn')[0];
      const trendDispRSqrNode =
        trendlineNode && directChildren(trendlineNode, NS.chart, 'dispRSqr')[0];
      const trendDispEqn =
        !!trendDispEqnNode && !['0', 'false'].includes(attr(trendDispEqnNode, 'val') ?? '1');
      const trendDispRSqr =
        !!trendDispRSqrNode && !['0', 'false'].includes(attr(trendDispRSqrNode, 'val') ?? '1');
      const trendline = trendlineKind
        ? {
            type: trendlineKind,
            order: numberValue(
              trendlineNode && directChildren(trendlineNode, NS.chart, 'order')[0]
            ),
            period: numberValue(
              trendlineNode && directChildren(trendlineNode, NS.chart, 'period')[0]
            ),
            ...(trendlineLine.color ? { color: trendlineLine.color } : {}),
            ...(trendlineLine.width ? { width: trendlineLine.width } : {}),
            ...(trendForward !== undefined ? { forward: trendForward } : {}),
            ...(trendBackward !== undefined ? { backward: trendBackward } : {}),
            ...(trendIntercept !== undefined ? { intercept: trendIntercept } : {}),
            ...(trendDispEqn ? { dispEqn: true } : {}),
            ...(trendDispRSqr ? { dispRSqr: true } : {})
          }
        : undefined;
      // c:dPt on this series colours individual points (keyed by idx). Reading
      // only the first series' dPt dropped later series' point overrides.
      const seriesPointColors: Record<number, string> = {};
      const seriesPointMarkers: Record<
        number,
        { symbol?: string | undefined; sizePt?: number | undefined }
      > = {};
      const deletedPoints: number[] = [];
      for (const point of directChildren(series, NS.chart, 'dPt')) {
        const pointIndex = directChildren(point, NS.chart, 'idx')[0];
        // Read the fill from dPt's own spPr direct solidFill, not a descendant
        // search (which would pick up the a:ln border's inner solidFill).
        const pointProps = directChildren(point, NS.chart, 'spPr')[0];
        const pointFill = pointProps && directChildren(pointProps, NS.drawing, 'solidFill')[0];
        const pointColor = colorValue(pointFill, resolveColor);
        if (pointIndex && pointColor)
          seriesPointColors[Number(attr(pointIndex, 'val'))] = pointColor;
        // c:dPt/c:marker overrides this point's marker symbol/size.
        const pointMarker = directChildren(point, NS.chart, 'marker')[0];
        if (pointIndex && pointMarker) {
          const symbolNode = directChildren(pointMarker, NS.chart, 'symbol')[0];
          const symbol = symbolNode ? attr(symbolNode, 'val') : undefined;
          const sizePt = numberValue(directChildren(pointMarker, NS.chart, 'size')[0]);
          if (symbol !== undefined || sizePt !== undefined) {
            seriesPointMarkers[Number(attr(pointIndex, 'val'))] = {
              ...(symbol !== undefined ? { symbol } : {}),
              ...(sizePt !== undefined ? { sizePt } : {})
            };
          }
        }
        // c:dPt/c:delete val="1" removes this point from the series.
        const pointDelete = directChildren(point, NS.chart, 'delete')[0];
        if (pointIndex && pointDelete && !['0', 'false'].includes(attr(pointDelete, 'val') ?? '1'))
          deletedPoints.push(Number(attr(pointIndex, 'val')));
      }
      return {
        name: name.trim() || `系列 ${index + 1}`,
        values,
        ...(blanks.length ? { blanks } : {}),
        broken,
        color:
          colorValue(colorNode, resolveColor) ??
          (color && /^[0-9A-Fa-f]{6}$/.test(color)
            ? `#${color}`
            : PALETTE[index % PALETTE.length]!),
        ...(width ? { width: Number(width) / 12700 } : {}),
        ...(dash ? { dash } : {}),
        ...(outlineColor ? { outlineColor } : {}),
        ...(width ? { outlineWidth: Number(width) / 12700 } : {}),
        ...(markerColor ? { markerColor } : {}),
        ...(markerOutline ? { markerOutlineColor: markerOutline } : {}),
        ...(markerOutlineWidth ? { markerOutlineWidth: Number(markerOutlineWidth) / 12700 } : {}),
        ...(negativeColor ? { negativeColor } : {}),
        ...(invertNegative !== undefined ? { invertNegative } : {}),
        ...(noFill ? { noFill: true } : {}),
        ...(gradient ? { gradient } : {}),
        ...(pattern ? { pattern } : {}),
        ...(Object.keys(seriesPointColors).length ? { pointColors: seriesPointColors } : {}),
        ...(Object.keys(seriesPointMarkers).length ? { pointMarkers: seriesPointMarkers } : {}),
        ...(deletedPoints.length ? { deletedPoints } : {}),
        ...(seriesMarkerSymbolName ? { markerSymbol: seriesMarkerSymbolName } : {}),
        ...(seriesMarkerSize !== undefined ? { markerSizePt: seriesMarkerSize } : {}),
        ...(seriesMarkerHidden ? { hideMarkers: true } : {}),
        ...(alpha !== undefined ? { alpha } : {}),
        ...(errorBar !== undefined ? { errorBar } : {}),
        ...(trendline ? { trendline } : {}),
        ...(smooth !== undefined ? { smooth } : {})
      };
    })
    .filter((series) => series.values.length > 0 || series.broken === true);
}

/** Whether a reference host (series values, categories, title) carries a
 * `#REF!` formula: the range it read no longer exists. */
function brokenReference(host: XmlElement | undefined): boolean {
  if (!host) return false;
  for (const formula of elementsByNs(host, NS.chart, 'f'))
    // Quoted sheet names, string literals and external workbook names can
    // contain the same text without carrying an Excel reference error.
    if (
      xmlText(formula)
        .replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|\[[^\]]*\]/g, '')
        .includes('#REF!')
    )
      return true;
  return false;
}

export function parseChart(
  chartRoot: XmlElement,
  resolveColor?: ResolveColor
): DisplayChart | undefined {
  const plot = elementsByNs(chartRoot, NS.chart, 'plotArea')[0];
  if (!plot) return undefined;
  const kinds: Array<[string, ChartKind]> = [
    ['barChart', 'bar'],
    ['bar3DChart', 'bar'],
    ['lineChart', 'line'],
    ['line3DChart', 'line'],
    ['pieChart', 'pie'],
    ['pie3DChart', 'pie'],
    ['doughnutChart', 'doughnut'],
    ['areaChart', 'area'],
    ['area3DChart', 'area'],
    ['colChart', 'column']
  ];
  let kind: ChartKind | undefined;
  let host: XmlElement | undefined;
  for (const [name, next] of kinds) {
    const node = directChildren(plot, NS.chart, name)[0] ?? elementsByNs(plot, NS.chart, name)[0];
    if (node) {
      kind =
        name === 'barChart' || name === 'bar3DChart'
          ? attr(directChildren(node, NS.chart, 'barDir')[0] ?? node, 'val') === 'col'
            ? 'column'
            : next
          : next;
      host = node;
      break;
    }
  }
  if (!kind || !host) return undefined;
  if (kind === 'bar') {
    const dir = attr(directChildren(host, NS.chart, 'barDir')[0] ?? host, 'val');
    if (dir === 'col') kind = 'column';
  }
  const series = seriesOf(host, kind, resolveColor);
  if (!series.length) return undefined;
  const firstSeries = elementsByNs(host, NS.chart, 'ser')[0];
  const categoryHost = firstSeries && elementsByNs(firstSeries, NS.chart, 'cat')[0];
  const categories = brokenReference(categoryHost)
    ? []
    : cacheValues(
        categoryHost && (elementsByNs(categoryHost, NS.chart, 'strCache')[0] ?? categoryHost),
        'v'
      );
  const width = Math.max(...series.map((item) => item.values.length), categories.length);
  // c:chart/c:title is the chart title. Axis captions are c:catAx/c:title and
  // c:valAx/c:title, which are nested deeper; searching descendants would pick
  // an axis caption up as the chart title and draw it twice.
  const chartNode = elementsByNs(chartRoot, NS.chart, 'chart')[0];
  const titleNode = chartNode && directChildren(chartNode, NS.chart, 'title')[0];
  // c:autoTitleDeleted val="1" means the auto title is gone; a stale <c:title>
  // left behind must not be drawn as the current title.
  const autoTitleDeleted = chartNode && directChildren(chartNode, NS.chart, 'autoTitleDeleted')[0];
  const titleDeleted =
    !!autoTitleDeleted && !['0', 'false'].includes(attr(autoTitleDeleted, 'val') ?? '1');
  // A title that read the deleted range keeps only its cached text; drawing
  // that text as the current title would present stale data, so a broken
  // title reference drops the title and the chart keeps the notice instead.
  const titleBroken = brokenReference(titleNode);
  const title = titleDeleted || titleBroken ? undefined : titleText(titleNode).trim() || undefined;
  const titleStyle = textStyle(titleNode, resolveColor);
  // c:title/c:txPr/a:bodyPr@rot rotates the whole title (1/60000 degree).
  const titleBodyPr = titleNode && elementsByNs(titleNode, NS.drawing, 'bodyPr')[0];
  const titleRotRaw = titleBodyPr && attr(titleBodyPr, 'rot');
  const titleRotNum = titleRotRaw !== undefined ? Number(titleRotRaw) : NaN;
  const titleRotation = Number.isFinite(titleRotNum) ? titleRotNum / 60000 : undefined;
  // c:title/c:overlay val="1" floats the title over the plot.
  const titleOverlayNode = titleNode && directChildren(titleNode, NS.chart, 'overlay')[0];
  const titleOverlay = titleOverlayNode
    ? !['0', 'false'].includes(attr(titleOverlayNode, 'val') ?? '1')
    : undefined;
  // c:title/c:spPr fills/outlines the title text box.
  const titleProps = titleNode && directChildren(titleNode, NS.chart, 'spPr')[0];
  const titleFill = colorValue(
    titleProps && directChildren(titleProps, NS.drawing, 'solidFill')[0],
    resolveColor
  );
  const titleLine = lineStyle(titleProps, resolveColor);
  const titleBorder = titleLine.color;
  const dataLabels = parseDataLabels(host, firstSeries, resolveColor);
  const hasLabels =
    directChildren(host, NS.chart, 'dLbls').length > 0 ||
    !!(firstSeries && directChildren(firstSeries, NS.chart, 'dLbls').length > 0);
  // PowerPoint writes a dLbls block with every flag disabled when the author
  // explicitly turned data labels off. Only default to percentages when the
  // chart does not declare labels at all.
  const showPercent =
    dataLabels.showPercent || (!hasLabels && (kind === 'pie' || kind === 'doughnut'));
  const seriesPaint = firstSeries && directChildren(firstSeries, NS.chart, 'spPr')[0];
  const scheme = (node: XmlElement | undefined) =>
    node && attr(elementsByNs(node, NS.drawing, 'schemeClr')[0] ?? node, 'val');
  const overrides = firstSeries ? directChildren(firstSeries, NS.chart, 'dPt') : [];
  const emphasis =
    overrides.length === 1 &&
    scheme(seriesPaint) === 'accent4' &&
    scheme(overrides[0]) === 'accent1'
      ? directChildren(overrides[0]!, NS.chart, 'idx')[0]
      : undefined;
  const pointColors: Record<number, string> = {};
  const pointGradients: Record<
    number,
    { stops: Array<{ offset: number; color: string }>; angleDeg: number }
  > = {};
  const pointPatterns: Record<number, { preset: string; foreground: string; background: string }> =
    {};
  const pointBorders: Record<number, string> = {};
  const pointExplosion: Record<number, number> = {};
  const seriesExplosion =
    kind === 'pie' || kind === 'doughnut'
      ? numberValue(directChildren(firstSeries ?? host, NS.chart, 'explosion')[0])
      : undefined;
  for (const point of overrides) {
    const index = directChildren(point, NS.chart, 'idx')[0];
    // Read the fill from the dPt's own spPr direct solidFill, not a descendant
    // search (which would pick up the a:ln border's inner solidFill).
    const pointProps = directChildren(point, NS.chart, 'spPr')[0];
    const fill = pointProps && directChildren(pointProps, NS.drawing, 'solidFill')[0];
    // colorValue falls back to a direct srgbClr when no theme resolver is set
    // (the xlsx chart preview path passes none), so the slice fill still shows.
    const color = colorValue(fill, resolveColor);
    if (index && color) pointColors[Number(attr(index, 'val'))] = color;
    // c:dPt/c:spPr/a:gradFill or a:pattFill paints this slice with a gradient
    // or hatch pattern.
    const pointGradient = gradientFill(pointProps, resolveColor);
    if (index && pointGradient) pointGradients[Number(attr(index, 'val'))] = pointGradient;
    const pointPattern = patternFill(pointProps, resolveColor);
    if (index && pointPattern) pointPatterns[Number(attr(index, 'val'))] = pointPattern;
    // c:dPt/c:spPr/a:ln fills the slice's own border, overriding the series.
    const pointLine = pointProps && directChildren(pointProps, NS.drawing, 'ln')[0];
    const pointBorder = colorValue(
      pointLine && directChildren(pointLine, NS.drawing, 'solidFill')[0],
      resolveColor
    );
    if (index && pointBorder) pointBorders[Number(attr(index, 'val'))] = pointBorder;
    const explosion = numberValue(directChildren(point, NS.chart, 'explosion')[0]);
    if (index && explosion !== undefined) pointExplosion[Number(attr(index, 'val'))] = explosion;
  }
  const props = directChildren(chartRoot, NS.chart, 'spPr')[0];
  // c:chartSpace/c:spPr/a:ln outlines the whole chart area.
  const areaLine = lineStyle(props, resolveColor);
  const textProps = directChildren(chartRoot, NS.chart, 'txPr')[0];
  // c:plotArea/c:spPr fills/outlines the inner plotting rectangle, distinct from
  // the chart-area fill on c:chartSpace/c:spPr.
  const plotProps = directChildren(plot, NS.chart, 'spPr')[0];
  const plotFill = plotProps
    ? colorValue(directChildren(plotProps, NS.drawing, 'solidFill')[0], resolveColor)
    : undefined;
  const plotLine = lineStyle(plotProps, resolveColor);
  const chartTextStyle = textStyle(textProps, resolveColor);
  const legendNode = elementsByNs(chartRoot, NS.chart, 'legend')[0];
  const legendStyle = textStyle(
    legendNode && directChildren(legendNode, NS.chart, 'txPr')[0],
    resolveColor
  );
  // c:legend/c:spPr fills/outlines the legend box.
  const legendProps = legendNode && directChildren(legendNode, NS.chart, 'spPr')[0];
  const legendFill = colorValue(
    legendProps && directChildren(legendProps, NS.drawing, 'solidFill')[0],
    resolveColor
  );
  const legendLine = lineStyle(legendProps, resolveColor);
  const legendBorder = legendLine.color;
  const valueAxisNode = elementsByNs(plot, NS.chart, 'valAx')[0];
  const categoryAxisNode = elementsByNs(plot, NS.chart, 'catAx')[0];
  const categoryDelete =
    categoryAxisNode && directChildren(categoryAxisNode, NS.chart, 'delete')[0];
  const categoryTick =
    categoryAxisNode && directChildren(categoryAxisNode, NS.chart, 'tickLblPos')[0];
  const categoryAxisVisible = categoryAxisNode
    ? !(categoryDelete && ['1', 'true'].includes(attr(categoryDelete, 'val') ?? ''))
    : true;
  const categoryTickValue = categoryTick ? attr(categoryTick, 'val') : undefined;
  const categoryAxisLabelsVisible = categoryTickValue !== 'none';
  const categoryLabelAtFarEnd = categoryTickValue === 'high';
  const categoryLabelsAtLow = categoryTickValue === 'low';
  // c:catAx/c:lblAlgn aligns the category label within its slot.
  const categoryLblAlgnNode =
    categoryAxisNode && directChildren(categoryAxisNode, NS.chart, 'lblAlgn')[0];
  // c:catAx/c:crosses val="max" puts the value axis at the category axis's far
  // end (the right edge of a column chart) instead of its start.
  const categoryCrossesNode =
    categoryAxisNode && directChildren(categoryAxisNode, NS.chart, 'crosses')[0];
  const valueAxisAtMax = categoryCrossesNode ? attr(categoryCrossesNode, 'val') === 'max' : false;
  const categoryLblAlgn = categoryLblAlgnNode ? attr(categoryLblAlgnNode, 'val') : undefined;
  // c:catAx/c:lblOffset: label distance from the axis, 100 = default.
  const categoryLabelOffset = numberValue(
    categoryAxisNode && directChildren(categoryAxisNode, NS.chart, 'lblOffset')[0]
  );
  const categoryLabelAlign: 'ctr' | 'l' | 'r' | undefined =
    categoryLblAlgn === 'l' || categoryLblAlgn === 'r' || categoryLblAlgn === 'ctr'
      ? categoryLblAlgn
      : undefined;
  // c:catAx/c:tickLblSkip val="n" labels every nth category (n=1 labels all).
  const categoryLabelSkipRaw = numberValue(
    categoryAxisNode && directChildren(categoryAxisNode, NS.chart, 'tickLblSkip')[0]
  );
  const categoryLabelSkip =
    categoryLabelSkipRaw !== undefined && categoryLabelSkipRaw >= 2
      ? Math.floor(categoryLabelSkipRaw)
      : undefined;
  const categoryTickMarkSkipRaw = numberValue(
    categoryAxisNode && directChildren(categoryAxisNode, NS.chart, 'tickMarkSkip')[0]
  );
  const categoryTickMarkSkip =
    categoryTickMarkSkipRaw !== undefined && categoryTickMarkSkipRaw >= 2
      ? Math.floor(categoryTickMarkSkipRaw)
      : undefined;
  // c:catAx/c:title and c:valAx/c:title are the axis captions.
  const axisTitle = (axis: XmlElement | undefined) => {
    const node = axis && directChildren(axis, NS.chart, 'title')[0];
    return node ? titleText(node).trim() || undefined : undefined;
  };
  // c:title/c:txPr/a:bodyPr@rot rotates a caption (1/60000 degree, clockwise).
  const axisTitleRotation = (axis: XmlElement | undefined): number | undefined => {
    const title = axis && directChildren(axis, NS.chart, 'title')[0];
    const bodyPr = title && elementsByNs(title, NS.drawing, 'bodyPr')[0];
    const rot = bodyPr && attr(bodyPr, 'rot');
    const value = rot !== undefined ? Number(rot) : NaN;
    return Number.isFinite(value) ? value / 60000 : undefined;
  };
  // c:catAx/c:title/c:txPr and c:valAx/c:title/c:txPr give each caption its own
  // font/size/colour, independent of the axis tick-label style.
  const axisTitleStyle = (axis: XmlElement | undefined): ChartTextStyle | undefined => {
    const title = axis && directChildren(axis, NS.chart, 'title')[0];
    return title ? textStyle(directChildren(title, NS.chart, 'txPr')[0], resolveColor) : undefined;
  };
  const axisScaling = valueAxisNode && directChildren(valueAxisNode, NS.chart, 'scaling')[0];
  const categoryScaling =
    categoryAxisNode && directChildren(categoryAxisNode, NS.chart, 'scaling')[0];
  const axisDelete = valueAxisNode && directChildren(valueAxisNode, NS.chart, 'delete')[0];
  const axisTick = valueAxisNode && directChildren(valueAxisNode, NS.chart, 'tickLblPos')[0];
  const axisDeleted = axisDelete ? !['0', 'false'].includes(attr(axisDelete, 'val') ?? '') : false;
  const axisTickValue = axisTick ? attr(axisTick, 'val') : undefined;
  const tickLabelsVisible = axisTickValue !== 'none';
  const valueLabelsAtFarEnd = axisTickValue === 'high';
  // c:valAx/c:crosses val="max" puts the category axis at the value axis's far
  // end (the top edge of a column chart).
  const valueCrossesNode = valueAxisNode && directChildren(valueAxisNode, NS.chart, 'crosses')[0];
  const categoryAxisAtMax = valueCrossesNode ? attr(valueCrossesNode, 'val') === 'max' : false;
  // c:valAx/c:crosses val="min" pins the category axis to the value axis's
  // minimum (the bottom edge), overriding the all-negative autoZero top rule.
  const categoryAxisAtMin = valueCrossesNode ? attr(valueCrossesNode, 'val') === 'min' : false;
  // c:valAx/c:crossesAt is the value where the category axis crosses the value
  // axis, overriding the default zero.
  const categoryAxisCrossesAt = numberValue(
    valueAxisNode && directChildren(valueAxisNode, NS.chart, 'crossesAt')[0]
  );
  // c:valAx/c:crossBetween "midCat" puts category gridlines/ticks at the centres.
  const crossBetweenNode =
    valueAxisNode && directChildren(valueAxisNode, NS.chart, 'crossBetween')[0];
  const categoryAxisMidCategory = crossBetweenNode
    ? attr(crossBetweenNode, 'val') === 'midCat'
    : false;
  const majorGridlines =
    valueAxisNode && elementsByNs(valueAxisNode, NS.chart, 'majorGridlines')[0];
  const categoryGridlines =
    categoryAxisNode && elementsByNs(categoryAxisNode, NS.chart, 'majorGridlines')[0];
  // The plot-kind marker is the chart-wide default; each series' own c:marker
  // (symbol/size/hidden) is read in seriesOf so a mixed chart keeps them apart.
  // A lone series' marker also feeds the chart-level default for its tests.
  const plotMarker = directChildren(host, NS.chart, 'marker')[0];
  const marker = plotMarker ?? (firstSeries && directChildren(firstSeries, NS.chart, 'marker')[0]);
  const markerSymbol = marker && directChildren(marker, NS.chart, 'symbol')[0];
  // Only an explicit plot-level marker disables all markers; a series-level
  // "none" hides just that series (via hideMarkers in seriesOf).
  const markerEnabled = !plotMarker || !['0', 'false'].includes(attr(plotMarker, 'val') ?? '');
  const markerSymbolEnabled =
    !plotMarker || !(markerSymbol && attr(markerSymbol, 'val') === 'none');
  const markerSymbolName = markerSymbol ? attr(markerSymbol, 'val') : undefined;
  const markerSize = marker ? numberValue(directChildren(marker, NS.chart, 'size')[0]) : undefined;
  // c:marker/c:spPr fill sets the chart-level default marker colour (plot-level
  // marker only; a series' own marker colour stays in seriesOf).
  const plotMarkerProps = plotMarker && directChildren(plotMarker, NS.chart, 'spPr')[0];
  const markerColor = colorValue(
    plotMarkerProps && directChildren(plotMarkerProps, NS.drawing, 'solidFill')[0],
    resolveColor
  );
  const valueAxisLine = lineStyle(
    valueAxisNode && directChildren(valueAxisNode, NS.chart, 'spPr')[0],
    resolveColor
  );
  const categoryAxisLine = lineStyle(
    categoryAxisNode && directChildren(categoryAxisNode, NS.chart, 'spPr')[0],
    resolveColor
  );
  const gridline = lineStyle(
    majorGridlines && directChildren(majorGridlines, NS.chart, 'spPr')[0],
    resolveColor
  );
  const categoryGridline = lineStyle(
    categoryGridlines && directChildren(categoryGridlines, NS.chart, 'spPr')[0],
    resolveColor
  );
  const axisLabelStyle = textStyle(
    valueAxisNode && directChildren(valueAxisNode, NS.chart, 'txPr')[0],
    resolveColor
  );
  const categoryLabelStyle = textStyle(
    categoryAxisNode && directChildren(categoryAxisNode, NS.chart, 'txPr')[0],
    resolveColor
  );
  // c:catAx/c:txPr/a:bodyPr@rot rotates the category tick labels (1/60000 deg).
  const categoryLabelTxPr =
    categoryAxisNode && directChildren(categoryAxisNode, NS.chart, 'txPr')[0];
  const categoryLabelBodyPr =
    categoryLabelTxPr && elementsByNs(categoryLabelTxPr, NS.drawing, 'bodyPr')[0];
  const categoryLabelRotRaw = categoryLabelBodyPr && attr(categoryLabelBodyPr, 'rot');
  const categoryLabelRotNum = categoryLabelRotRaw !== undefined ? Number(categoryLabelRotRaw) : NaN;
  const categoryLabelRotation = Number.isFinite(categoryLabelRotNum)
    ? categoryLabelRotNum / 60000
    : undefined;
  // c:valAx/c:txPr/a:bodyPr@rot rotates the value tick labels (1/60000 deg).
  const axisLabelTxPr = valueAxisNode && directChildren(valueAxisNode, NS.chart, 'txPr')[0];
  const axisLabelBodyPr = axisLabelTxPr && elementsByNs(axisLabelTxPr, NS.drawing, 'bodyPr')[0];
  const axisLabelRotRaw = axisLabelBodyPr && attr(axisLabelBodyPr, 'rot');
  const axisLabelRotNum = axisLabelRotRaw !== undefined ? Number(axisLabelRotRaw) : NaN;
  const axisLabelRotation = Number.isFinite(axisLabelRotNum) ? axisLabelRotNum / 60000 : undefined;
  const roundedNode = directChildren(chartRoot, NS.chart, 'roundedCorners')[0];
  const roundedCorners = roundedNode
    ? ['1', 'true'].includes(attr(roundedNode, 'val') ?? '1')
    : false;
  const border = lineStyle(seriesPaint, resolveColor);
  return {
    kind,
    title,
    titleStyle,
    ...(titleOverlay !== undefined ? { titleOverlay } : {}),
    ...(titleRotation !== undefined ? { titleRotation } : {}),
    ...(titleFill ? { titleFill } : {}),
    ...(titleBorder ? { titleBorder } : {}),
    ...(titleLine.width ? { titleBorderWidth: titleLine.width } : {}),
    ...(titleLine.dash ? { titleBorderDash: titleLine.dash } : {}),
    blankMode: blankModeValue(chartRoot),
    invertIfNegative:
      kind === 'bar' || kind === 'column' ? invertIfNegativeValue(firstSeries) : undefined,
    pointColors,
    ...(Object.keys(pointGradients).length ? { pointGradients } : {}),
    ...(Object.keys(pointPatterns).length ? { pointPatterns } : {}),
    ...(Object.keys(pointBorders).length ? { pointBorders } : {}),
    pointExplosion: Object.keys(pointExplosion).length ? pointExplosion : undefined,
    explosionPercent: seriesExplosion,
    highlightCategory: emphasis ? categories[Number(attr(emphasis, 'val'))] : undefined,
    showLegend: elementsByNs(chartRoot, NS.chart, 'legend').length > 0,
    hiddenLegendSeries: hiddenLegendEntries(legendNode),
    legendOverlay: legendOverlayValue(legendNode),
    legendPosition: legendNode ? legendPositionValue(legendNode) : undefined,
    background: colorValue(
      props && directChildren(props, NS.drawing, 'solidFill')[0],
      resolveColor
    ),
    ...(areaLine.color ? { areaBorder: areaLine.color } : {}),
    ...(areaLine.width ? { areaBorderWidth: areaLine.width } : {}),
    ink: chartTextStyle?.color,
    ...(chartTextStyle ? { chartTextStyle } : {}),
    legendStyle,
    ...(legendFill ? { legendFill } : {}),
    ...(legendBorder ? { legendBorder } : {}),
    ...(legendLine.width ? { legendBorderWidth: legendLine.width } : {}),
    ...(legendLine.dash ? { legendBorderDash: legendLine.dash } : {}),
    axisLabelStyle,
    ...(axisLabelRotation !== undefined ? { axisLabelRotation } : {}),
    categoryLabelStyle,
    ...(categoryLabelRotation !== undefined ? { categoryLabelRotation } : {}),
    dataLabelStyle: dataLabels.style,
    pointLabels: Object.keys(dataLabels.points).length ? dataLabels.points : undefined,
    axisLineColor: valueAxisLine.color,
    axisLineWidth: valueAxisLine.width,
    axisLineDash: valueAxisLine.dash,
    gridlineColor: gridline.color,
    gridlineWidth: gridline.width,
    gridlineDash: gridline.dash,
    showCategoryGridlines: !!categoryGridlines,
    categoryGridlineColor: categoryGridline.color,
    categoryGridlineWidth: categoryGridline.width,
    categoryGridlineDash: categoryGridline.dash,
    categoryAxisLineColor: categoryAxisLine.color,
    categoryAxisLineWidth: categoryAxisLine.width,
    categoryAxisLineDash: categoryAxisLine.dash,
    categoryAxisVisible,
    categoryAxisLabelsVisible,
    ...(categoryLabelAtFarEnd ? { categoryLabelAtFarEnd } : {}),
    ...(categoryLabelsAtLow ? { categoryLabelsAtLow } : {}),
    ...(valueAxisAtMax ? { valueAxisAtMax } : {}),
    ...(categoryAxisAtMax ? { categoryAxisAtMax } : {}),
    ...(categoryAxisAtMin ? { categoryAxisAtMin } : {}),
    ...(categoryAxisCrossesAt !== undefined ? { categoryAxisCrossesAt } : {}),
    ...(categoryAxisMidCategory ? { categoryAxisMidCategory } : {}),
    ...(categoryLabelAlign ? { categoryLabelAlign } : {}),
    ...(categoryLabelOffset !== undefined ? { categoryLabelOffset } : {}),
    ...(categoryAxisNode ? { categoryTickMark: tickMarkValue(categoryAxisNode) } : {}),
    ...(categoryLabelSkip !== undefined ? { categoryLabelSkip } : {}),
    ...(categoryTickMarkSkip !== undefined ? { categoryTickMarkSkip } : {}),
    roundedCorners,
    plotAreaFill: plotFill,
    plotAreaBorder: plotLine.color,
    ...(plotLine.width ? { plotAreaBorderWidth: plotLine.width } : {}),
    ...(plotLine.dash ? { plotAreaBorderDash: plotLine.dash } : {}),
    varyColors: varyColorsValue(host),
    grouping: groupingValue(host),
    gapWidth: numberValue(directChildren(host, NS.chart, 'gapWidth')[0]),
    overlap: numberValue(directChildren(host, NS.chart, 'overlap')[0]),
    borderColor: kind === 'pie' || kind === 'doughnut' ? border.color : undefined,
    borderWidth: kind === 'pie' || kind === 'doughnut' ? border.width : undefined,
    borderDash: kind === 'pie' || kind === 'doughnut' ? border.dash : undefined,
    holeSizePercent:
      kind === 'doughnut' ? numberValue(directChildren(host, NS.chart, 'holeSize')[0]) : undefined,
    firstSliceAngle:
      kind === 'pie' || kind === 'doughnut'
        ? numberValue(directChildren(host, NS.chart, 'firstSliceAng')[0])
        : undefined,
    showValues: dataLabels.showValues,
    showPercent,
    showCategoryName: dataLabels.showCategoryName,
    showSeriesName: dataLabels.showSeriesName,
    dataLabelSeparator: dataLabels.separator,
    dataLabelFormat: dataLabels.format,
    dataLabelPosition: dataLabels.position,
    showLeaderLines: dataLabels.leaderLines,
    ...(dataLabels.leaderColor ? { leaderLineColor: dataLabels.leaderColor } : {}),
    ...(dataLabels.leaderWidth ? { leaderLineWidth: dataLabels.leaderWidth } : {}),
    showLegendKey: dataLabels.legendKey,
    dataLabelFill: dataLabels.fill,
    dataLabelBorder: dataLabels.border,
    dataLabelBorderWidth: dataLabels.borderWidth,
    dataLabelRotation: dataLabels.rotation,
    showMarkers: kind === 'line' ? markerEnabled && markerSymbolEnabled : undefined,
    serLines:
      (kind === 'bar' || kind === 'column') &&
      (groupingValue(host) === 'stacked' || groupingValue(host) === 'percentStacked') &&
      !!directChildren(host, NS.chart, 'serLines').length,
    dropLines: kind === 'line' && !!directChildren(host, NS.chart, 'dropLines').length,
    hiLowLines: kind === 'line' && !!directChildren(host, NS.chart, 'hiLowLines').length,
    upDownBars: kind === 'line' ? upDownBarsValue(host, resolveColor) : undefined,
    markerSymbol: kind === 'line' && markerSymbolName ? markerSymbolName : undefined,
    ...(kind === 'line' && markerColor ? { markerColor } : {}),
    markerSizePt: kind === 'line' ? markerSize : undefined,
    valueAxis: valueAxisNode
      ? {
          min: numberValue(axisScaling && directChildren(axisScaling, NS.chart, 'min')[0]),
          max: numberValue(axisScaling && directChildren(axisScaling, NS.chart, 'max')[0]),
          majorUnit: numberValue(directChildren(valueAxisNode, NS.chart, 'majorUnit')[0]),
          visible: !axisDeleted,
          labelsVisible: !axisDeleted && tickLabelsVisible,
          ...(valueLabelsAtFarEnd ? { labelsAtFarEnd: true } : {}),
          showGridlines: !!majorGridlines,
          minorUnit: numberValue(directChildren(valueAxisNode, NS.chart, 'minorUnit')[0]),
          showMinorGridlines: elementsByNs(valueAxisNode, NS.chart, 'minorGridlines').length > 0,
          ...(() => {
            // c:minorGridlines/c:spPr/a:ln gives the minor gridlines their own style.
            const minorGrid = elementsByNs(valueAxisNode, NS.chart, 'minorGridlines')[0];
            const minorLine = lineStyle(
              minorGrid && directChildren(minorGrid, NS.chart, 'spPr')[0],
              resolveColor
            );
            return {
              ...(minorLine.color ? { minorGridlineColor: minorLine.color } : {}),
              ...(minorLine.width ? { minorGridlineWidth: minorLine.width } : {}),
              ...(minorLine.dash ? { minorGridlineDash: minorLine.dash } : {})
            };
          })(),
          minorTickMark: minorTickMarkValue(valueAxisNode),
          majorTickMark: tickMarkValue(valueAxisNode),
          reversed: axisReversed(axisScaling),
          logBase: numberValue(
            directChildren(axisScaling ?? valueAxisNode, NS.chart, 'logBase')[0]
          ),
          formatCode: valueAxisFormat(valueAxisNode),
          displayUnit: displayUnitValue(valueAxisNode),
          displayUnitLabel: displayUnitLabelValue(valueAxisNode)
        }
      : undefined,
    categories: Array.from({ length: width }, (_, index) => categories[index] || `${index + 1}`),
    categoriesReversed: axisReversed(categoryScaling) || undefined,
    categoryAxisTitle: axisTitle(categoryAxisNode),
    ...(axisTitleRotation(categoryAxisNode) !== undefined
      ? { categoryAxisTitleRotation: axisTitleRotation(categoryAxisNode) }
      : {}),
    ...(axisTitleStyle(categoryAxisNode)
      ? { categoryAxisTitleStyle: axisTitleStyle(categoryAxisNode) }
      : {}),
    valueAxisTitle: axisTitle(valueAxisNode),
    ...(axisTitleRotation(valueAxisNode) !== undefined
      ? { valueAxisTitleRotation: axisTitleRotation(valueAxisNode) }
      : {}),
    ...(axisTitleStyle(valueAxisNode)
      ? { valueAxisTitleStyle: axisTitleStyle(valueAxisNode) }
      : {}),
    titleSourceDeleted: titleBroken || undefined,
    deletedSources: series.some((item) => item.broken)
      ? series.filter((item) => item.broken).map((item) => item.name)
      : undefined,
    series: series.map((item) => ({
      ...item,
      values: item.broken
        ? []
        : Array.from({ length: width }, (_, index) => item.values[index] ?? 0)
    }))
  };
}

export function parseSmartArt(dataRoot: XmlElement): DisplaySmartArt | undefined {
  const points = elementsByNs(dataRoot, NS.diagram, 'pt').filter((point) => {
    const type = attr(point, 'type') ?? 'node';
    return type === 'node' || type === '';
  });
  const nodes = points
    .map((point, index) => {
      const text = xmlText(
        directChildren(point, NS.diagram, 't')[0] ?? elementsByNs(point, NS.drawing, 't')[0]
      ).trim();
      return {
        text: text || `节点 ${index + 1}`,
        fill: PALETTE[index % PALETTE.length]!
      };
    })
    .filter((node) => node.text);
  return nodes.length ? { nodes } : undefined;
}

export function chartHasUnsupportedType(chartRoot: XmlElement): string | undefined {
  const plot = elementsByNs(chartRoot, NS.chart, 'plotArea')[0];
  if (!plot) return 'chart.unknown';
  const names = plot.children
    .filter((child): child is XmlElement => child.kind === 'element')
    .map((child) => child.localName);
  const supported =
    /^(barChart|bar3DChart|lineChart|line3DChart|pieChart|pie3DChart|doughnutChart|areaChart|area3DChart)$/;
  const hit = names.find((name) => name.endsWith('Chart') && !supported.test(name));
  return hit ? `chart.${hit}` : undefined;
}

import { chartPointColor, parseChart } from './render-chart.js';
import { parseXml } from './xml.js';
import { cssFontFamily, renderText } from './text-svg.js';
import {
  chartAxisScale,
  chartLayout,
  formatChartAxisValue,
  legendLineWidth
} from './chart-layout.js';
import { formatChartPercent } from './chart-percent.js';
import type { DisplayChart, DisplaySmartArt } from './render-chart.js';
import { type DisplayFill, type DisplayItem, type DisplayList } from './render-tree.js';

function escape(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export { cssFontFamily };
function fillSvg(
  fill: DisplayFill | undefined,
  index: number
): { attribute: string; def?: string } {
  if (!fill || fill.kind === 'none' || fill.kind === 'image') return { attribute: 'fill="none"' };
  if (fill.kind === 'solid') return { attribute: `fill="${fill.color ?? 'none'}"` };
  if (fill.kind === 'pattern' && fill.pattern) {
    const id = `patt-${index}`;
    const { foreground, background, preset } = fill.pattern;
    const motif =
      preset.includes('dash') || preset.includes('Horz')
        ? `<rect x="0" y="3" width="8" height="2" fill="${foreground}"/>`
        : preset.includes('vert') || preset.includes('Vert')
          ? `<rect x="3" y="0" width="2" height="8" fill="${foreground}"/>`
          : `<circle cx="2" cy="2" r="1.2" fill="${foreground}"/>`;
    return {
      attribute: `fill="url(#${id})"`,
      def: `<pattern id="${id}" width="8" height="8" patternUnits="userSpaceOnUse"><rect width="8" height="8" fill="${background}"/>${motif}</pattern>`
    };
  }
  const id = `grad-${index}`;
  const angle = (((fill.angleDeg ?? 0) % 360) * Math.PI) / 180;
  const x2 = (Math.cos(angle) + 1) / 2,
    y2 = (Math.sin(angle) + 1) / 2;
  const stops = (fill.stops ?? [])
    .map((stop) => `<stop offset="${(stop.offset * 100).toFixed(1)}%" stop-color="${stop.color}"/>`)
    .join('');
  return {
    attribute: `fill="url(#${id})"`,
    def: `<linearGradient id="${id}" x1="${(1 - x2).toFixed(3)}" y1="${(1 - y2).toFixed(3)}" x2="${x2.toFixed(3)}" y2="${y2.toFixed(3)}">${stops}</linearGradient>`
  };
}

function effectFilter(item: DisplayItem, index: number): { attribute: string; def?: string } {
  if (!item.shadow && !item.glow && !item.softEdge) return { attribute: '' };
  const id = `fx-${index}`;
  const parts: string[] = [];
  if (item.glow) {
    parts.push(
      `<feFlood flood-color="${item.glow.color}" result="glowColor"/><feComposite in="glowColor" in2="SourceAlpha" operator="in"/><feGaussianBlur stdDeviation="${item.glow.blur.toFixed(2)}" result="glow"/>`
    );
  }
  if (item.shadow) {
    parts.push(
      `<feDropShadow dx="${item.shadow.dx.toFixed(2)}" dy="${item.shadow.dy.toFixed(2)}" stdDeviation="${item.shadow.blur.toFixed(2)}" flood-color="${item.shadow.color}"/>`
    );
  }
  if (item.softEdge) {
    parts.push(
      `<feGaussianBlur in="SourceGraphic" stdDeviation="${item.softEdge.toFixed(2)}" result="soft"/>`
    );
  }
  const merge = item.glow
    ? `<feMerge><feMergeNode in="glow"/><feMergeNode in="${item.softEdge ? 'soft' : 'SourceGraphic'}"/></feMerge>`
    : '';
  return {
    attribute: ` filter="url(#${id})"`,
    def: `<filter id="${id}" x="-50%" y="-50%" width="200%" height="200%">${parts.join('')}${merge}</filter>`
  };
}

function tiledImage(
  item: DisplayItem,
  href: string,
  tileId: string
): { def: string; body: string } {
  const scaleX = item.fill?.tile?.scaleX ?? 1;
  const scaleY = item.fill?.tile?.scaleY ?? 1;
  const cellW = Math.max(8, item.width * Math.min(1, scaleX));
  const cellH = Math.max(8, item.height * Math.min(1, scaleY));
  return {
    def: `<pattern id="${tileId}" x="${item.x}" y="${item.y}" width="${cellW.toFixed(2)}" height="${cellH.toFixed(2)}" patternUnits="userSpaceOnUse"><image href="${href}" x="0" y="0" width="${cellW.toFixed(2)}" height="${cellH.toFixed(2)}" preserveAspectRatio="none"/></pattern>`,
    body: `<rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" fill="url(#${tileId})"/>`
  };
}

function croppedImage(
  item: DisplayItem,
  href: string,
  clipId: string
): { def?: string; body: string } {
  const crop = item.crop ?? item.fill?.crop;
  // a:lum bright/contrast are percent offsets; CSS brightness()/contrast() are
  // multiplicative, so map 0..±100 onto 1.0..±1.0 around the identity.
  // a:grayscl and a:lum both map onto one CSS filter list.
  const filters: string[] = [];
  if (item.grayscale) filters.push('grayscale(1)');
  if (item.lum) {
    filters.push(`brightness(${(1 + item.lum.brightness / 100).toFixed(3)})`);
    filters.push(`contrast(${(1 + item.lum.contrast / 100).toFixed(3)})`);
  }
  const filter = filters.length ? ` filter="${filters.join(' ')}"` : '';
  // a:alphaModFix@amt is the remaining opacity; CSS opacity takes the fraction.
  const opacity =
    item.transparency !== undefined
      ? ` opacity="${((100 - item.transparency) / 100).toFixed(3)}"`
      : '';
  if (item.fill?.tile) return tiledImage(item, href, clipId.replace('crop', 'tile'));
  if (!crop) {
    return {
      body: `<image href="${href}" x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" preserveAspectRatio="none"${filter}${opacity}/>`
    };
  }
  const srcW = Math.max(0.01, 1 - crop.l - crop.r);
  const srcH = Math.max(0.01, 1 - crop.t - crop.b);
  const imgW = item.width / srcW;
  const imgH = item.height / srcH;
  return {
    def: `<clipPath id="${clipId}"><rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}"/></clipPath>`,
    body: `<image href="${href}" x="${(item.x - crop.l * imgW).toFixed(2)}" y="${(item.y - crop.t * imgH).toFixed(2)}" width="${imgW.toFixed(2)}" height="${imgH.toFixed(2)}" preserveAspectRatio="none" clip-path="url(#${clipId})"${filter}${opacity}/>`
  };
}

/** Bold/italic attributes for a chart text style, shared by every label. */
function chartTextWeight(style: DisplayChart['axisLabelStyle']): string {
  return (style?.bold ? ' font-weight="700"' : '') + (style?.italic ? ' font-style="italic"' : '');
}

/** One line-chart marker glyph for a c:marker/c:symbol@val at (cx, cy).
 *  `size` is the glyph diameter in px; unknown symbols fall back to a circle. */
function markerShape(
  symbol: string | undefined,
  size: number,
  cx: number,
  cy: number,
  color: string,
  outline?: string,
  outlineWidth?: number
): string {
  const r = Math.max(1, size / 2);
  // c:marker/c:spPr/a:ln colours the marker's ring separately from its fill;
  // without one the ring matches the fill (the previous behaviour).
  const ring = outline ?? color;
  // a:ln@w is the ring stroke width in pt; px is 4/3 of it.
  const ringWidth = outlineWidth !== undefined ? ((outlineWidth * 4) / 3).toFixed(2) : '1';
  const stroke = `fill="${color}" stroke="${ring}" stroke-width="${ringWidth}"`;
  // Stroke-only glyphs (x, star, plus, dash) keep their fill="none" form.
  const lineStroke = `fill="none" stroke="${ring}" stroke-width="${ringWidth === '1' ? '1.5' : ringWidth}"`;
  switch (symbol) {
    case 'square':
      return `<rect x="${(cx - r).toFixed(2)}" y="${(cy - r).toFixed(2)}" width="${(2 * r).toFixed(2)}" height="${(2 * r).toFixed(2)}" ${stroke}/>`;
    case 'diamond':
      return `<polygon points="${cx.toFixed(2)},${(cy - r).toFixed(2)} ${(cx + r).toFixed(2)},${cy.toFixed(2)} ${cx.toFixed(2)},${(cy + r).toFixed(2)} ${(cx - r).toFixed(2)},${cy.toFixed(2)}" ${stroke}/>`;
    case 'triangle':
      return `<polygon points="${cx.toFixed(2)},${(cy - r).toFixed(2)} ${(cx + r).toFixed(2)},${(cy + r).toFixed(2)} ${(cx - r).toFixed(2)},${(cy + r).toFixed(2)}" ${stroke}/>`;
    case 'x':
      return `<path d="M${(cx - r).toFixed(2)},${(cy - r).toFixed(2)}L${(cx + r).toFixed(2)},${(cy + r).toFixed(2)}M${(cx + r).toFixed(2)},${(cy - r).toFixed(2)}L${(cx - r).toFixed(2)},${(cy + r).toFixed(2)}" ${lineStroke}/>`;
    case 'star':
    case 'plus':
      return `<path d="M${cx.toFixed(2)},${(cy - r).toFixed(2)}V${(cy + r).toFixed(2)}M${(cx - r).toFixed(2)},${cy.toFixed(2)}H${(cx + r).toFixed(2)}" ${lineStroke}/>`;
    case 'dot':
      return `<circle cx="${cx.toFixed(2)}" cy="${cy.toFixed(2)}" r="${Math.max(0.8, r * 0.5).toFixed(2)}" ${stroke}/>`;
    case 'dash':
      return `<path d="M${(cx - r).toFixed(2)},${cy.toFixed(2)}H${(cx + r).toFixed(2)}" ${lineStroke}/>`;
    default:
      return `<circle cx="${cx.toFixed(2)}" cy="${cy.toFixed(2)}" r="${r.toFixed(2)}" ${stroke}/>`;
  }
}

/** c:errBars half-length per point, from c:errValType and c:val. fixedVal is
 *  c:val absolute units, stdErr the series standard error, stdDev scales the
 *  sample deviation by c:val, percentage scales each point by c:val percent. */
function errorBarHalfLength(
  errorBar: NonNullable<DisplayChart['series'][number]['errorBar']>,
  measured: number[]
): (value: number) => number {
  const { type, value: amount } = errorBar;
  const mean = measured.length ? measured.reduce((a, b) => a + b, 0) / measured.length : 0;
  const variance =
    measured.length > 1
      ? measured.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (measured.length - 1)
      : 0;
  const deviation = Math.sqrt(variance);
  return (value: number): number => {
    switch (type) {
      case 'stdErr':
        return measured.length > 0 ? deviation / Math.sqrt(measured.length) : 0;
      case 'stdDev':
        return deviation * (amount ?? 1);
      case 'percentage':
        return Math.abs(value) * ((amount ?? 5) / 100);
      default:
        return amount ?? 0;
    }
  };
}

/** c:errBarType "plus"/"minus" draws a one-sided whisker: plus keeps only the
 *  upper half (from the value up), minus only the lower half, both keeps all. */
function errorBarEnds(
  value: number,
  whisker: number,
  direction: 'both' | 'plus' | 'minus' | undefined
): { high: number; low: number } {
  const high = direction === 'minus' ? value : value + whisker;
  const low = direction === 'plus' ? value : value - whisker;
  return { high, low };
}

/** c:errBars: a stem between the two ends of the whisker, with a cap at each
 *  drawn end running perpendicular to the stem. A one-sided whisker caps only
 *  its far end (the value end sits on the point). */
function errorBarWhisker(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  color: string,
  capStart = true,
  capEnd = true,
  strokeWidth = 1
): string {
  const cap = 4;
  const width = strokeWidth.toFixed(2);
  const vertical = Math.abs(x1 - x2) < Math.abs(y1 - y2);
  const capLine = (cx: number, cy: number) =>
    vertical
      ? `<line x1="${(cx - cap).toFixed(2)}" y1="${cy.toFixed(2)}" x2="${(cx + cap).toFixed(2)}" y2="${cy.toFixed(2)}" stroke="${color}" stroke-width="${width}"/>`
      : `<line x1="${cx.toFixed(2)}" y1="${(cy - cap).toFixed(2)}" x2="${cx.toFixed(2)}" y2="${(cy + cap).toFixed(2)}" stroke="${color}" stroke-width="${width}"/>`;
  return (
    `<line x1="${x1.toFixed(2)}" y1="${y1.toFixed(2)}" x2="${x2.toFixed(2)}" y2="${y2.toFixed(2)}" stroke="${color}" stroke-width="${width}"/>` +
    (capStart ? capLine(x1, y1) : '') +
    (capEnd ? capLine(x2, y2) : '')
  );
}

/** Solve an n×n linear system with Gaussian elimination; undefined when the
 *  matrix is singular. */
function solveLinear(matrix: number[][], rhs: number[]): number[] | undefined {
  const n = rhs.length;
  const a = matrix.map((row, i) => [...row, rhs[i]!]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(a[row]![col]!) > Math.abs(a[pivot]![col]!)) pivot = row;
    }
    if (Math.abs(a[pivot]![col]!) < 1e-12) return undefined;
    [a[col], a[pivot]] = [a[pivot]!, a[col]!];
    const lead = a[col]![col]!;
    for (let k = col; k <= n; k++) a[col]![k] = a[col]![k]! / lead;
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = a[row]![col]!;
      if (factor === 0) continue;
      for (let k = col; k <= n; k++) a[row]![k] = a[row]![k]! - factor * a[col]![k]!;
    }
  }
  return a.map((row) => row[n]!);
}

/** Least-squares polynomial fit of degree `order` through (x, y) samples. */
function polyFit(samples: Array<{ x: number; y: number }>, order: number): number[] | undefined {
  const size = order + 1;
  if (samples.length < size) return undefined;
  const matrix = Array.from({ length: size }, () => new Array<number>(size).fill(0));
  const rhs = new Array<number>(size).fill(0);
  for (const { x, y } of samples) {
    const powers = Array.from({ length: 2 * order + 1 }, (_, k) => x ** k);
    for (let row = 0; row < size; row++) {
      for (let col = 0; col < size; col++) matrix[row]![col]! += powers[row + col]!;
      rhs[row]! += y * powers[row]!;
    }
  }
  return solveLinear(matrix, rhs);
}

/** c:trendline fit over the plotted points, returning one fitted value per
 *  category index (skipping blanks). The type picks the model; linear and
 *  movingAvg fit in pixel space, the multiplicative models (exp/log/power) fit
 *  in value space so the curve reads on the value axis. Undefined when the fit
 *  is impossible (too few points, non-positive values). */
function trendlineFit(
  type: 'linear' | 'exp' | 'log' | 'poly' | 'power' | 'movingAvg',
  order: number | undefined,
  period: number | undefined,
  samples: Array<{ index: number; value: number }>,
  forward = 0,
  backward = 0,
  intercept?: number
): Array<{ index: number; value: number }> | undefined {
  const n = samples.length;
  if (type === 'movingAvg') {
    const window = Math.max(2, Math.floor(period ?? 2));
    if (n < window) return undefined;
    const out: Array<{ index: number; value: number }> = [];
    for (let at = window - 1; at < n; at++) {
      const slice = samples.slice(at - window + 1, at + 1);
      const mean = slice.reduce((sum, s) => sum + s.value, 0) / window;
      out.push({ index: samples[at]!.index, value: mean });
    }
    return out;
  }
  const xs = samples.map((s) => s.index);
  const ys = samples.map((s) => s.value);
  const at = (index: number) => {
    // Evaluate the fitted model back at a category index.
    switch (type) {
      case 'exp': {
        const fit = linearFit(
          xs,
          ys.map((y) => Math.log(y))
        );
        return fit ? Math.exp(fit.slope * index + fit.intercept) : NaN;
      }
      case 'log': {
        const fit = linearFit(
          xs.map((x) => Math.log(x + 1)),
          ys
        );
        return fit ? fit.slope * Math.log(index + 1) + fit.intercept : NaN;
      }
      case 'power': {
        const fit = linearFit(
          xs.map((x) => Math.log(x + 1)),
          ys.map((y) => Math.log(y))
        );
        return fit ? Math.exp(fit.intercept) * (index + 1) ** fit.slope : NaN;
      }
      case 'poly': {
        const coeffs = polyFit(
          xs.map((x, i) => ({ x, y: ys[i]! })),
          Math.max(2, Math.floor(order ?? 2))
        );
        if (!coeffs) return NaN;
        return coeffs.reduce((sum, c, power) => sum + c * index ** power, 0);
      }
      default: {
        // c:intercept pins the y-intercept: slope = Σx(y-b)/Σx² with b fixed.
        if (intercept !== undefined) {
          const sumXX = xs.reduce((a, x) => a + x * x, 0);
          if (sumXX === 0) return NaN;
          const slope = xs.reduce((a, x, i) => a + x * (ys[i]! - intercept), 0) / sumXX;
          return slope * index + intercept;
        }
        const fit = linearFit(xs, ys);
        return fit ? fit.slope * index + fit.intercept : NaN;
      }
    }
  };
  if (type === 'exp' || type === 'power') {
    // The log-space fit needs strictly positive values.
    if (ys.some((y) => y <= 0)) return undefined;
  }
  if (type === 'log' && xs.some((x) => x + 1 <= 0)) return undefined;
  // c:forward/c:backward extend the fitted curve past the first/last data point.
  const indices = [
    ...Array.from({ length: Math.max(0, Math.floor(backward)) }, (_, i) => xs[0]! - backward + i),
    ...samples.map((s) => s.index),
    ...Array.from({ length: Math.max(0, Math.floor(forward)) }, (_, i) => xs[n - 1]! + i + 1)
  ];
  const out = indices.map((index) => ({ index, value: at(index) }));
  if (out.some((point) => !Number.isFinite(point.value))) return undefined;
  return out;
}

/** c:trendline/c:dispEqn + c:dispRSqr: the fitted equation and/or R² shown
 *  beside the trendline. Only the linear fit has a printable slope/intercept;
 *  other types show R² alone. */
function trendlineLabelText(
  type: 'linear' | 'exp' | 'log' | 'poly' | 'power' | 'movingAvg',
  samples: Array<{ index: number; value: number }>,
  fitted: Array<{ index: number; value: number }>,
  dispEqn: boolean,
  dispRSqr: boolean
): string | undefined {
  const xs = samples.map((s) => s.index);
  const ys = samples.map((s) => s.value);
  const parts: string[] = [];
  if (dispEqn && type === 'linear') {
    const fit = linearFit(xs, ys);
    if (fit) {
      const round = (n: number) => Math.round(n * 1000) / 1000;
      const sign = fit.intercept < 0 ? '-' : '+';
      parts.push(`y = ${round(fit.slope)}x ${sign} ${round(Math.abs(fit.intercept))}`);
    }
  }
  if (dispRSqr) {
    const mean = ys.reduce((a, b) => a + b, 0) / ys.length;
    const ssTot = ys.reduce((a, y) => a + (y - mean) ** 2, 0);
    const byIndex = new Map(fitted.map((f) => [f.index, f.value]));
    const ssRes = samples.reduce((a, s) => {
      const pred = byIndex.get(s.index);
      return pred === undefined ? a : a + (s.value - pred) ** 2;
    }, 0);
    const r2 = ssTot > 0 ? 1 - ssRes / ssTot : 1;
    parts.push(`R² = ${Math.round(r2 * 1000) / 1000}`);
  }
  return parts.length ? parts.join('  ') : undefined;
}

/** Ordinary least-squares line y = slope·x + intercept. */
function linearFit(xs: number[], ys: number[]): { slope: number; intercept: number } | undefined {
  const n = xs.length;
  if (n < 2) return undefined;
  const sumX = xs.reduce((a, b) => a + b, 0);
  const sumY = ys.reduce((a, b) => a + b, 0);
  const sumXY = xs.reduce((a, x, i) => a + x * ys[i]!, 0);
  const sumXX = xs.reduce((a, x) => a + x * x, 0);
  const denom = n * sumXX - sumX * sumX;
  if (denom === 0) return undefined;
  const slope = (n * sumXY - sumX * sumY) / denom;
  return { slope, intercept: (sumY - slope * sumX) / n };
}

/** c:invertIfNegative draws a negative bar in its inverted fill; invert the
 *  series colour's RGB so the bar stays recognisable but clearly negative. */
function invertedFill(color: string): string {
  const match = /^#([0-9A-Fa-f]{6})$/.exec(color);
  if (!match) return color;
  const value = match[1]!;
  const channels = [0, 2, 4].map((at) => 255 - parseInt(value.slice(at, at + 2), 16));
  return `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
}

function renderChart(item: DisplayItem, chart: DisplayChart): string {
  const ink = chart.ink ?? '#272727';
  // Bar/column/area charts can stack their series. percentStacked normalises
  // each category to 100, so its axis runs 0–100 and every segment is a share
  // of the category total; stacked sums the raw values and the axis spans the
  // per-category positive and negative sums.
  const stacked =
    (chart.kind === 'bar' || chart.kind === 'column' || chart.kind === 'area') &&
    (chart.grouping === 'stacked' || chart.grouping === 'percentStacked');
  const percentStacked = stacked && chart.grouping === 'percentStacked';
  const categoryTotal = (index: number) => {
    const total = chart.series.reduce(
      (sum, series) => sum + Math.abs(series.values[index] ?? 0),
      0
    );
    return total || 1;
  };
  const stackValue = (series: DisplayChart['series'][number], index: number) => {
    const raw = series.values[index] ?? 0;
    return percentStacked ? (Math.abs(raw) / categoryTotal(index)) * 100 : raw;
  };
  const axisValues = stacked
    ? percentStacked
      ? [0, 100]
      : chart.categories.flatMap((_label, index) => {
          let positive = 0;
          let negative = 0;
          for (const series of chart.series) {
            const value = series.values[index] ?? 0;
            if (value >= 0) positive += value;
            else negative += value;
          }
          return [0, positive, negative];
        })
    : chart.series.flatMap((series) => series.values);
  const axisScale =
    chart.kind === 'pie' || chart.kind === 'doughnut'
      ? undefined
      : chartAxisScale(axisValues, chart.valueAxis);
  const anyValueLabels =
    chart.showValues === true ||
    chart.showCategoryName === true ||
    chart.showSeriesName === true ||
    Object.values(chart.pointLabels ?? {}).some(
      (point) =>
        point.showValues === true ||
        point.showCategoryName === true ||
        point.showSeriesName === true
    );
  const geometry = chartLayout(
    item.width,
    item.height,
    chart.kind,
    chart.title,
    chart.categories,
    chart.series,
    anyValueLabels,
    chart.showLegend,
    axisScale,
    {
      axis: chart.axisLabelStyle,
      category: chart.categoryLabelStyle,
      dataLabel: chart.dataLabelStyle,
      title: chart.titleStyle,
      legend: chart.legendStyle
    },
    chart.legendPosition,
    chart.valueAxis?.formatCode,
    chart.categoryAxisTitle,
    chart.valueAxisTitle,
    chart.hiddenLegendSeries,
    chart.legendOverlay === true,
    chart.valueAxis?.displayUnit,
    chart.titleOverlay === true
  );
  const x = item.x + geometry.left,
    y = item.y + geometry.top;
  const w = geometry.plotWidth,
    h = geometry.plotHeight;
  let min = axisScale?.min ?? 0;
  let max = axisScale?.max ?? 0;
  if (!axisScale) {
    for (const series of chart.series) {
      for (const value of series.values) {
        min = Math.min(min, value);
        max = Math.max(max, value);
      }
    }
  }
  // Normalize before subtracting to keep mixed extremes such as ±1e308 finite.
  const scale = Math.max(Math.abs(min), max) || 1;
  const range = max / scale - min / scale || 1;
  // c:scaling/c:logBase maps the value axis logarithmically: equal ratios take
  // equal space. A non-positive value clamps to the axis floor.
  const logBase = chart.valueAxis?.logBase;
  const fraction = (value: number) => {
    if (logBase !== undefined && logBase >= 2) {
      const lo = Math.log(Math.max(min, Number.MIN_VALUE)) / Math.log(logBase);
      const hi = Math.log(Math.max(max, Number.MIN_VALUE)) / Math.log(logBase);
      const v = Math.log(Math.max(value, min, Number.MIN_VALUE)) / Math.log(logBase);
      return hi - lo === 0 ? 0 : (v - lo) / (hi - lo);
    }
    return (value / scale - min / scale) / range;
  };
  // c:scaling/c:orientation val="maxMin" reverses an axis: the value axis runs
  // top-to-bottom (bar: right-to-left), the category axis right-to-left (bar:
  // bottom-to-top). valueX/valueY already fold that in.
  const reversedValue = chart.valueAxis?.reversed === true;
  const reversedCategory = chart.categoriesReversed === true;
  const valueY = (value: number) => y + h * (reversedValue ? fraction(value) : 1 - fraction(value));
  const valueX = (value: number) => x + w * (reversedValue ? 1 - fraction(value) : fraction(value));
  const groupsForSlot = chart.categories.length || 1;
  const categorySlot = (index: number) => (reversedCategory ? groupsForSlot - 1 - index : index);
  const zeroX = valueX(0),
    zeroY = valueY(0);
  // The category axis crosses the value axis at zero (c:crosses autoZero, the
  // default), so on a column/line chart it rides the zero line. For all-positive
  // data that is the bottom edge (unchanged); for all-negative data the zero line
  // is the top edge, so the axis and its labels move there instead of staying at
  // the bottom. c:valAx/c:crossesAt overrides the crossing value. c:crosses=max
  // still pins it to the top. Bar charts keep their left-hand axis; mixed-sign
  // data keeps the bottom axis with a separate zero line.
  const crossesAt = chart.categoryAxisCrossesAt;
  const categoryAxisLineY =
    crossesAt !== undefined && crossesAt > min && crossesAt < max
      ? valueY(crossesAt)
      : chart.categoryAxisAtMin === true
        ? y + h
        : max <= 0 && min < 0
          ? y
          : y + h;
  // True when the category axis is not on the bottom edge (so its labels sit
  // above it like a far-end axis).
  const categoryAxisRaised = categoryAxisLineY < y + h - 0.5;
  const axisColor = chart.axisLabelStyle?.color ?? ink;
  const categoryColor = chart.categoryLabelStyle?.color ?? axisColor;
  const dataColor = chart.dataLabelStyle?.color ?? ink;
  const titleColor = chart.titleStyle?.color ?? ink;
  const legendColor = chart.legendStyle?.color ?? ink;
  // c:chartSpace/c:txPr sets the chart-wide default font; a per-part txPr wins.
  const defaultFont = chart.chartTextStyle?.fontFamily ?? 'Arial';
  const defaultEaFont = chart.chartTextStyle?.eaFontFamily;
  const axisFont = cssFontFamily(
    chart.axisLabelStyle?.fontFamily ?? defaultFont,
    chart.axisLabelStyle?.eaFontFamily ?? defaultEaFont
  );
  const categoryFont = cssFontFamily(
    chart.categoryLabelStyle?.fontFamily ?? defaultFont,
    chart.categoryLabelStyle?.eaFontFamily ?? defaultEaFont
  );
  const titleFont = cssFontFamily(
    chart.titleStyle?.fontFamily ?? defaultFont,
    chart.titleStyle?.eaFontFamily ?? defaultEaFont
  );
  const legendFont = cssFontFamily(
    chart.legendStyle?.fontFamily ?? defaultFont,
    chart.legendStyle?.eaFontFamily ?? defaultEaFont
  );
  const axisStroke = chart.axisLineColor ?? '#94A3B8';
  const categoryAxisStroke = chart.categoryAxisLineColor ?? axisStroke;
  const gridStroke = chart.gridlineColor ?? '#E2E8F0';
  const axisStrokeWidth = ((chart.axisLineWidth ?? 1) * 4) / 3;
  const categoryAxisStrokeWidth =
    ((chart.categoryAxisLineWidth ?? chart.axisLineWidth ?? 1) * 4) / 3;
  const gridStrokeWidth = ((chart.gridlineWidth ?? 0.5) * 4) / 3;
  const axisDash = chart.axisLineDash ? ` stroke-dasharray="${chart.axisLineDash}"` : '';
  const categoryAxisDash = chart.categoryAxisLineDash
    ? ` stroke-dasharray="${chart.categoryAxisLineDash}"`
    : '';
  const gridDash = chart.gridlineDash ? ` stroke-dasharray="${chart.gridlineDash}"` : '';
  const categoryGridStroke = chart.categoryGridlineColor ?? gridStroke;
  const categoryGridStrokeWidth = ((chart.categoryGridlineWidth ?? 0.5) * 4) / 3;
  const categoryGridDash = chart.categoryGridlineDash
    ? ` stroke-dasharray="${chart.categoryGridlineDash}"`
    : '';
  const areaId = `chart-area-${Math.round(item.x)}-${Math.round(item.y)}-${Math.round(item.width)}-${Math.round(item.height)}`;
  const areaRadius = chart.roundedCorners
    ? Math.min(8, Math.min(item.width, item.height) * 0.06)
    : 0;
  const hasArea =
    !!chart.background && chart.background !== 'none' && chart.background !== 'transparent';
  // c:chartSpace/c:spPr/a:ln outlines the whole chart area; it draws even when
  // the area has no fill of its own.
  const areaStroke = chart.areaBorder
    ? ` stroke="${chart.areaBorder}" stroke-width="${(((chart.areaBorderWidth ?? 1) * 4) / 3).toFixed(2)}"`
    : '';
  let body = '';
  let areaSuffix = '';
  if (hasArea) {
    if (areaRadius > 0) {
      body +=
        `<defs><clipPath id="${areaId}-clip"><rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" rx="${areaRadius}"/></clipPath>` +
        `<filter id="${areaId}-shadow" x="-10%" y="-10%" width="120%" height="125%"><feDropShadow dx="0" dy="1" stdDeviation="3" flood-color="#0F172A" flood-opacity="0.10"/></filter></defs>` +
        `<rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" rx="${areaRadius}" fill="${chart.background}" stroke="${chart.areaBorder ?? '#E2E8F0'}" stroke-width="${chart.areaBorder ? (((chart.areaBorderWidth ?? 1) * 4) / 3).toFixed(2) : '0.5'}" filter="url(#${areaId}-shadow)"/>` +
        `<g clip-path="url(#${areaId}-clip)">`;
      areaSuffix = '</g>';
    } else {
      body += `<rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" fill="${chart.background}"${areaStroke}/>`;
    }
  } else if (chart.areaBorder) {
    body += `<rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" fill="none"${areaStroke}/>`;
  }
  // The plot-area fill/outline paints the inner rectangle the marks sit on,
  // behind the gridlines and bars.
  if (chart.plotAreaFill || chart.plotAreaBorder) {
    // The a:ln colour, width and dash all apply to the plot rectangle.
    const stroke = chart.plotAreaBorder
      ? ` stroke="${chart.plotAreaBorder}" stroke-width="${(((chart.plotAreaBorderWidth ?? 1) * 4) / 3).toFixed(2)}"${chart.plotAreaBorderDash ? ` stroke-dasharray="${chart.plotAreaBorderDash}"` : ''}`
      : ' stroke="none"';
    body += `<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${w.toFixed(2)}" height="${h.toFixed(2)}" fill="${chart.plotAreaFill ?? 'none'}"${stroke}/>`;
  }
  // c:title/c:spPr paints a box behind the title text. Its width tracks the
  // longest title line at the title font size.
  if (geometry.titles.length && (chart.titleFill || chart.titleBorder)) {
    const widest = geometry.titles.reduce((max, line) => Math.max(max, line.length), 0);
    const boxWidth = Math.min(item.width - 8, widest * geometry.titlePx * 0.56 + 16);
    const boxHeight = geometry.titles.length * geometry.titleLineHeight + 6;
    const boxX = item.x + (item.width - boxWidth) / 2;
    const boxY = item.y + geometry.titlePx - geometry.titlePx * 0.9;
    const boxStroke = chart.titleBorder
      ? ` stroke="${chart.titleBorder}" stroke-width="${(((chart.titleBorderWidth ?? 1) * 4) / 3).toFixed(2)}"${chart.titleBorderDash ? ` stroke-dasharray="${chart.titleBorderDash}"` : ''}`
      : '';
    body += `<rect x="${boxX.toFixed(2)}" y="${boxY.toFixed(2)}" width="${boxWidth.toFixed(2)}" height="${boxHeight.toFixed(2)}" fill="${chart.titleFill ?? 'none'}"${boxStroke}/>`;
  }
  // c:title/c:txPr/a:bodyPr@rot rotates the whole title about the chart centre.
  const titleRotation = chart.titleRotation;
  const titleTransform =
    titleRotation !== undefined && Math.abs(titleRotation) >= 0.01
      ? ` transform="rotate(${titleRotation} ${(item.x + item.width / 2).toFixed(2)} ${(item.y + geometry.titlePx + ((geometry.titles.length - 1) * geometry.titleLineHeight) / 2).toFixed(2)})"`
      : '';
  geometry.titles.forEach((line, index) => {
    body += `<text x="${item.x + item.width / 2}" y="${item.y + geometry.titlePx + index * geometry.titleLineHeight}"${titleTransform} text-anchor="middle" font-size="${geometry.titlePx.toFixed(2)}" font-family="${escape(titleFont)}"${chartTextWeight(chart.titleStyle)} fill="${titleColor}">${escape(line)}</text>`;
  });
  // A broken series reference (usually a deleted source worksheet) leaves the
  // cached values as a historical snapshot only; the chart says so instead of
  // letting the snapshot pass for current data.
  if (chart.deletedSources?.length || chart.titleSourceDeleted) {
    const notice = '历史快照：数据源已删除，不再更新';
    const affected = [
      ...(chart.titleSourceDeleted ? ['标题数据源已删除'] : []),
      ...(chart.deletedSources?.length ? [`受影响系列：${chart.deletedSources.join('、')}`] : [])
    ].join('；');
    const noticeY = y + h / 2;
    body +=
      `<text x="${(x + w / 2).toFixed(2)}" y="${(noticeY - 8).toFixed(2)}" text-anchor="middle" font-size="13" font-family="${escape(titleFont)}" fill="${titleColor}">${escape(notice)}</text>` +
      `<text x="${(x + w / 2).toFixed(2)}" y="${(noticeY + 10).toFixed(2)}" text-anchor="middle" font-size="11" font-family="${escape(titleFont)}" fill="${titleColor}">${escape(affected)}</text>`;
  }
  const sideLegend = geometry.sideLegendActive;
  const topRightLegend = chart.legendPosition === 'topRight' && !sideLegend;
  // c:legend/c:spPr paints a box behind the legend text.
  if (geometry.legends.length && (chart.legendFill || chart.legendBorder)) {
    const widest = geometry.legends.reduce(
      (max, line) => Math.max(max, legendLineWidth(line, geometry.legendPx)),
      0
    );
    const boxWidth = Math.min(item.width - 8, widest + 16);
    const boxHeight = geometry.legends.length * geometry.legendLineHeight + 4;
    const legendTop = sideLegend ? geometry.sideLegendTop : geometry.legendTop;
    const boxX = sideLegend
      ? item.x + geometry.sideLegendX - 6
      : topRightLegend
        ? item.x + item.width - 8 - boxWidth
        : item.x + (item.width - boxWidth) / 2;
    const boxY = item.y + legendTop - geometry.legendPx - 2;
    const boxStroke = chart.legendBorder
      ? ` stroke="${chart.legendBorder}" stroke-width="${(((chart.legendBorderWidth ?? 1) * 4) / 3).toFixed(2)}"${chart.legendBorderDash ? ` stroke-dasharray="${chart.legendBorderDash}"` : ''}`
      : '';
    body += `<rect x="${boxX.toFixed(2)}" y="${boxY.toFixed(2)}" width="${boxWidth.toFixed(2)}" height="${boxHeight.toFixed(2)}" fill="${chart.legendFill ?? 'none'}"${boxStroke}/>`;
  }
  const legendKeyColor = (index: number): string =>
    chart.kind === 'pie' || chart.kind === 'doughnut'
      ? (chart.pointColors?.[index] ??
        chartPointColor(chart, index) ??
        chart.series[0]?.color ??
        '#4F81BD')
      : (chart.series[index]?.color ?? '#4F81BD');
  geometry.legends.forEach((line, index) => {
    const lineWidth = legendLineWidth(line, geometry.legendPx);
    const start = sideLegend
      ? item.x + geometry.sideLegendX
      : topRightLegend
        ? item.x + item.width - 8 - lineWidth
        : item.x + (item.width - lineWidth) / 2;
    const legendTop = sideLegend ? geometry.sideLegendTop : geometry.legendTop;
    const baseline = item.y + legendTop + index * geometry.legendLineHeight;
    const key = geometry.legendPx * 0.75;
    for (const entry of line) {
      const textX = start + entry.x;
      if (entry.index !== undefined) {
        const keyX = textX - geometry.legendPx * 1.15;
        body +=
          chart.kind === 'line'
            ? `<rect x="${keyX.toFixed(2)}" y="${(baseline - key * 0.65).toFixed(2)}" width="${(key * 1.2).toFixed(2)}" height="2.5" fill="${legendKeyColor(entry.index)}"/>`
            : `<rect x="${keyX.toFixed(2)}" y="${(baseline - key).toFixed(2)}" width="${key.toFixed(2)}" height="${key.toFixed(2)}" fill="${legendKeyColor(entry.index)}"/>`;
      }
      body += `<text x="${textX.toFixed(2)}" y="${baseline.toFixed(2)}" text-anchor="start" font-size="${geometry.legendPx.toFixed(2)}" font-family="${escape(legendFont)}"${chartTextWeight(chart.legendStyle)} fill="${legendColor}">${escape(entry.text)}</text>`;
    }
  });
  // Axis captions (c:catAx/c:title, c:valAx/c:title). On a column chart the
  // value-axis title runs vertically at the far left and the category-axis
  // title sits under the category labels; a bar chart swaps them. A caption's
  // own c:title/c:txPr overrides the axis tick-label style.
  const titleAttrs = (style: DisplayChart['axisLabelStyle']) => {
    const size = ((style?.fontSizePt ?? chart.axisLabelStyle?.fontSizePt ?? 10) * 4) / 3;
    const color = style?.color ?? axisColor;
    const font = cssFontFamily(
      style?.fontFamily ?? chart.axisLabelStyle?.fontFamily ?? defaultFont,
      style?.eaFontFamily ?? chart.axisLabelStyle?.eaFontFamily ?? defaultEaFont
    );
    return `text-anchor="middle" font-size="${size.toFixed(2)}" font-family="${escape(font)}"${chartTextWeight(style ?? chart.axisLabelStyle)} fill="${color}"`;
  };
  const verticalTitle = (text: string, cx: number, cy: number, attrs: string) =>
    `<text x="${cx.toFixed(2)}" y="${cy.toFixed(2)}" transform="rotate(-90 ${cx.toFixed(2)} ${cy.toFixed(2)})" ${attrs}>${escape(text)}</text>`;
  const horizontalTitle = (text: string, cx: number, cy: number, attrs: string) =>
    `<text x="${cx.toFixed(2)}" y="${cy.toFixed(2)}" ${attrs}>${escape(text)}</text>`;
  // c:title/c:txPr/a:bodyPr@rot overrides the default orientation: 0° keeps the
  // caption horizontal, any other angle rotates it clockwise about its anchor.
  const orientedTitle = (
    text: string,
    cx: number,
    cy: number,
    rotation: number | undefined,
    attrs: string
  ) => {
    if (rotation === undefined) return undefined;
    const transform =
      Math.abs(rotation) < 0.01
        ? ''
        : ` transform="rotate(${rotation} ${cx.toFixed(2)} ${cy.toFixed(2)})"`;
    return `<text x="${cx.toFixed(2)}" y="${cy.toFixed(2)}"${transform} ${attrs}>${escape(text)}</text>`;
  };
  const barChart = chart.kind === 'bar';
  if (chart.valueAxisTitle) {
    const attrs = titleAttrs(chart.valueAxisTitleStyle);
    const cx = barChart ? x + w / 2 : item.x + geometry.axisTitleLine * 0.5;
    const cy = barChart ? y + h + geometry.axisPx * 1.1 + geometry.axisTitleLine : y + h / 2;
    body +=
      orientedTitle(chart.valueAxisTitle, cx, cy, chart.valueAxisTitleRotation, attrs) ??
      (barChart
        ? horizontalTitle(chart.valueAxisTitle, cx, cy, attrs)
        : verticalTitle(chart.valueAxisTitle, cx, cy, attrs));
  }
  if (chart.categoryAxisTitle) {
    const attrs = titleAttrs(chart.categoryAxisTitleStyle);
    const cx = barChart ? item.x + geometry.axisTitleLine * 0.5 : x + w / 2;
    const cy = barChart ? y + h / 2 : y + h + geometry.categoryBaseline + geometry.axisTitleLine;
    body +=
      orientedTitle(chart.categoryAxisTitle, cx, cy, chart.categoryAxisTitleRotation, attrs) ??
      (barChart
        ? verticalTitle(chart.categoryAxisTitle, cx, cy, attrs)
        : horizontalTitle(chart.categoryAxisTitle, cx, cy, attrs));
  }
  // A deleted category axis drops both its line and its labels; tickLblPos=none
  // keeps the line but hides the labels, matching PowerPoint.
  const showCategoryAxis = chart.categoryAxisVisible !== false;
  const showCategoryLabels = showCategoryAxis && chart.categoryAxisLabelsVisible !== false;
  if (showCategoryLabels)
    geometry.labels.forEach((lines, index) => {
      // c:catAx/c:tickLblSkip labels every nth category; the others stay blank.
      if (chart.categoryLabelSkip && index % chart.categoryLabelSkip !== 0) return;
      lines.forEach((line, lineIndex) => {
        const horizontal = chart.kind === 'bar';
        // tickLblPos high/low or valAx crosses=max puts the labels at the far
        // end of the axis (top of a column, right of a bar).
        const atMax = chart.categoryAxisAtMax === true;
        const farEnd = chart.categoryLabelAtFarEnd === true || (!horizontal && atMax);
        const slotIndex = categorySlot(index);
        // c:catAx/c:lblOffset scales the label's distance from the axis (100 =
        // default). A larger offset pushes the labels further out.
        const offsetScale =
          chart.categoryLabelOffset !== undefined
            ? Math.max(0, chart.categoryLabelOffset) / 100
            : 1;
        const offsetExtra = (offsetScale - 1) * geometry.categoryBaseline;
        const labelX = horizontal
          ? atMax
            ? x + w + 4
            : item.x + 4 - offsetExtra
          : x + ((slotIndex + 0.5) * w) / chart.categories.length;
        // A raised category axis (all-negative at the top edge, or c:crossesAt
        // lifting it) takes its labels with it: above the axis at the top, or
        // just below it when it crosses mid-plot. crosses=min pins it back to the
        // bottom, so it is no longer "at top".
        const atLow = chart.categoryLabelsAtLow === true;
        const atTop =
          !horizontal && !atLow && categoryAxisLineY <= y + 0.5 && chart.categoryAxisAtMin !== true;
        // tickLblPos high/low places the labels at the far end of the axis: the
        // top of a column chart's category axis, or the right of a bar's.
        const labelY = horizontal
          ? y +
            ((slotIndex + 0.5) * h) / chart.categories.length +
            geometry.categoryPx * 0.35 +
            (lineIndex - (lines.length - 1) / 2) * geometry.categoryLineHeight
          : farEnd || atTop
            ? categoryAxisLineY -
              geometry.categoryPx * 0.4 +
              lineIndex * geometry.categoryLineHeight
            : categoryAxisRaised && !atLow
              ? categoryAxisLineY +
                geometry.categoryPx * 0.9 +
                lineIndex * geometry.categoryLineHeight
              : y +
                h +
                geometry.categoryBaseline +
                offsetExtra +
                lineIndex * geometry.categoryLineHeight +
                (chart.kind === 'column' && anyValueLabels && min < 0 ? 14 : 0);
        // c:catAx/c:lblAlgn: ctr (default), l (start) or r (end) within the slot.
        const anchor = horizontal
          ? 'start'
          : chart.categoryLabelAlign === 'l'
            ? 'start'
            : chart.categoryLabelAlign === 'r'
              ? 'end'
              : 'middle';
        // c:catAx/c:txPr/a:bodyPr@rot rotates each category tick label about its
        // own anchor.
        const rot = chart.categoryLabelRotation;
        const labelTransform =
          rot !== undefined && Math.abs(rot) >= 0.01
            ? ` transform="rotate(${rot} ${labelX.toFixed(2)} ${labelY.toFixed(2)})"`
            : '';
        body += `<text x="${labelX.toFixed(2)}" y="${labelY.toFixed(2)}"${labelTransform} text-anchor="${anchor}" font-size="${geometry.categoryPx.toFixed(2)}" font-family="${escape(categoryFont)}"${chartTextWeight(chart.categoryLabelStyle)} fill="${categoryColor}">${escape(line)}</text>`;
      });
    });
  if (axisScale) {
    const horizontal = chart.kind === 'bar';
    // c:catAx/c:crosses val="max": the value axis crosses the category axis at
    // its maximum, moving it to the far edge of the plot (right on a column
    // chart, top on a bar chart).
    const valueAxisRight = !horizontal && chart.valueAxisAtMax === true;
    const valueAxisFar = horizontal && chart.valueAxisAtMax === true;
    // Category-axis major gridlines run perpendicular to the category axis:
    // vertical on a column chart, horizontal on a bar chart. They fall on the
    // category boundaries (both plot edges), or on the category centres when
    // c:crossBetween is midCat.
    const midCategory = chart.categoryAxisMidCategory === true;
    if (chart.showCategoryGridlines) {
      const count = Math.max(1, chart.categories.length);
      // Boundaries: 0..count fractions; midCat: count centres.
      const fractions = midCategory
        ? Array.from({ length: count }, (_, index) => (index + 0.5) / count)
        : Array.from({ length: count + 1 }, (_, index) => index / count);
      for (const fraction of fractions) {
        if (horizontal) {
          const py = y + fraction * h;
          body += `<line x1="${x.toFixed(2)}" y1="${py.toFixed(2)}" x2="${(x + w).toFixed(2)}" y2="${py.toFixed(2)}" stroke="${categoryGridStroke}" stroke-width="${categoryGridStrokeWidth.toFixed(2)}"${categoryGridDash}/>`;
        } else {
          const px = x + fraction * w;
          body += `<line x1="${px.toFixed(2)}" y1="${y.toFixed(2)}" x2="${px.toFixed(2)}" y2="${(y + h).toFixed(2)}" stroke="${categoryGridStroke}" stroke-width="${categoryGridStrokeWidth.toFixed(2)}"${categoryGridDash}/>`;
        }
      }
    }
    // Category-axis major tick marks: a stub at each category boundary. On a
    // column chart they hang below the bottom axis; on a bar chart they jut left
    // of the left axis. tickLblPos=none still leaves the ticks unless the marks
    // themselves are none.
    const categoryTickMark = chart.categoryTickMark ?? 'none';
    if (showCategoryAxis && categoryTickMark !== 'none' && chart.categories.length) {
      const count = chart.categories.length;
      const out = categoryTickMark === 'out' || categoryTickMark === 'cross';
      const into = categoryTickMark === 'in' || categoryTickMark === 'cross';
      const markSkip = chart.categoryTickMarkSkip;
      // A tick on each category boundary (0 and the last included), or on each
      // category centre when c:crossBetween is midCat.
      const fractions = midCategory
        ? Array.from({ length: count }, (_, index) => (index + 0.5) / count)
        : Array.from({ length: count + 1 }, (_, index) => index / count);
      fractions.forEach((fraction, index) => {
        // c:tickMarkSkip draws a tick every nth boundary (0 and the last always).
        if (!midCategory && markSkip && index !== 0 && index !== count && index % markSkip !== 0)
          return;
        if (horizontal) {
          const py = y + fraction * h;
          const from = out ? x - 4 : x;
          const to = into ? x + 4 : x;
          body += `<line x1="${from.toFixed(2)}" y1="${py.toFixed(2)}" x2="${to.toFixed(2)}" y2="${py.toFixed(2)}" stroke="${categoryAxisStroke}" stroke-width="${categoryAxisStrokeWidth.toFixed(2)}"${categoryAxisDash}/>`;
        } else {
          const px = x + fraction * w;
          const from = out ? categoryAxisLineY + 4 : categoryAxisLineY;
          const to = into ? categoryAxisLineY - 4 : categoryAxisLineY;
          body += `<line x1="${px.toFixed(2)}" y1="${from.toFixed(2)}" x2="${px.toFixed(2)}" y2="${to.toFixed(2)}" stroke="${categoryAxisStroke}" stroke-width="${categoryAxisStrokeWidth.toFixed(2)}"${categoryAxisDash}/>`;
        }
      });
    }
    // A tick stub extends out from the axis line (out), into the plot (in) or
    // both ways (cross); majorTickMark=none draws none.
    const tickMark = chart.valueAxis?.majorTickMark ?? 'out';
    const tickStroke = `stroke="${axisStroke}" stroke-width="${axisStrokeWidth.toFixed(2)}"${axisDash}`;
    const verticalTick = (px: number, py: number) => {
      if (tickMark === 'none') return '';
      const out = tickMark === 'out' || tickMark === 'cross';
      const into = tickMark === 'in' || tickMark === 'cross';
      const from = out ? px - 4 : px;
      const to = into ? px + 4 : px;
      return `<line x1="${from.toFixed(2)}" y1="${py.toFixed(2)}" x2="${to.toFixed(2)}" y2="${py.toFixed(2)}" ${tickStroke}/>`;
    };
    const horizontalTick = (px: number, py: number) => {
      if (tickMark === 'none') return '';
      const out = tickMark === 'out' || tickMark === 'cross';
      const into = tickMark === 'in' || tickMark === 'cross';
      const from = out ? py + 4 : py;
      const to = into ? py - 4 : py;
      return `<line x1="${px.toFixed(2)}" y1="${from.toFixed(2)}" x2="${px.toFixed(2)}" y2="${to.toFixed(2)}" ${tickStroke}/>`;
    };
    // c:minorGridlines draws faint gridlines at each c:minorUnit step between
    // the major ones; c:minorTickMark draws a small stub at those steps. Skip
    // values that coincide with a major tick.
    const minorUnit = chart.valueAxis?.minorUnit;
    const minorTickMark = chart.valueAxis?.minorTickMark;
    const minorTickOut = minorTickMark === 'out' || minorTickMark === 'cross';
    const minorTickIn = minorTickMark === 'in' || minorTickMark === 'cross';
    // c:minorGridlines/c:spPr overrides the major gridline colour/width/dash.
    const minorGridStroke = chart.valueAxis?.minorGridlineColor ?? gridStroke;
    const minorGridStrokeWidth =
      chart.valueAxis?.minorGridlineWidth !== undefined
        ? ((chart.valueAxis.minorGridlineWidth * 4) / 3).toFixed(2)
        : gridStrokeWidth.toFixed(2);
    const minorGridDash = chart.valueAxis?.minorGridlineDash
      ? ` stroke-dasharray="${chart.valueAxis.minorGridlineDash}"`
      : gridDash;
    if (
      (chart.valueAxis?.showMinorGridlines || minorTickMark) &&
      minorUnit !== undefined &&
      minorUnit > 0
    ) {
      const majorSet = new Set(axisScale.ticks.map((value) => Number(value.toFixed(6))));
      for (
        let value = axisScale.min;
        value <= axisScale.max + minorUnit * 1e-6;
        value += minorUnit
      ) {
        const rounded = Number(value.toFixed(6));
        if (majorSet.has(rounded)) continue;
        if (horizontal) {
          const px = valueX(rounded);
          if (chart.valueAxis?.showMinorGridlines)
            body += `<line x1="${px.toFixed(2)}" y1="${y.toFixed(2)}" x2="${px.toFixed(2)}" y2="${(y + h).toFixed(2)}" stroke="${minorGridStroke}" stroke-width="${minorGridStrokeWidth}" opacity="0.5"${minorGridDash}/>`;
          if (minorTickMark) {
            const from = minorTickOut ? y + h + 3 : y + h;
            const to = minorTickIn ? y + h - 3 : y + h;
            body += `<line x1="${px.toFixed(2)}" y1="${from.toFixed(2)}" x2="${px.toFixed(2)}" y2="${to.toFixed(2)}" ${tickStroke}/>`;
          }
        } else {
          const py = valueY(rounded);
          if (chart.valueAxis?.showMinorGridlines)
            body += `<line x1="${x.toFixed(2)}" y1="${py.toFixed(2)}" x2="${(x + w).toFixed(2)}" y2="${py.toFixed(2)}" stroke="${minorGridStroke}" stroke-width="${minorGridStrokeWidth}" opacity="0.5"${minorGridDash}/>`;
          if (minorTickMark) {
            const from = minorTickOut ? x - 3 : x;
            const to = minorTickIn ? x + 3 : x;
            body += `<line x1="${from.toFixed(2)}" y1="${py.toFixed(2)}" x2="${to.toFixed(2)}" y2="${py.toFixed(2)}" ${tickStroke}/>`;
          }
        }
      }
    }
    // c:valAx/c:txPr/a:bodyPr@rot rotates each value tick label about its anchor.
    const axisLabelRot = chart.axisLabelRotation;
    const axisLabelTransform = (px: number, py: number) =>
      axisLabelRot !== undefined && Math.abs(axisLabelRot) >= 0.01
        ? ` transform="rotate(${axisLabelRot} ${px.toFixed(2)} ${py.toFixed(2)})"`
        : '';
    for (const tick of axisScale.ticks) {
      if (horizontal) {
        const px = valueX(tick);
        if (chart.valueAxis?.showGridlines !== false && tick !== axisScale.min) {
          body += `<line x1="${px.toFixed(2)}" y1="${y.toFixed(2)}" x2="${px.toFixed(2)}" y2="${(y + h).toFixed(2)}" stroke="${gridStroke}" stroke-width="${gridStrokeWidth.toFixed(2)}"${gridDash}/>`;
        }
        if (chart.valueAxis?.visible !== false) {
          // tickLblPos=none hides only the label text; the axis line and its
          // tick stubs stay. crosses=max or tickLblPos high/low puts the axis or
          // its labels at the top edge.
          const far = valueAxisFar || chart.valueAxis?.labelsAtFarEnd === true;
          const axisEdgeY = valueAxisFar ? y : y + h;
          const labelY = far ? y - geometry.axisPx * 0.35 : y + h + geometry.axisPx * 1.1;
          const label =
            chart.valueAxis?.labelsVisible !== false
              ? `<text x="${px.toFixed(2)}" y="${labelY.toFixed(2)}"${axisLabelTransform(px, labelY)} text-anchor="middle" font-size="${geometry.axisPx.toFixed(2)}" font-family="${escape(axisFont)}"${chartTextWeight(chart.axisLabelStyle)} fill="${axisColor}">${formatChartAxisValue(tick, chart.valueAxis?.formatCode, chart.valueAxis?.displayUnit)}</text>`
              : '';
          body += horizontalTick(px, axisEdgeY) + label;
        }
      } else {
        const py = valueY(tick);
        if (chart.valueAxis?.showGridlines !== false && tick !== axisScale.min) {
          body += `<line x1="${x.toFixed(2)}" y1="${py.toFixed(2)}" x2="${(x + w).toFixed(2)}" y2="${py.toFixed(2)}" stroke="${gridStroke}" stroke-width="${gridStrokeWidth.toFixed(2)}"${gridDash}/>`;
        }
        if (chart.valueAxis?.visible !== false) {
          // crosses=max draws the value axis (and its labels) on the right edge;
          // tickLblPos high/low moves only the labels there.
          const labelsRight = valueAxisRight || chart.valueAxis?.labelsAtFarEnd === true;
          const axisEdge = valueAxisRight ? x + w : x;
          const labelX = axisEdge + (labelsRight ? geometry.axisGap : -geometry.axisGap);
          const labelY = py + geometry.axisPx * 0.35;
          const label =
            chart.valueAxis?.labelsVisible !== false
              ? `<text x="${labelX.toFixed(2)}" y="${labelY.toFixed(2)}"${axisLabelTransform(labelX, labelY)} text-anchor="${labelsRight ? 'start' : 'end'}" font-size="${geometry.axisPx.toFixed(2)}" font-family="${escape(axisFont)}"${chartTextWeight(chart.axisLabelStyle)} fill="${axisColor}">${formatChartAxisValue(tick, chart.valueAxis?.formatCode, chart.valueAxis?.displayUnit)}</text>`
              : '';
          body += verticalTick(axisEdge, py) + label;
        }
      }
    }
    // c:dispUnits/c:dispUnitsLbl captions the unit-scaled value axis ("Thousands").
    // It sits past the last label at the axis's far end.
    if (
      chart.valueAxis?.displayUnitLabel &&
      chart.valueAxis.visible !== false &&
      chart.valueAxis.labelsVisible !== false
    ) {
      const caption = escape(chart.valueAxis.displayUnitLabel);
      if (horizontal) {
        // Bar: the value axis runs along the bottom (or the top when it crossed
        // to the far edge); the caption sits past the right end.
        const cy = valueAxisFar ? y - geometry.axisPx * 0.35 : y + h + geometry.axisPx * 1.1;
        body += `<text x="${(x + w).toFixed(2)}" y="${cy.toFixed(2)}" text-anchor="end" font-size="${geometry.axisPx.toFixed(2)}" font-family="${escape(axisFont)}"${chartTextWeight(chart.axisLabelStyle)} fill="${axisColor}">${caption}</text>`;
      } else {
        // Column: the value axis runs up the left (or the right when it crossed
        // to the far edge); the caption sits above the topmost label.
        const cx = valueAxisRight ? x + w + geometry.axisGap : x - geometry.axisGap;
        body += `<text x="${cx.toFixed(2)}" y="${(y - geometry.axisPx * 0.4).toFixed(2)}" text-anchor="${valueAxisRight ? 'start' : 'end'}" font-size="${geometry.axisPx.toFixed(2)}" font-family="${escape(axisFont)}"${chartTextWeight(chart.axisLabelStyle)} fill="${axisColor}">${caption}</text>`;
      }
    }
    // A column chart's value axis is the left line and its category axis the
    // bottom one; a bar chart is the reverse. Each axis carries its own dash,
    // and a deleted axis drops its line.
    const valueLeftLine = `<line x1="${x.toFixed(2)}" y1="${y.toFixed(2)}" x2="${x.toFixed(2)}" y2="${(y + h).toFixed(2)}" stroke="${axisStroke}" stroke-width="${axisStrokeWidth.toFixed(2)}"${axisDash}/>`;
    const valueBottomLine = `<line x1="${x.toFixed(2)}" y1="${(y + h).toFixed(2)}" x2="${(x + w).toFixed(2)}" y2="${(y + h).toFixed(2)}" stroke="${axisStroke}" stroke-width="${axisStrokeWidth.toFixed(2)}"${axisDash}/>`;
    const categoryLeftLine = `<line x1="${x.toFixed(2)}" y1="${y.toFixed(2)}" x2="${x.toFixed(2)}" y2="${(y + h).toFixed(2)}" stroke="${categoryAxisStroke}" stroke-width="${categoryAxisStrokeWidth.toFixed(2)}"${categoryAxisDash}/>`;
    const categoryBottomLine = `<line x1="${x.toFixed(2)}" y1="${categoryAxisLineY.toFixed(2)}" x2="${(x + w).toFixed(2)}" y2="${categoryAxisLineY.toFixed(2)}" stroke="${categoryAxisStroke}" stroke-width="${categoryAxisStrokeWidth.toFixed(2)}"${categoryAxisDash}/>`;
    const valueRightLine = `<line x1="${(x + w).toFixed(2)}" y1="${y.toFixed(2)}" x2="${(x + w).toFixed(2)}" y2="${(y + h).toFixed(2)}" stroke="${axisStroke}" stroke-width="${axisStrokeWidth.toFixed(2)}"${axisDash}/>`;
    const valueTopLine = `<line x1="${x.toFixed(2)}" y1="${y.toFixed(2)}" x2="${(x + w).toFixed(2)}" y2="${y.toFixed(2)}" stroke="${axisStroke}" stroke-width="${axisStrokeWidth.toFixed(2)}"${axisDash}/>`;
    // c:valAx/c:crosses=max moves the category axis to the value axis's far end
    // (the top of a column, the right of a bar).
    const categoryTopLine = `<line x1="${x.toFixed(2)}" y1="${y.toFixed(2)}" x2="${(x + w).toFixed(2)}" y2="${y.toFixed(2)}" stroke="${categoryAxisStroke}" stroke-width="${categoryAxisStrokeWidth.toFixed(2)}"${categoryAxisDash}/>`;
    const categoryRightLine = `<line x1="${(x + w).toFixed(2)}" y1="${y.toFixed(2)}" x2="${(x + w).toFixed(2)}" y2="${(y + h).toFixed(2)}" stroke="${categoryAxisStroke}" stroke-width="${categoryAxisStrokeWidth.toFixed(2)}"${categoryAxisDash}/>`;
    const categoryAxisAtMax = chart.categoryAxisAtMax === true;
    const leftLine = chart.kind === 'bar' ? categoryLeftLine : valueLeftLine;
    const bottomLine = chart.kind === 'bar' ? valueBottomLine : categoryBottomLine;
    const valueAxisVisible = chart.valueAxis?.visible !== false;
    const leftVisible = chart.kind === 'bar' ? showCategoryAxis : valueAxisVisible;
    const bottomVisible = chart.kind === 'bar' ? valueAxisVisible : showCategoryAxis;
    if (categoryAxisAtMax) {
      // The category axis moved to the far edge; the value axis stays put.
      if (chart.kind === 'bar') {
        if (valueAxisVisible) body += valueBottomLine;
        if (showCategoryAxis) body += categoryRightLine;
      } else {
        if (valueAxisVisible) body += valueLeftLine;
        if (showCategoryAxis) body += categoryTopLine;
      }
    } else if (valueAxisRight) {
      // The value axis moved to the right edge; the category axis stays put.
      if (showCategoryAxis) body += chart.kind === 'bar' ? categoryLeftLine : categoryBottomLine;
      if (valueAxisVisible) body += valueRightLine;
    } else if (valueAxisFar) {
      // The value axis moved to the top edge; the category axis stays put.
      if (showCategoryAxis) body += categoryLeftLine;
      if (valueAxisVisible) body += valueTopLine;
    } else {
      if (leftVisible) body += leftLine;
      if (bottomVisible) body += bottomLine;
    }
  }
  // c:dLbls/c:numFmt@formatCode formats a data label's numeric part; the
  // percent-stacked labels already read as a percent, so they keep their form.
  const dataLabelNumber = (value: number, format = chart.dataLabelFormat) =>
    formatChartAxisValue(value, format);
  // c:dLbls turns each label part on independently (showVal/showCatName/
  // showSerName); bar, column and line labels join the enabled parts.
  const cartesianLabel = (
    series: DisplayChart['series'][number],
    index: number,
    plotted: number
  ) => {
    const point = chart.pointLabels?.[index];
    const showValues = point ? point.showValues === true : chart.showValues === true;
    const showCategoryName = point
      ? point.showCategoryName === true
      : chart.showCategoryName === true;
    const showSeriesName = point ? point.showSeriesName === true : chart.showSeriesName === true;
    const parts: string[] = [];
    if (showValues)
      parts.push(
        percentStacked
          ? `${Math.round(plotted)}%`
          : dataLabelNumber(series.values[index] ?? 0, point?.format ?? chart.dataLabelFormat)
      );
    if (showCategoryName) parts.push(chart.categories[index] ?? '');
    if (showSeriesName) parts.push(series.name);
    // c:dLbl/c:tx replaces the computed label with custom text.
    if (point?.text) return point.text;
    return parts.length
      ? parts.join(point?.separator ?? chart.dataLabelSeparator ?? ' · ')
      : undefined;
  };
  // A bar's fill: the per-point or series colour, inverted for a negative value
  // when c:invertIfNegative is on. The flag is per series, falling back to the
  // chart-level default (read from the first series). A series' explicit
  // c:invertIfNegative/c:spPr colour wins over the RGB-inversion fallback.
  const barFill = (color: string, value: number, series?: DisplayChart['series'][number]) => {
    // c:ser/c:spPr/a:noFill: an outline-only bar paints no fill.
    if (series?.noFill) return 'none';
    const invert = series?.invertNegative ?? chart.invertIfNegative;
    return invert && value < 0 ? (series?.negativeColor ?? invertedFill(color)) : color;
  };
  // A bar's colour: a per-point c:dPt on this series wins; the chart-level
  // point/vary colours apply to the first series only; otherwise the series
  // colour.
  const barColor = (
    series: DisplayChart['series'][number],
    seriesIndex: number,
    index: number
  ): string =>
    series.pointColors?.[index] ??
    ((seriesIndex === 0 && (chart.pointColors?.[index] ?? chartPointColor(chart, index))) ||
      series.color);
  // c:spPr/a:gradFill paints a mark with a gradient. Register one
  // <linearGradient> each time a mark needs it.
  let gradientSeq = 0;
  const gradientDefs: string[] = [];
  type ChartGradient = NonNullable<DisplayChart['series'][number]['gradient']>;
  const paintGradient = (gradient: ChartGradient): string => {
    const { stops, angleDeg } = gradient;
    const id = `chart-grad-${gradientSeq++}`;
    const angle = ((angleDeg % 360) * Math.PI) / 180;
    const x2 = (Math.cos(angle) + 1) / 2;
    const y2 = (Math.sin(angle) + 1) / 2;
    const stopMarkup = stops
      .map(
        (stop) => `<stop offset="${(stop.offset * 100).toFixed(1)}%" stop-color="${stop.color}"/>`
      )
      .join('');
    gradientDefs.push(
      `<linearGradient id="${id}" x1="${(1 - x2).toFixed(3)}" y1="${(1 - y2).toFixed(3)}" x2="${x2.toFixed(3)}" y2="${y2.toFixed(3)}">${stopMarkup}</linearGradient>`
    );
    return `url(#${id})`;
  };
  const gradientPaint = (series: DisplayChart['series'][number], value: number): string | null => {
    if (!series.gradient || series.noFill) return null;
    const invert = series.invertNegative ?? chart.invertIfNegative;
    if (invert && value < 0) return null;
    return paintGradient(series.gradient);
  };
  // c:spPr/a:pattFill paints a mark with a hatch pattern; register one
  // <pattern> each time a mark needs it.
  let patternSeq = 0;
  const patternDefs: string[] = [];
  type ChartPattern = NonNullable<DisplayChart['series'][number]['pattern']>;
  const paintPattern = (pattern: ChartPattern): string => {
    const { preset, foreground, background } = pattern;
    const id = `chart-patt-${patternSeq++}`;
    const motif =
      preset.includes('Horz') || preset.includes('dash')
        ? `<rect x="0" y="3" width="8" height="2" fill="${foreground}"/>`
        : preset.includes('vert') || preset.includes('Vert')
          ? `<rect x="3" y="0" width="2" height="8" fill="${foreground}"/>`
          : `<circle cx="2" cy="2" r="1.2" fill="${foreground}"/>`;
    patternDefs.push(
      `<pattern id="${id}" width="8" height="8" patternUnits="userSpaceOnUse"><rect width="8" height="8" fill="${background}"/>${motif}</pattern>`
    );
    return `url(#${id})`;
  };
  const patternPaint = (series: DisplayChart['series'][number], value: number): string | null => {
    if (!series.pattern || series.noFill) return null;
    const invert = series.invertNegative ?? chart.invertIfNegative;
    if (invert && value < 0) return null;
    return paintPattern(series.pattern);
  };
  // Every paint def the bars/slices registered, wrapped for a <defs> block. A
  // chart branch returns through this so its gradients/patterns resolve.
  const paintDefsPrefix = () => {
    const defs = gradientDefs.concat(patternDefs);
    return defs.length ? `<defs>${defs.join('')}</defs>` : '';
  };
  // A bar's paint: a series pattern or gradient wins over the flat colour when
  // the bar is not a per-point override and not an inverted negative.
  const barPaint = (
    series: DisplayChart['series'][number],
    seriesIndex: number,
    index: number,
    value: number
  ): string => {
    const color = barColor(series, seriesIndex, index);
    if (color === series.color) {
      const paint = patternPaint(series, value) ?? gradientPaint(series, value);
      if (paint) return paint;
    }
    return barFill(color, value, series);
  };
  // A bar/column's a:ln outline becomes the rect's stroke, including its dash.
  const barOutline = (series: DisplayChart['series'][number]) =>
    series.outlineColor
      ? ` stroke="${series.outlineColor}" stroke-width="${(((series.outlineWidth ?? 1) * 4) / 3).toFixed(2)}"${series.dash ? ` stroke-dasharray="${series.dash}"` : ''}`
      : '';
  const valueLabel = (
    value: number | string,
    px: number,
    py: number,
    anchor: string,
    style = chart.dataLabelStyle,
    rotation = chart.dataLabelRotation,
    fill = chart.dataLabelFill,
    border: string | undefined = chart.dataLabelBorder,
    legendKey: boolean | undefined = undefined,
    borderWidth: number | undefined = undefined
  ) => {
    const size = ((style?.fontSizePt ?? 10) * 4) / 3;
    const color = style?.color ?? dataColor;
    const family = cssFontFamily(
      style?.fontFamily ?? chart.dataLabelStyle?.fontFamily ?? defaultFont,
      style?.eaFontFamily ?? chart.dataLabelStyle?.eaFontFamily ?? defaultEaFont
    );
    const swatch = legendKeySwatch(
      String(value),
      px,
      py,
      anchor,
      size,
      color,
      legendKey ?? chart.showLegendKey
    );
    const background = labelBackground(
      String(value),
      px,
      py,
      anchor,
      size,
      fill,
      border,
      borderWidth
    );
    const transform = labelRotation(px, py, rotation);
    return `${background}${swatch}<text x="${px.toFixed(2)}" y="${py.toFixed(2)}"${transform} text-anchor="${anchor}" font-size="${size.toFixed(2)}" font-family="${escape(family)}"${chartTextWeight(style)} fill="${color}">${value}</text>`;
  };
  // c:dLbls/c:txPr/a:bodyPr@rot rotates the data-label text about its anchor; a
  // per-point c:dLbl rotation overrides the block-level value.
  const labelRotation = (px: number, py: number, rotation = chart.dataLabelRotation) =>
    rotation !== undefined && Math.abs(rotation) >= 0.01
      ? ` transform="rotate(${rotation} ${px.toFixed(2)} ${py.toFixed(2)})"`
      : '';
  // c:dLbls/c:spPr paints a filled (and optionally outlined) box behind a data
  // label. Text width is estimated from the glyph count, matching the swatch and
  // layout estimates.
  const labelBackground = (
    text: string,
    px: number,
    baseline: number,
    anchor: string,
    size: number,
    fill = chart.dataLabelFill,
    border: string | undefined = chart.dataLabelBorder,
    borderWidth: number | undefined = undefined
  ) => {
    if ((!fill && !border) || !text) return '';
    const width = text.length * size * 0.55 + 6;
    const left = anchor === 'middle' ? px - width / 2 : anchor === 'end' ? px - width : px;
    const strokeWidth = borderWidth ?? chart.dataLabelBorderWidth ?? 1;
    const stroke = border
      ? ` stroke="${border}" stroke-width="${((strokeWidth * 4) / 3).toFixed(2)}"`
      : '';
    return `<rect x="${left.toFixed(2)}" y="${(baseline - size).toFixed(2)}" width="${width.toFixed(2)}" height="${(size * 1.35).toFixed(2)}" fill="${fill ?? 'none'}"${stroke}/>`;
  };
  // c:showLegendKey puts a small colour swatch before a data label. Text width
  // is estimated from the glyph count so the swatch sits just left of the label.
  const legendKeySwatch = (
    text: string,
    px: number,
    baseline: number,
    anchor: string,
    size: number,
    color: string,
    enabled = chart.showLegendKey
  ) => {
    if (!enabled || !text) return '';
    const width = text.length * size * 0.55;
    const left = anchor === 'middle' ? px - width / 2 : anchor === 'end' ? px - width : px;
    const swatch = size * 0.9;
    return `<rect x="${(left - swatch - 2).toFixed(2)}" y="${(baseline - swatch).toFixed(2)}" width="${swatch.toFixed(2)}" height="${swatch.toFixed(2)}" fill="${color}"/>`;
  };
  if (chart.kind === 'pie' || chart.kind === 'doughnut') {
    // c:dPt/c:delete val="1" removes a slice outright; the deleted value does
    // not count towards the slice share either.
    const deletedSlices = new Set(chart.series[0]?.deletedPoints ?? []);
    const values = (chart.series[0]?.values ?? []).map((value, index) =>
      deletedSlices.has(index) ? 0 : value
    );
    const total = values.reduce((sum, value) => sum + Math.max(0, value), 0) || 1;
    // c:firstSliceAng rotates the first slice clockwise from 12 o'clock; the
    // renderer's baseline start is 12 o'clock (-π/2).
    let angle = -Math.PI / 2 + (((chart.firstSliceAngle ?? 0) % 360) * Math.PI) / 180;
    const cx = x + w / 2,
      cy = y + h / 2,
      r = Math.min(w, h) / 2 - 2;
    // c:holeSize is a percentage of the outer radius; absent keeps the
    // renderer's long-standing 0.45 hole.
    const holeRatio = chart.holeSizePercent !== undefined ? chart.holeSizePercent / 100 : 0.45;
    const inner = chart.kind === 'doughnut' ? r * holeRatio : 0;
    const border = chart.borderColor
      ? ` stroke="${chart.borderColor}" stroke-width="${(((chart.borderWidth ?? 0.75) * 4) / 3).toFixed(2)}"${chart.borderDash ? ` stroke-dasharray="${chart.borderDash}"` : ''} stroke-linejoin="round"`
      : '';
    values.forEach((value, index) => {
      if (deletedSlices.has(index)) return;
      const sweep = (Math.max(0, value) / total) * Math.PI * 2;
      const next = angle + sweep;
      const large = sweep > Math.PI ? 1 : 0;
      const middle = angle + sweep / 2;
      // c:explosion pushes a slice out along its mid-angle by a percent of the
      // radius; a slice's own value overrides the series-wide explosion.
      const explosion = chart.pointExplosion?.[index] ?? chart.explosionPercent ?? 0;
      const offset = (Math.max(0, explosion) / 100) * r;
      const sliceX = cx + offset * Math.cos(middle);
      const sliceY = cy + offset * Math.sin(middle);
      const flatColor =
        chart.pointColors?.[index] ??
        chartPointColor(chart, index) ??
        chart.series[0]?.color ??
        '#4F81BD';
      // A per-point c:dPt gradFill/patternFill paints just this slice. Otherwise
      // a series gradFill/patternFill paints slices that keep the series colour;
      // a per-point c:dPt colour (or varyColors) still wins.
      const series = chart.series[0];
      const pointGradient = chart.pointGradients?.[index];
      const pointPattern = chart.pointPatterns?.[index];
      const color =
        (pointPattern
          ? paintPattern(pointPattern)
          : pointGradient
            ? paintGradient(pointGradient)
            : series && flatColor === series.color
              ? (patternPaint(series, value) ?? gradientPaint(series, value))
              : null) ?? flatColor;
      const path =
        `M${(sliceX + r * Math.cos(angle)).toFixed(2)},${(sliceY + r * Math.sin(angle)).toFixed(2)}A${r},${r} 0 ${large} 1 ${(sliceX + r * Math.cos(next)).toFixed(2)},${(sliceY + r * Math.sin(next)).toFixed(2)}` +
        (inner
          ? `L${(sliceX + inner * Math.cos(next)).toFixed(2)},${(sliceY + inner * Math.sin(next)).toFixed(2)}A${inner},${inner} 0 ${large} 0 ${(sliceX + inner * Math.cos(angle)).toFixed(2)},${(sliceY + inner * Math.sin(angle)).toFixed(2)}Z`
          : `L${sliceX},${sliceY}Z`);
      // c:dPt/c:spPr/a:ln overrides this slice's border colour.
      const sliceBorder = chart.pointBorders?.[index]
        ? ` stroke="${chart.pointBorders[index]}" stroke-width="${(((chart.borderWidth ?? 0.75) * 4) / 3).toFixed(2)}" stroke-linejoin="round"`
        : border;
      body += `<path d="${path}" fill="${color}"${sliceBorder}/>`;
      const point = chart.pointLabels?.[index];
      const showValues = point ? point.showValues === true : chart.showValues === true;
      const showPercent = point ? point.showPercent === true : chart.showPercent === true;
      const showCategoryName = point
        ? point.showCategoryName === true
        : chart.showCategoryName === true;
      const showSeriesName = point ? point.showSeriesName === true : chart.showSeriesName === true;
      if (point?.text || showValues || showPercent || showCategoryName || showSeriesName) {
        // c:dLblPos moves a slice label radially: inEnd near the centre, inBase
        // at the inner edge, ctr mid-slice, outEnd/bestFit beyond the rim (the
        // default with no position keeps the renderer's in-slice 0.62 radius).
        const labelPosition = point?.position ?? chart.dataLabelPosition;
        // An outside label (outEnd/bestFit) floats beyond the rim and is joined
        // to its slice by a leader line unless c:showLeaderLines turns it off.
        const outside = labelPosition === 'outEnd' || labelPosition === 'bestFit';
        const showLeader = outside && chart.showLeaderLines !== false;
        const bandStart = inner;
        const labelRadius = outside
          ? r * 1.12
          : labelPosition === 'inEnd'
            ? bandStart + (r - bandStart) * 0.2
            : labelPosition === 'inBase'
              ? bandStart + (r - bandStart) * 0.35
              : labelPosition === 'ctr'
                ? bandStart + (r - bandStart) * 0.5
                : inner
                  ? bandStart + (r - bandStart) * 0.5
                  : r * 0.62;
        const labelX = sliceX + labelRadius * Math.cos(middle);
        const labelY = sliceY + labelRadius * Math.sin(middle);
        if (showLeader) {
          const rimX = sliceX + r * Math.cos(middle);
          const rimY = sliceY + r * Math.sin(middle);
          // c:leaderLines/c:spPr/a:ln colours/widths the connector; absent uses
          // the axis grey at 1px.
          const leaderStroke = chart.leaderLineColor ?? chart.axisLineColor ?? '#94A3B8';
          const leaderWidth = (((chart.leaderLineWidth ?? 0.75) * 4) / 3).toFixed(2);
          body += `<line x1="${rimX.toFixed(2)}" y1="${rimY.toFixed(2)}" x2="${labelX.toFixed(2)}" y2="${labelY.toFixed(2)}" stroke="${leaderStroke}" stroke-width="${leaderWidth}"/>`;
        }
        const style = point?.style ?? chart.dataLabelStyle;
        const size = ((style?.fontSizePt ?? 10) * 4) / 3;
        const colorText = style?.color ?? dataColor;
        const family = cssFontFamily(
          style?.fontFamily ?? chart.dataLabelStyle?.fontFamily ?? defaultFont,
          style?.eaFontFamily ?? chart.dataLabelStyle?.eaFontFamily ?? defaultEaFont
        );
        const parts: string[] = [];
        if (showValues) parts.push(dataLabelNumber(value, point?.format ?? chart.dataLabelFormat));
        if (showPercent) parts.push(formatChartPercent(value, total));
        if (showCategoryName) parts.push(chart.categories[index] ?? '');
        if (showSeriesName) parts.push(chart.series[0]?.name ?? '');
        // c:dLbl/c:tx replaces the computed label with custom text.
        const text =
          point?.text ??
          (parts.length ? parts.join(point?.separator ?? chart.dataLabelSeparator ?? ' · ') : '');
        if (text) {
          const baseline = labelY + size * 0.35;
          body += labelBackground(text, labelX, labelY, 'middle', size, point?.fill, point?.border);
          body += legendKeySwatch(
            text,
            labelX,
            labelY,
            'middle',
            size,
            color,
            point?.legendKey ?? chart.showLegendKey
          );
          body += `<text x="${labelX.toFixed(2)}" y="${baseline.toFixed(2)}"${labelRotation(labelX, baseline, point?.rotation)} text-anchor="middle" font-size="${size.toFixed(2)}" font-family="${escape(family)}"${chartTextWeight(style)} fill="${colorText}">${escape(text)}</text>`;
        }
      }
      angle = next;
    });
    return paintDefsPrefix() + body + areaSuffix;
  }
  // A separate zero line marks where bars change sign. An all-negative column
  // chart (or one crossing at zero) already has its category axis on the zero
  // line, so skip the duplicate.
  const zeroOnCategoryAxis = chart.kind !== 'bar' && (crossesAt === 0 || (max <= 0 && min < 0));
  if (min < 0 && !zeroOnCategoryAxis) {
    body +=
      chart.kind === 'bar'
        ? `<path d="M${zeroX},${y}v${h}" fill="none" stroke="${axisStroke}"/>`
        : `<path d="M${x},${zeroY}h${w}" fill="none" stroke="${axisStroke}"/>`;
  }
  const groups = chart.categories.length || 1;
  const seriesCount = Math.max(1, chart.series.length);
  const gap = Math.max(0, chart.gapWidth ?? 150) / 100;
  const overlap = chart.overlap ?? 0;
  // A stacked category fills one bar slot (its series share the slot); a
  // clustered category splits the slot across its series.
  const groupFactor = stacked
    ? Math.max(0.1, 1 + gap)
    : Math.max(0.1, seriesCount - overlap / 100 + gap);
  // Broken-reference series never draw, not even as zeros: their cached
  // values are a historical snapshot, and the notice speaks for them.
  const drawable = chart.series.filter((series) => series.broken !== true);
  if (chart.kind === 'bar') {
    const slot = h / groups;
    const barH = slot / groupFactor;
    const groupHeight = barH * (stacked ? 1 : seriesCount - overlap / 100);
    chart.categories.forEach((_label, index) => {
      const groupTop = y + categorySlot(index) * slot + (slot - groupHeight) / 2;
      // Running start offsets along the value axis, one accumulator per sign so
      // positive segments stack rightward and negative segments leftward.
      let positiveBase = 0;
      let negativeBase = 0;
      drawable.forEach((series, seriesIndex) => {
        // c:dPt/c:delete val="1" removes this bar from the series.
        if (series.deletedPoints?.includes(index)) return;
        const value = stacked ? stackValue(series, index) : (series.values[index] ?? 0);
        const startValue = stacked ? (value >= 0 ? positiveBase : negativeBase) : 0;
        const endValue = stacked ? startValue + value : value;
        if (stacked) {
          if (value >= 0) positiveBase += value;
          else negativeBase += value;
        }
        const start = valueX(startValue);
        const end = valueX(endValue);
        const width = Math.abs(end - start);
        const left = Math.min(start, end);
        const top = stacked ? groupTop : groupTop + seriesIndex * barH * (1 - overlap / 100);
        const barOpacity =
          series.alpha !== undefined ? ` opacity="${series.alpha.toFixed(3)}"` : '';
        body += `<rect x="${left.toFixed(2)}" y="${top.toFixed(2)}" width="${width.toFixed(2)}" height="${barH.toFixed(2)}" fill="${barPaint(series, seriesIndex, index, value)}"${barOutline(series)}${barOpacity}/>`;
        // c:errBars on a horizontal bar: a whisker through the bar's value.
        if (series.errorBar) {
          const raw = series.values[index] ?? 0;
          const whisker = errorBarHalfLength(
            series.errorBar,
            series.values.filter((v) => Number.isFinite(v))
          )(raw);
          if (whisker > 0) {
            const direction = series.errorBar.direction;
            const noCap = series.errorBar.noEndCap === true;
            const { high, low } = errorBarEnds(endValue, whisker, direction);
            const cy = top + barH / 2;
            body += errorBarWhisker(
              valueX(low),
              cy,
              valueX(high),
              cy,
              series.errorBar.color ?? series.color,
              !noCap && direction !== 'minus',
              !noCap && direction !== 'plus',
              series.errorBar.width ?? 1
            );
          }
        }
        const point = chart.pointLabels?.[index];
        const label = cartesianLabel(series, index, value);
        if (label) {
          // c:dLblPos on a horizontal bar slides the label along the value axis:
          // outEnd past the tip (the default), inEnd just inside it, inBase near
          // the zero line, ctr at the bar's midpoint.
          const position = point?.position ?? chart.dataLabelPosition ?? 'outEnd';
          const outward = value < 0 ? -1 : 1;
          const labelX =
            position === 'ctr'
              ? (start + end) / 2
              : position === 'inBase'
                ? start + outward * 3
                : position === 'inEnd'
                  ? end - outward * 3
                  : end + outward * 3;
          const anchor =
            position === 'ctr'
              ? 'middle'
              : (position === 'inEnd' ? outward < 0 : outward > 0)
                ? 'start'
                : 'end';
          body += valueLabel(
            label,
            labelX,
            top + barH / 2 + geometry.dataPx * 0.35,
            anchor,
            point?.style,
            point?.rotation,
            point?.fill,
            point?.border,
            point?.legendKey,
            point?.borderWidth
          );
        }
      });
    });
    return paintDefsPrefix() + body + areaSuffix;
  }
  const slot = w / groups;
  if (chart.kind === 'line' || chart.kind === 'area') {
    // A stacked area accumulates each series on top of the previous ones, so a
    // series' plotted height is the running sum through its category. Keep the
    // previous series' points to close each band down onto it.
    const areaBases = new Array<number>(groups).fill(0);
    let previousAreaPoints: Array<{ x: number; y: number }> = [];
    drawable.forEach((series) => {
      const points = series.values.map((raw, index) => {
        if (!stacked || chart.kind !== 'area') {
          return { x: x + slot * (categorySlot(index) + 0.5), y: valueY(raw) };
        }
        const base = areaBases[index] ?? 0;
        const top = base + stackValue(series, index);
        areaBases[index] = top;
        return { x: x + slot * (categorySlot(index) + 0.5), y: valueY(top) };
      });
      // c:dispBlanksAs decides how a blank cell draws: zero keeps it at 0, span
      // connects the neighbours directly, gap breaks the line into separate
      // segments. A stacked area always needs every category, so it keeps the
      // zero treatment.
      const blankSet = new Set(series.blanks ?? []);
      // c:dPt/c:delete val="1" drops a line point as if the cell were blank.
      for (const index of series.deletedPoints ?? []) blankSet.add(index);
      const blankMode = chart.blankMode ?? 'gap';
      const keepBlank = blankMode === 'zero' || (stacked && chart.kind === 'area');
      const segments: Array<Array<{ x: number; y: number }>> = [];
      if (keepBlank || blankSet.size === 0) {
        segments.push(points);
      } else if (blankMode === 'span') {
        segments.push(points.filter((_, index) => !blankSet.has(index)));
      } else {
        let run: Array<{ x: number; y: number }> = [];
        points.forEach((point, index) => {
          if (blankSet.has(index)) {
            if (run.length) segments.push(run);
            run = [];
          } else run.push(point);
        });
        if (run.length) segments.push(run);
      }
      const stackBand =
        stacked && chart.kind === 'area' && previousAreaPoints.length === points.length;
      const seriesWidth = ((series.width ?? 2.5) * 4) / 3;
      const seriesDash = series.dash ? ` stroke-dasharray="${series.dash}"` : '';
      const lineOpacity = series.alpha !== undefined ? ` opacity="${series.alpha.toFixed(3)}"` : '';
      // c:smooth turns the polyline into a Catmull-Rom curve through the same
      // points; convert each span to a cubic Bézier (control points a third of
      // the way to the neighbouring points) so the curve stays inside the plot.
      const smoothPath = (segment: Array<{ x: number; y: number }>) => {
        if (
          !((chart.kind === 'line' || chart.kind === 'area') && series.smooth) ||
          segment.length < 2
        )
          return undefined;
        const at = (index: number) => segment[Math.max(0, Math.min(segment.length - 1, index))]!;
        let d = `M${segment[0]!.x.toFixed(2)},${segment[0]!.y.toFixed(2)}`;
        for (let index = 0; index < segment.length - 1; index++) {
          const p0 = at(index - 1),
            p1 = at(index),
            p2 = at(index + 1),
            p3 = at(index + 2);
          const c1x = p1.x + (p2.x - p0.x) / 6,
            c1y = p1.y + (p2.y - p0.y) / 6;
          const c2x = p2.x - (p3.x - p1.x) / 6,
            c2y = p2.y - (p3.y - p1.y) / 6;
          d += `C${c1x.toFixed(2)},${c1y.toFixed(2)} ${c2x.toFixed(2)},${c2y.toFixed(2)} ${p2.x.toFixed(2)},${p2.y.toFixed(2)}`;
        }
        return d;
      };
      segments.forEach((segment) => {
        if (segment.length < 2) return;
        const pointString = segment
          .map((point) => `${point.x.toFixed(2)},${point.y.toFixed(2)}`)
          .join(' ');
        const path = smoothPath(segment);
        // c:ser/c:spPr/a:noFill on an area series draws its edge only.
        if (chart.kind === 'area' && !series.noFill) {
          // a:alpha on the series fill sets the opacity; 0.35 is the default.
          const areaOpacity = (series.alpha ?? 0.35).toFixed(3);
          // A series gradFill/patternFill paints the area; otherwise its colour.
          const areaFill = patternPaint(series, 0) ?? gradientPaint(series, 0) ?? series.color;
          // A smoothed area's fill follows the same curve as its top edge.
          if (path && !stackBand) {
            const closeDown = `L${(x + w - slot / 2).toFixed(2)},${zeroY.toFixed(2)} L${(x + slot / 2).toFixed(2)},${zeroY.toFixed(2)} Z`;
            body += `<path d="${path} ${closeDown}" fill="${areaFill}" opacity="${areaOpacity}"/>`;
          } else {
            const band = stackBand
              ? `${pointString} ${previousAreaPoints
                  .slice()
                  .reverse()
                  .map((point) => `${point.x.toFixed(2)},${point.y.toFixed(2)}`)
                  .join(' ')}`
              : `${(x + slot / 2).toFixed(2)},${zeroY.toFixed(2)} ${pointString} ${(x + w - slot / 2).toFixed(2)},${zeroY.toFixed(2)}`;
            body += `<polygon points="${band}" fill="${areaFill}" opacity="${areaOpacity}"/>`;
          }
        }
        // An area series' edge uses its a:ln colour when present, falling back to
        // the fill colour; a line series' a:ln is already its stroke colour.
        const strokeColor = series.outlineColor ?? series.color;
        body += path
          ? `<path d="${path}" fill="none" stroke="${strokeColor}" stroke-width="${seriesWidth.toFixed(2)}"${seriesDash}${lineOpacity} stroke-linejoin="round" stroke-linecap="round"/>`
          : `<polyline points="${pointString}" fill="none" stroke="${strokeColor}" stroke-width="${seriesWidth.toFixed(2)}"${seriesDash}${lineOpacity} stroke-linejoin="round" stroke-linecap="round"/>`;
      });
      if (stacked && chart.kind === 'area') previousAreaPoints = points;
      if (chart.kind === 'line' || chart.kind === 'area') {
        // c:dLblPos places a line/area label around its point: top (default)
        // above, bottom below, left/right to the side. A blank in gap/span mode
        // has no point to label.
        points.forEach((point, index) => {
          if (!keepBlank && blankSet.has(index)) return;
          const label = cartesianLabel(series, index, series.values[index] ?? 0);
          if (!label) return;
          const position = chart.pointLabels?.[index]?.position ?? chart.dataLabelPosition;
          const labelX =
            position === 'left'
              ? point.x - geometry.dataPx * 0.4
              : position === 'right'
                ? point.x + geometry.dataPx * 0.4
                : point.x;
          const labelY =
            position === 'bottom'
              ? point.y + geometry.dataPx * 0.9
              : position === 'ctr'
                ? point.y + geometry.dataPx * 0.35
                : point.y - geometry.dataPx * 0.6;
          const anchor = position === 'left' ? 'end' : position === 'right' ? 'start' : 'middle';
          body += valueLabel(
            label,
            labelX,
            labelY,
            anchor,
            chart.pointLabels?.[index]?.style,
            chart.pointLabels?.[index]?.rotation,
            chart.pointLabels?.[index]?.fill,
            chart.pointLabels?.[index]?.border,
            chart.pointLabels?.[index]?.legendKey,
            chart.pointLabels?.[index]?.borderWidth
          );
        });
      }
      // c:lineChart/c:dropLines drops a vertical line from each point to the
      // category axis (the zero line), one per plotted point.
      if (chart.kind === 'line' && chart.dropLines) {
        for (const segment of segments) {
          for (const point of segment) {
            body += `<line x1="${point.x.toFixed(2)}" y1="${point.y.toFixed(2)}" x2="${point.x.toFixed(2)}" y2="${zeroY.toFixed(2)}" stroke="${series.color}" stroke-width="1"/>`;
          }
        }
      }
      if (chart.kind === 'line' && chart.showMarkers !== false && series.hideMarkers !== true) {
        // Each series keeps its own c:marker/c:symbol and c:size, falling back
        // to the chart-level style. Default diameter 8px (r=4 circle).
        const seriesMarkerSize = series.markerSizePt ?? chart.markerSizePt;
        const markerSize = seriesMarkerSize !== undefined ? (seriesMarkerSize * 4) / 3 : 8;
        const markerSymbol = series.markerSymbol ?? chart.markerSymbol;
        // A blank in gap/span mode has no point to mark. A per-point c:dPt
        // colour overrides the series marker colour at that index.
        points.forEach((point, index) => {
          if (!keepBlank && blankSet.has(index)) return;
          // c:dPt/c:marker overrides this point's symbol and size.
          const pointMarker = series.pointMarkers?.[index];
          const pointSymbol = pointMarker?.symbol ?? markerSymbol;
          const pointSize =
            pointMarker?.sizePt !== undefined ? (pointMarker.sizePt * 4) / 3 : markerSize;
          body += markerShape(
            pointSymbol,
            pointSize,
            point.x,
            point.y,
            series.pointColors?.[index] ?? series.markerColor ?? chart.markerColor ?? series.color,
            series.markerOutlineColor,
            series.markerOutlineWidth
          );
        });
      }
      // c:errBars draws a whisker with caps at each point. c:errValType picks
      // the half-length: fixedVal is c:val absolute units, stdErr is the series
      // standard error, stdDev scales the sample deviation by c:val, percentage
      // scales each point by c:val percent.
      if (series.errorBar) {
        const errorBar = series.errorBar;
        const measured = series.values.filter(
          (v, i) => Number.isFinite(v) && (!blankSet.has(i) || keepBlank)
        );
        const halfLength = errorBarHalfLength(errorBar, measured);
        const direction = errorBar.direction;
        const noCap = errorBar.noEndCap === true;
        points.forEach((point, index) => {
          if (!keepBlank && blankSet.has(index)) return;
          const value = series.values[index] ?? 0;
          const whisker = halfLength(value);
          if (!(whisker > 0)) return;
          const { high, low } = errorBarEnds(value, whisker, direction);
          body += errorBarWhisker(
            point.x,
            valueY(high),
            point.x,
            valueY(low),
            errorBar.color ?? series.color,
            !noCap && direction !== 'minus',
            !noCap && direction !== 'plus',
            errorBar.width ?? 1
          );
        });
      }
      // c:trendline: a dashed fit line through the series points. The type picks
      // the model; a poly fit curves through every category, the others draw a
      // straight (or moving-average) segment.
      if (series.trendline) {
        const {
          type,
          order,
          period,
          color: trendColor,
          width: trendWidth,
          forward: trendForward,
          backward: trendBackward,
          intercept: trendIntercept,
          dispEqn: trendDispEqn,
          dispRSqr: trendDispRSqr
        } = series.trendline;
        const samples = series.values
          .map((value, index) => ({ index, value }))
          .filter((sample) => !blankSet.has(sample.index) && Number.isFinite(sample.value));
        const fitted = trendlineFit(
          type,
          order,
          period,
          samples,
          trendForward ?? 0,
          trendBackward ?? 0,
          trendIntercept
        );
        if (fitted) {
          const fittedPoints = fitted.map((point) => ({
            x: x + slot * (categorySlot(point.index) + 0.5),
            y: valueY(point.value)
          }));
          const strokeWidth = trendWidth !== undefined ? (trendWidth * 4) / 3 : 2;
          body += `<polyline points="${fittedPoints.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ')}" fill="none" stroke="${trendColor ?? series.color}" stroke-width="${strokeWidth.toFixed(2)}" stroke-dasharray="6 3"/>`;
          // c:dispEqn/c:dispRSqr print the fitted equation and R² above the line.
          if (trendDispEqn || trendDispRSqr) {
            const label = trendlineLabelText(
              type,
              samples,
              fitted,
              !!trendDispEqn,
              !!trendDispRSqr
            );
            if (label) {
              const anchorPoint = fittedPoints[0]!;
              body += `<text x="${anchorPoint.x.toFixed(2)}" y="${(anchorPoint.y - 4).toFixed(2)}" text-anchor="start" font-size="${(((chart.dataLabelStyle?.fontSizePt ?? 10) * 4) / 3).toFixed(2)}" font-family="${escape(defaultFont)}" fill="${trendColor ?? series.color}">${escape(label)}</text>`;
            }
          }
        }
      }
    });
    // c:upDownBars fills a bar between the first two series at each category:
    // green (upBars) when the second series is higher, red (downBars) when lower.
    if (chart.kind === 'line' && chart.upDownBars && drawable.length >= 2) {
      const bars = chart.upDownBars;
      const gap = Math.max(0, bars.gapWidth ?? 150) / 100;
      const barW = slot / (1 + gap);
      const first = drawable[0]!;
      const second = drawable[1]!;
      for (let index = 0; index < groups; index++) {
        const a = first.values[index];
        const b = second.values[index];
        if (a === undefined || b === undefined) continue;
        if (first.blanks?.includes(index) || second.blanks?.includes(index)) continue;
        const cx = x + slot * (categorySlot(index) + 0.5);
        const top = valueY(Math.max(a, b));
        const bottom = valueY(Math.min(a, b));
        if (bottom - top < 0.5) continue;
        body += `<rect x="${(cx - barW / 2).toFixed(2)}" y="${top.toFixed(2)}" width="${barW.toFixed(2)}" height="${(bottom - top).toFixed(2)}" fill="${b > a ? bars.upColor : bars.downColor}"/>`;
      }
    }
    // c:hiLowLines spans each category's highest and lowest series values with a
    // vertical line at the category's centre.
    if (chart.kind === 'line' && chart.hiLowLines) {
      const hiLowStroke = drawable[0]?.color ?? axisStroke;
      for (let index = 0; index < groups; index++) {
        let high = -Infinity;
        let low = Infinity;
        for (const series of drawable) {
          const value = series.values[index];
          if (value === undefined) continue;
          if (series.blanks?.includes(index)) continue;
          high = Math.max(high, value);
          low = Math.min(low, value);
        }
        if (!Number.isFinite(high) || !Number.isFinite(low) || high === low) continue;
        const cx = x + slot * (categorySlot(index) + 0.5);
        body += `<line x1="${cx.toFixed(2)}" y1="${valueY(high).toFixed(2)}" x2="${cx.toFixed(2)}" y2="${valueY(low).toFixed(2)}" stroke="${hiLowStroke}" stroke-width="1"/>`;
      }
    }
    return paintDefsPrefix() + body + areaSuffix;
  }
  const barW = slot / groupFactor;
  const groupWidth = barW * (stacked ? 1 : seriesCount - overlap / 100);
  // c:serLines on a stacked bar/column joins each series boundary across
  // categories: a line runs through the cumulative top of every series.
  if (stacked && chart.serLines && drawable.length > 1) {
    const boundaryStroke = drawable[0]?.color ?? '#94A3B8';
    for (let boundary = 0; boundary < drawable.length; boundary++) {
      const points: Array<{ x: number; y: number }> = [];
      chart.categories.forEach((_label, index) => {
        let cumulative = 0;
        for (let at = 0; at <= boundary; at++) cumulative += drawable[at]?.values[index] ?? 0;
        points.push({ x: x + slot * (categorySlot(index) + 0.5), y: valueY(cumulative) });
      });
      if (points.length < 2) continue;
      body += `<polyline points="${points.map((point) => `${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(' ')}" fill="none" stroke="${boundaryStroke}" stroke-width="1"/>`;
    }
  }
  chart.categories.forEach((_label, index) => {
    const groupLeft = x + categorySlot(index) * slot + (slot - groupWidth) / 2;
    // Running baselines along the value axis (upward for positive segments,
    // downward for negative) so a stacked column grows one segment at a time.
    let positiveBase = 0;
    let negativeBase = 0;
    drawable.forEach((series, seriesIndex) => {
      // c:dPt/c:delete val="1" removes this column from the series.
      if (series.deletedPoints?.includes(index)) return;
      const value = stacked ? stackValue(series, index) : (series.values[index] ?? 0);
      const startValue = stacked ? (value >= 0 ? positiveBase : negativeBase) : 0;
      const endValue = stacked ? startValue + value : value;
      if (stacked) {
        if (value >= 0) positiveBase += value;
        else negativeBase += value;
      }
      const start = valueY(startValue);
      const end = valueY(endValue);
      const height = Math.abs(end - start);
      const left = stacked ? groupLeft : groupLeft + seriesIndex * barW * (1 - overlap / 100);
      const barOpacity = series.alpha !== undefined ? ` opacity="${series.alpha.toFixed(3)}"` : '';
      body += `<rect x="${left.toFixed(2)}" y="${Math.min(end, start).toFixed(2)}" width="${barW.toFixed(2)}" height="${height.toFixed(2)}" fill="${barPaint(series, seriesIndex, index, value)}"${barOutline(series)}${barOpacity}/>`;
      // c:errBars on a column: a whisker through the bar's value.
      if (series.errorBar) {
        const raw = series.values[index] ?? 0;
        const whisker = errorBarHalfLength(
          series.errorBar,
          series.values.filter((v) => Number.isFinite(v))
        )(raw);
        if (whisker > 0) {
          const direction = series.errorBar.direction;
          const noCap = series.errorBar.noEndCap === true;
          const { high, low } = errorBarEnds(endValue, whisker, direction);
          const cx = left + barW / 2;
          body += errorBarWhisker(
            cx,
            valueY(high),
            cx,
            valueY(low),
            series.errorBar.color ?? series.color,
            !noCap && direction !== 'minus',
            !noCap && direction !== 'plus',
            series.errorBar.width ?? 1
          );
        }
      }
      const point = chart.pointLabels?.[index];
      const label = cartesianLabel(series, index, value);
      if (label) {
        // c:dLblPos places the label relative to the column: outEnd above the
        // bar end (the default), inEnd just inside it, inBase near the zero
        // line, ctr at the bar's midpoint.
        const position = point?.position ?? chart.dataLabelPosition ?? 'outEnd';
        const labelY =
          position === 'ctr'
            ? (start + end) / 2 + geometry.dataPx * 0.35
            : position === 'inBase'
              ? start + (value < 0 ? geometry.dataPx : -geometry.dataPx * 0.4)
              : position === 'inEnd'
                ? end + (value < 0 ? -geometry.dataPx * 0.4 : geometry.dataPx)
                : end + (value < 0 ? 12 : -3);
        body += valueLabel(
          label,
          left + barW / 2,
          labelY,
          'middle',
          point?.style,
          point?.rotation,
          point?.fill,
          point?.border,
          point?.legendKey,
          point?.borderWidth
        );
      }
    });
  });
  return paintDefsPrefix() + body + areaSuffix;
}
function renderSmartArt(item: DisplayItem, art: DisplaySmartArt): string {
  const gap = 8;
  const count = Math.max(1, art.nodes.length);
  const width = Math.max(24, (item.width - gap * (count + 1)) / count);
  const height = Math.max(24, item.height - gap * 2);
  let body = `<rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" fill="#F8FAFC" stroke="#D5DCE6"/>`;
  art.nodes.forEach((node, index) => {
    const x = item.x + gap + index * (width + gap);
    const y = item.y + gap;
    body += `<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${width.toFixed(2)}" height="${height.toFixed(2)}" rx="8" fill="${node.fill}"/>`;
    body += `<text x="${(x + width / 2).toFixed(2)}" y="${(y + height / 2).toFixed(2)}" text-anchor="middle" font-size="12" fill="#FFFFFF">${escape(node.text)}</text>`;
  });
  return body;
}

function placeholder(item: DisplayItem, label: string): string {
  return `<rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" fill="#F4F6FA" stroke="#94A3B8" stroke-dasharray="6 4" rx="6"/><text x="${(item.x + item.width / 2).toFixed(2)}" y="${(item.y + item.height / 2).toFixed(2)}" text-anchor="middle" font-size="14" fill="#64748B">${escape(label)}</text>`;
}

export function renderSvg(list: DisplayList): string {
  const defs: string[] = [];
  let paintIndex = 0;
  const items = list.items
    .map((item) => {
      const transform = [
        item.rotationDeg
          ? `rotate(${item.rotationDeg.toFixed(2)} ${(item.x + item.width / 2).toFixed(2)} ${(item.y + item.height / 2).toFixed(2)})`
          : '',
        item.flipH ? `translate(${(2 * item.x + item.width).toFixed(2)},0) scale(-1,1)` : '',
        item.flipV ? `translate(0,${(2 * item.y + item.height).toFixed(2)}) scale(1,-1)` : ''
      ]
        .filter(Boolean)
        .join(' ');
      const idAttribute =
        item.elementId && !item.decoration ? ` data-element="${escape(item.elementId)}"` : '';
      const open = `<g${idAttribute}${transform ? ` transform="${transform}"` : ''}>`;
      if (item.vectorSvg) {
        return `${open}<svg x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" viewBox="${item.vectorSvg.viewBox}" overflow="visible">${item.vectorSvg.body}</svg></g>`;
      }
      if (item.kind === 'picture' && !item.imageUrl) {
        return `${open}${placeholder(item, `图片 · ${item.name || 'image'}`)}</g>`;
      }
      if (item.chartView) {
        return `${open}${renderChart(item, item.chartView)}</g>`;
      }
      if (item.smartArtView) {
        return `${open}${renderSmartArt(item, item.smartArtView)}</g>`;
      }
      if (item.imageUrl || item.fill?.kind === 'image') {
        const href = item.imageUrl ?? item.fill?.imageUrl ?? '';
        if (!href) return `${open}${placeholder(item, `图片 · ${item.name || 'image'}`)}</g>`;
        const painted = croppedImage(item, href, `crop-${paintIndex}`);
        paintIndex += 1;
        if (painted.def) defs.push(painted.def);
        return `${open}${painted.body}</g>`;
      }
      if (item.chart && !item.chartView)
        return `${open}${placeholder(item, `图表 · ${item.name || 'chart'}`)}</g>`;
      if (item.smartArt && !item.smartArtView)
        return `${open}${placeholder(item, `SmartArt · ${item.name || 'diagram'}`)}</g>`;
      if (item.kind === 'graphicFrame' && !item.table)
        return `${open}${placeholder(item, item.name || 'graphic')}</g>`;
      if (item.table) {
        let body = '';
        for (const row of item.table.rows) {
          for (const cell of row.cells) {
            if (cell.edges) {
              // A cell that declares its own ln* borders paints only those
              // edges; an edge coloured 'none' is left blank. Each edge carries
              // its own stroke width and optional dash.
              body += `<rect x="${cell.x.toFixed(2)}" y="${cell.y.toFixed(2)}" width="${cell.width.toFixed(2)}" height="${cell.height.toFixed(2)}" fill="${cell.fill ?? '#FFFFFF'}"/>`;
              const edge = (
                edge: { color: string; width: number; dash?: string | undefined } | undefined,
                x1: number,
                y1: number,
                x2: number,
                y2: number
              ) =>
                edge && edge.color !== 'none'
                  ? `<line x1="${x1.toFixed(2)}" y1="${y1.toFixed(2)}" x2="${x2.toFixed(2)}" y2="${y2.toFixed(2)}" stroke="${edge.color}" stroke-width="${edge.width}"${edge.dash ? ` stroke-dasharray="${edge.dash}"` : ''}/>`
                  : '';
              body += edge(cell.edges.top, cell.x, cell.y, cell.x + cell.width, cell.y);
              body += edge(
                cell.edges.bottom,
                cell.x,
                cell.y + cell.height,
                cell.x + cell.width,
                cell.y + cell.height
              );
              body += edge(cell.edges.left, cell.x, cell.y, cell.x, cell.y + cell.height);
              body += edge(
                cell.edges.right,
                cell.x + cell.width,
                cell.y,
                cell.x + cell.width,
                cell.y + cell.height
              );
            } else {
              body += `<rect x="${cell.x.toFixed(2)}" y="${cell.y.toFixed(2)}" width="${cell.width.toFixed(2)}" height="${cell.height.toFixed(2)}" fill="${cell.fill ?? '#FFFFFF'}" stroke="${cell.stroke ?? '#D5DCE6'}"/>`;
            }
            // A cell's own tcPr margins inset its text; absent keeps the 4/2
            // padding the renderer has always used.
            const left = cell.insetL ?? 4;
            const right = cell.insetR ?? 4;
            const top = cell.insetT ?? 2;
            const bottom = cell.insetB ?? 2;
            const innerW = Math.max(4, cell.width - left - right);
            const innerH = Math.max(4, cell.height - top - bottom);
            const textLeft = cell.x + left;
            const textTop = cell.y + top;
            if (cell.vert === 'vert' || cell.vert === 'eaVert') {
              // Vertical cell text rotates 90° clockwise into the cell, the same
              // mapping the shape body uses.
              body += `<g transform="translate(${(textLeft + innerW).toFixed(2)} ${textTop.toFixed(2)}) rotate(90)">${renderText(
                cell.paragraphs,
                0,
                0,
                innerH,
                innerW,
                cell.anchor ?? 't',
                1,
                list.fonts
              )}</g>`;
            } else if (cell.vert === 'vert270') {
              body += `<g transform="translate(${textLeft.toFixed(2)} ${(textTop + innerH).toFixed(2)}) rotate(-90)">${renderText(
                cell.paragraphs,
                0,
                0,
                innerH,
                innerW,
                cell.anchor ?? 't',
                1,
                list.fonts
              )}</g>`;
            } else {
              body += renderText(
                cell.paragraphs,
                textLeft,
                textTop,
                innerW,
                innerH,
                cell.anchor ?? 't',
                1,
                list.fonts
              );
            }
          }
        }
        return `${open}${body}</g>`;
      }
      const paint = fillSvg(item.fill, paintIndex);
      if (paint.def) defs.push(paint.def);
      const effect = effectFilter(item, paintIndex);
      if (effect.def) defs.push(effect.def);
      paintIndex += 1;
      let arrowStart = '';
      let arrowEnd = '';
      if (item.line && (item.triangleStart || item.triangleEnd)) {
        const id = 'arrow-' + paintIndex;
        // markerWidth runs along the line (length), markerHeight across it (width).
        if (item.triangleEnd) {
          const w = item.arrowEndSize?.width ?? 4;
          const l = item.arrowEndSize?.length ?? 4;
          defs.push(
            `<marker id="${id}-end" viewBox="0 0 6 6" refX="6" refY="3" markerWidth="${l}" markerHeight="${w}" orient="auto"><path d="M0 0L6 3L0 6Z" fill="${item.line.color}"/></marker>`
          );
          arrowEnd = ` marker-end="url(#${id}-end)"`;
        }
        if (item.triangleStart) {
          const w = item.arrowStartSize?.width ?? 4;
          const l = item.arrowStartSize?.length ?? 4;
          defs.push(
            `<marker id="${id}-start" viewBox="0 0 6 6" refX="0" refY="3" markerWidth="${l}" markerHeight="${w}" orient="auto"><path d="M6 0L0 3L6 6Z" fill="${item.line.color}"/></marker>`
          );
          arrowStart = ` marker-start="url(#${id}-start)"`;
        }
      }
      const stroke = item.line
        ? ` stroke="${item.line.color}" stroke-width="${item.line.width}"` +
          (item.line.dash ? ` stroke-dasharray="${item.line.dash}"` : '') +
          (item.line.cap ? ` stroke-linecap="${item.line.cap}"` : '') +
          (item.line.join ? ` stroke-linejoin="${item.line.join}"` : '')
        : '';
      let body = item.shapePath
        ? `<path d="${item.shapePath}" transform="translate(${item.x},${item.y})" ${paint.attribute}${stroke}${arrowStart}${arrowEnd}${effect.attribute}/>`
        : `<rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" ${paint.attribute}${stroke}${effect.attribute}/>`;
      if (item.paragraphs?.length && item.body) {
        const innerW = Math.max(4, item.width - item.body.insetL - item.body.insetR);
        const innerH = Math.max(4, item.height - item.body.insetT - item.body.insetB);
        const left = item.x + item.body.insetL;
        const top = item.y + item.body.insetT;
        if (item.body.vert === 'vert' || item.body.vert === 'eaVert') {
          // Vertical text rotates glyphs 90° clockwise. Lay the text out in a
          // swapped box at the origin, then rotate it into the vertical frame:
          // rotate(90) maps (px,py) -> (-py,px), so translate by (left+innerW, top)
          // to land it exactly inside the box.
          body += `<g transform="translate(${(left + innerW).toFixed(2)} ${top.toFixed(2)}) rotate(90)">${renderText(
            item.paragraphs,
            0,
            0,
            innerH,
            innerW,
            item.body.anchor,
            item.body.autofitScale,
            list.fonts
          )}</g>`;
        } else if (item.body.vert === 'vert270') {
          // Counter-clockwise vertical text: rotate(-90) maps (px,py) -> (py,-px).
          body += `<g transform="translate(${left.toFixed(2)} ${(top + innerH).toFixed(2)}) rotate(-90)">${renderText(
            item.paragraphs,
            0,
            0,
            innerH,
            innerW,
            item.body.anchor,
            item.body.autofitScale,
            list.fonts
          )}</g>`;
        } else {
          body += renderText(
            item.paragraphs,
            left,
            top,
            innerW,
            innerH,
            item.body.anchor,
            item.body.autofitScale,
            list.fonts
          );
        }
      }
      return `${open}${body}</g>`;
    })
    .join('');
  const backdropFill = list.backgroundFill;
  let backdrop = `<rect width="100%" height="100%" fill="${list.backgroundColor ?? '#FFFFFF'}"/>`;
  if (backdropFill?.kind === 'image' && (backdropFill.imageUrl || list.backgroundImage)) {
    const href = backdropFill.imageUrl ?? list.backgroundImage ?? '';
    const painted = croppedImage(
      {
        x: 0,
        y: 0,
        width: list.width,
        height: list.height,
        fill: backdropFill,
        crop: backdropFill.crop
      } as DisplayItem,
      href,
      `crop-bg`
    );
    if (painted.def) defs.unshift(painted.def);
    backdrop = painted.body;
  } else if (backdropFill && backdropFill.kind !== 'none' && backdropFill.kind !== 'image') {
    const paint = fillSvg(backdropFill, 9000);
    if (paint.def) defs.unshift(paint.def);
    backdrop = `<rect width="100%" height="100%" ${paint.attribute}/>`;
  } else if (list.backgroundImage) {
    backdrop = `<image href="${list.backgroundImage}" x="0" y="0" width="${list.width}" height="${list.height}" preserveAspectRatio="none"/>`;
  }
  const defsBlock = defs.length ? `<defs>${defs.join('')}</defs>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${list.width}" height="${list.height}" viewBox="0 0 ${list.width} ${list.height}" data-office-fonts="${escape(JSON.stringify((list.fonts ?? []).map((font) => font.advances ?? {})))}" data-profile="${list.profile}">${backdrop}${defsBlock}${items}</svg>`;
}

export function emitSvg(list: DisplayList): string {
  return renderSvg(list);
}

/** Render a stored OOXML chart with the same renderer used by Office slides. */
export function renderStoredChart(xml: Uint8Array, width = 560, height = 300): string {
  const chart = parseChart(parseXml(xml));
  if (!chart) return '';
  const item: DisplayItem = {
    elementId: 'chart',
    kind: 'graphicFrame',
    name: '',
    x: 0,
    y: 0,
    width,
    height
  };
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="white"/>${renderChart(item, chart)}</svg>`;
}

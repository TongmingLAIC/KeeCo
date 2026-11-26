import type { ReactNode } from 'react';

// Small original SVG previews for the toolbar catalog; not document geometry or editing logic.
const rect = 'M3 3H21V21H3Z';
const circle = 'M21 12A9 9 0 1 1 3 12A9 9 0 1 1 21 12Z';
const round = 'M6 3H18Q21 3 21 6V18Q21 21 18 21H6Q3 21 3 18V6Q3 3 6 3Z';
const diamond = 'M12 3L21 12L12 21L3 12Z';
const triangle = 'M12 3L21 21H3Z';
const plus = 'M10 3H14V10H21V14H14V21H10V14H3V10H10Z';
const can = 'M3 6C3 1 21 1 21 6V18C21 23 3 23 3 18ZM3 6C3 11 21 11 21 6';
const cloud =
  'M7 19C0 20 1 11 5 11C3 4 12 1 15 7C21 4 24 12 20 14C22 20 14 22 12 18C10 21 8 20 7 19Z';
const rightArrow = 'M3 9H14V4L22 12L14 20V15H3Z';
const leftRight = 'M2 12L8 6V9H16V6L22 12L16 18V15H8V18Z';
const quad =
  'M12 2L16 7H14V10H17V8L22 12L17 16V14H14V17H16L12 22L8 17H10V14H7V16L2 12L7 8V10H10V7H8Z';
const doc = 'M3 3H21V18C15 15 9 23 3 20Z';
const paths: Record<string, string> = {
  rect,
  line: 'M3 3L21 21',
  roundRect: round,
  snip1Rect: 'M3 3H15L21 9V21H3Z',
  snip2SameRect: 'M8 3H16L21 8V21H3V8Z',
  snip2DiagRect: 'M3 3H16L21 8V21H8L3 16Z',
  snipRoundRect: 'M8 3H16L21 8V21H3V8Q3 3 8 3Z',
  round1Rect: 'M3 3H15Q21 3 21 9V21H3Z',
  round2SameRect: 'M9 3H15Q21 3 21 9V21H3V9Q3 3 9 3Z',
  round2DiagRect: 'M3 3H15Q21 3 21 9V21H9Q3 21 3 15Z',
  ellipse: circle,
  triangle,
  rtTriangle: 'M3 3V21H21Z',
  parallelogram: 'M8 3H21L16 21H3Z',
  trapezoid: 'M7 3H17L21 21H3Z',
  diamond,
  pie: 'M12 3V12H21A9 9 0 1 1 12 3Z',
  chord: 'M5 5A9 9 0 1 0 19 5Z',
  teardrop: 'M21 3V12A9 9 0 1 1 12 3Z',
  frame: `${rect}M6 6V18H18V6Z`,
  halfFrame: 'M3 3H21L17 7H7V17L3 21Z',
  corner: 'M3 3H8V16H21V21H3Z',
  diagStripe: 'M3 15L15 3H21L3 21Z',
  plus,
  plaque: 'M7 3H17Q17 7 21 7V17Q17 17 17 21H7Q7 17 3 17V7Q7 7 7 3Z',
  can,
  cube: 'M3 7L8 3H21V17L16 21H3ZM3 7H16V21M16 7L21 3',
  bevel: `${rect}M7 7H17V17H7ZM3 3L7 7M17 7L21 3M21 21L17 17M3 21L7 17`,
  donut: `${circle}M18 12A6 6 0 1 0 6 12A6 6 0 1 0 18 12Z`,
  noSmoking: `${circle}M6 6L18 18M7 5L19 17`,
  blockArc: 'M3 17A9 9 0 0 1 21 17H17A5 5 0 0 0 7 17Z',
  foldedCorner: 'M3 3H21V15L15 21H3ZM15 21V15H21',
  smileyFace: `${circle}M7 14Q12 21 17 14M8 8V10M16 8V10`,
  heart: 'M12 8C4 -3 -4 10 12 22C28 10 20 -3 12 8Z',
  lightningBolt: 'M7 3H14L12 9L20 13H14L19 21L6 14H10L4 8H9Z',
  sun: 'M17 12A5 5 0 1 1 7 12A5 5 0 1 1 17 12ZM12 1V4M12 20V23M1 12H4M20 12H23M4 4L6 6M18 18L20 20M4 20L6 18M18 6L20 4',
  moon: 'M16 3A9 9 0 1 0 16 21A10 10 0 0 1 16 3Z',
  cloud,
  arc: 'M3 3A18 18 0 0 1 21 21',
  leftBracket: 'M9 3H6V21H9',
  rightBracket: 'M15 3H18V21H15',
  bracketPair: 'M7 3H4V21H7M17 3H20V21H17',
  leftBrace: 'M10 3Q6 3 6 7V9Q6 12 3 12Q6 12 6 15V17Q6 21 10 21',
  rightBrace: 'M14 3Q18 3 18 7V9Q18 12 21 12Q18 12 18 15V17Q18 21 14 21',
  bracePair:
    'M8 3Q5 3 5 7V9Q5 12 2 12Q5 12 5 15V17Q5 21 8 21M16 3Q19 3 19 7V9Q19 12 22 12Q19 12 19 15V17Q19 21 16 21',
  rightArrow,
  leftRightArrow: leftRight,
  quadArrow: quad,
  leftRightUpArrow: 'M2 15L8 9V12H10V8H7L12 2L17 8H14V12H16V9L22 15L16 21V18H8V21Z',
  bentArrow: 'M3 21V12Q3 7 8 7H15V3L22 10L15 17V13H9V21Z',
  uturnArrow: 'M3 21V9A8 8 0 0 1 19 9V14H22L16 21L10 14H13V9A2 2 0 0 0 9 9V21Z',
  leftUpArrow: 'M2 15L8 9V12H12V8H9L15 2L21 8H18V18H8V21Z',
  bentUpArrow: 'M3 16H13V8H9L16 2L23 8H19V22H3Z',
  curvedRightArrow: 'M3 4Q17 1 17 14H13L19 22L24 14H20Q20 6 3 8Z',
  stripedRightArrow: `M2 9V15M5 9V15M8 9H14V4L22 12L14 20V15H8Z`,
  notchedRightArrow: 'M3 9H14V4L22 12L14 20V15H3L7 12Z',
  homePlate: 'M3 4H15L22 12L15 20H3Z',
  chevron: 'M3 4H10L19 12L10 20H3L12 12Z',
  rightArrowCallout: 'M2 3H15V9H18V6L23 12L18 18V15H15V21H2Z',
  leftRightArrowCallout: 'M7 3H17V9H19V6L24 12L19 18V15H17V21H7V15H5V18L0 12L5 6V9H7Z',
  quadArrowCallout:
    'M7 7H9V5H6L12 0L18 5H15V7H17V9H19V6L24 12L19 18V15H17V17H15V19H18L12 24L6 19H9V17H7V15H5V18L0 12L5 6V9H7Z',
  circularArrow: 'M19 3L23 10H15L17 8A6 6 0 1 0 18 16L22 17A10 10 0 1 1 19 5Z',
  mathPlus: plus,
  mathMinus: 'M3 10H21V14H3Z',
  mathMultiply: 'M5 2L12 9L19 2L22 5L15 12L22 19L19 22L12 15L5 22L2 19L9 12L2 5Z',
  mathDivide:
    'M3 10H21V14H3ZM14 4A2 2 0 1 1 10 4A2 2 0 1 1 14 4ZM14 20A2 2 0 1 1 10 20A2 2 0 1 1 14 20Z',
  mathEqual: 'M3 6H21V10H3ZM3 14H21V18H3Z',
  mathNotEqual: 'M3 6H21V10H3ZM3 14H21V18H3ZM5 22L19 2',
  flowChartProcess: rect,
  flowChartAlternateProcess: round,
  flowChartDecision: diamond,
  flowChartInputOutput: 'M7 3H21L17 21H3Z',
  flowChartPredefinedProcess: `${rect}M7 3V21M17 3V21`,
  flowChartInternalStorage: `${rect}M7 3V21M3 7H21`,
  flowChartDocument: doc,
  flowChartMultidocument: 'M3 7H17V19C12 16 8 23 3 21ZM6 7V4H20V17M9 4V1H23V14',
  flowChartTerminator: 'M7 5H17C23 5 23 19 17 19H7C1 19 1 5 7 5Z',
  flowChartPreparation: 'M7 3H17L22 12L17 21H7L2 12Z',
  flowChartManualInput: 'M3 8L21 3V21H3Z',
  flowChartManualOperation: 'M3 3H21L17 21H7Z',
  flowChartConnector: circle,
  flowChartOffpageConnector: 'M3 3H21V14L12 21L3 14Z',
  flowChartPunchedCard: 'M8 3H21V21H3V8Z',
  flowChartPunchedTape: 'M3 5C9 10 15 0 21 5V19C15 14 9 24 3 19Z',
  flowChartSummingJunction: `${circle}M6 6L18 18M6 18L18 6`,
  flowChartOr: `${circle}M3 12H21M12 3V21`,
  flowChartCollate: 'M3 3H21L3 21H21Z',
  flowChartSort: `${diamond}M3 12H21`,
  flowChartExtract: triangle,
  flowChartMerge: 'M3 3H21L12 21Z',
  flowChartOnlineStorage: 'M6 3H21C16 3 16 21 21 21H6C1 21 1 3 6 3Z',
  flowChartDelay: 'M3 3H12A9 9 0 0 1 12 21H3Z',
  flowChartMagneticTape: `${circle}M12 21H22`,
  flowChartMagneticDisk: can,
  flowChartMagneticDrum: 'M6 3H18C23 3 23 21 18 21H6C1 21 1 3 6 3ZM18 3C13 3 13 21 18 21',
  flowChartDisplay: 'M7 3H18C23 3 23 21 18 21H7L2 12Z',
  ribbon2: 'M6 4H18V14H6ZM6 8H1L4 13L1 18H9V14M18 8H23L20 13L23 18H15V14M6 14L9 18M18 14L15 18',
  ribbon: 'M6 10H18V20H6ZM6 14H1L4 9L1 4H9V10M18 14H23L20 9L23 4H15V10M6 10L9 4M18 10L15 4',
  ellipseRibbon2:
    'M6 8Q12 1 18 8V18Q12 11 6 18ZM6 11H1L3 15L1 20H9L6 18M18 11H23L21 15L23 20H15L18 18',
  ellipseRibbon: 'M6 6Q12 13 18 6V16Q12 23 6 16ZM6 13H1L3 9L1 4H9L6 6M18 13H23L21 9L23 4H15L18 6',
  verticalScroll: 'M6 3H18Q22 3 22 6H8V18Q8 22 3 21V18H18V6M6 3Q3 3 3 6V18M8 6V8',
  horizontalScroll: 'M3 6V18Q3 22 6 22V8H18Q22 8 21 3H18V18H6M3 6Q3 3 6 3H18M6 8H8',
  wave: 'M3 5Q8 9 12 5T21 5V19Q16 15 12 19T3 19Z',
  doubleWave: 'M3 5Q5 1 8 5T14 5T21 5V19Q18 23 15 19T9 19T3 19Z',
  wedgeRectCallout: 'M3 3H21V16H10L5 22V16H3Z',
  wedgeRoundRectCallout: 'M6 3H18Q21 3 21 6V13Q21 16 18 16H10L5 22V16Q3 16 3 13V6Q3 3 6 3Z',
  wedgeEllipseCallout: 'M5 22L7 17C-3 13 3 1 12 3C26 2 26 19 11 18Z',
  cloudCallout: `${cloud}M3 22L5 20M1 24L2 23`
};
const rotations: Record<string, [string, number]> = {
  leftArrow: ['rightArrow', 180],
  upArrow: ['rightArrow', 270],
  downArrow: ['rightArrow', 90],
  upDownArrow: ['leftRightArrow', 90],
  curvedLeftArrow: ['curvedRightArrow', 180],
  curvedUpArrow: ['curvedRightArrow', 270],
  curvedDownArrow: ['curvedRightArrow', 90],
  downArrowCallout: ['rightArrowCallout', 90],
  leftArrowCallout: ['rightArrowCallout', 180],
  upArrowCallout: ['rightArrowCallout', 270]
};
const polygonSides: Record<string, number> = {
  pentagon: 5,
  hexagon: 6,
  heptagon: 7,
  octagon: 8,
  decagon: 10,
  dodecagon: 12
};
const actionPaths: Record<string, string> = {
  Home: 'M6 11L12 6L18 11V18H14V13H10V18H6Z',
  Help: 'M9 9C9 4 17 6 15 10L12 13V14M12 17V18',
  Information: 'M12 7V8M10 11H12V18M10 18H14',
  BackPrevious: 'M16 7L7 12L16 17Z',
  ForwardNext: 'M8 7L17 12L8 17Z',
  Beginning: 'M7 7V17M17 7L9 12L17 17Z',
  End: 'M17 7V17M7 7L15 12L7 17Z',
  Return: 'M17 7V15H7M10 11L6 15L10 19',
  Document: 'M7 6H14L17 9V18H7ZM14 6V9H17',
  Sound: 'M6 10H9L13 6V18L9 14H6ZM16 8Q20 12 16 16',
  Movie:
    'M6 10H14V17H6ZM14 12L18 10V17L14 15M10 7A2 2 0 1 1 6 7A2 2 0 1 1 10 7ZM15 7A2 2 0 1 1 11 7A2 2 0 1 1 15 7Z'
};

function polygon(points: number, inner = 1) {
  return (
    Array.from({ length: inner === 1 ? points : points * 2 }, (_, i) => {
      const count = inner === 1 ? points : points * 2;
      const radius = inner === 1 || i % 2 === 0 ? 10 : 10 * inner;
      const angle = (i * Math.PI * 2) / count - Math.PI / 2;
      return `${i ? 'L' : 'M'}${(12 + radius * Math.cos(angle)).toFixed(2)} ${(12 + radius * Math.sin(angle)).toFixed(2)}`;
    }).join('') + 'Z'
  );
}

export function OfficeShapePreview({ preset }: { preset: string }) {
  let drawing: ReactNode;
  if (preset in polygonSides || /^star\d+$/.test(preset) || preset.startsWith('irregularSeal')) {
    const sides =
      polygonSides[preset] ??
      (preset.startsWith('star') ? Number(preset.slice(4)) : preset.endsWith('1') ? 9 : 12);
    drawing = (
      <path
        d={polygon(sides, preset in polygonSides ? 1 : preset.startsWith('star') ? 0.5 : 0.65)}
      />
    );
  } else if (/^(noHead|oneEndArrow|twoEndArrow)/.test(preset)) {
    const bent = preset.endsWith('Bent'),
      curved = preset.endsWith('Curved');
    drawing = (
      <>
        <path d={bent ? 'M3 3H11V21H21' : curved ? 'M3 3C24 1 0 23 21 21' : 'M3 3L21 21'} />
        {!preset.startsWith('noHead') ? (
          <path d={bent || curved ? 'M17 18L21 21L17 24' : 'M15 21H21V15'} />
        ) : null}
        {preset.startsWith('twoEnd') ? (
          <path d={bent || curved ? 'M7 0L3 3L7 6' : 'M3 9V3H9'} />
        ) : null}
      </>
    );
  } else if (preset === 'arbitraryShape' || preset === 'freeCurve') {
    drawing = (
      <path
        d={
          preset === 'arbitraryShape'
            ? 'M3 21V10Q0 0 9 3Q16 4 8 9L8 16L21 13V21Z'
            : 'M18 3C0 -3 1 13 16 13C32 13 3 24 3 16C3 8 20 21 21 21'
        }
      />
    );
  } else if (/^(borderCallout|accentCallout|callout|accentBorderCallout)/.test(preset)) {
    const bends = Number(preset.slice(-1));
    drawing = (
      <>
        <path
          d={
            preset.startsWith('border') || preset.startsWith('accentBorder')
              ? 'M8 3H22V18H8Z'
              : 'M8 3H22M22 18H8'
          }
        />
        <path
          d={bends === 1 ? 'M11 6L2 21' : bends === 2 ? 'M11 6L6 6L2 21' : 'M11 6L6 6L6 18L2 21'}
        />
        {preset.startsWith('accent') ? <path d="M8 2V20" /> : null}
      </>
    );
  } else if (preset.startsWith('actionButton')) {
    drawing = (
      <>
        <path d={rect} />
        <path d={actionPaths[preset.slice(12)]} />
      </>
    );
  } else {
    const rotation = rotations[preset];
    drawing = (
      <path
        d={paths[rotation?.[0] ?? preset]}
        transform={rotation ? `rotate(${rotation[1]} 12 12)` : undefined}
      />
    );
  }
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {drawing}
    </svg>
  );
}

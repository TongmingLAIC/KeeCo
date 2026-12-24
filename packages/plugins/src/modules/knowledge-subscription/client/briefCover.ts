type PickNumber = (min: number, max: number) => number;

// Only numeric drawing parameters leave this function. No title or attachment id enters the SVG.
function editionNumbers(text: string): PickNumber {
  let seed = 2166136261;
  for (let i = 0; i < text.length; i++) {
    seed = Math.imul(seed ^ text.charCodeAt(i), 16777619);
  }
  return (min, max) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return min + Math.floor((seed / 4294967296) * (max - min + 1));
  };
}

const series = (length: number, draw: (i: number) => string) =>
  Array.from({ length }, (_, i) => draw(i)).join('');
const path = (d: string, fill: string) => `<path d="${d}" fill="${fill}"/>`;
const disc = (x: number, y: number, r: number, fill: string) =>
  `<circle cx="${x}" cy="${y}" r="${r}" fill="${fill}"/>`;
const stripe = 'url(#hatch)';
const warm = 'url(#warm)';
const ink = 'url(#ink)';

function orbits(pick: PickNumber) {
  const x = pick(261, 298),
    y = pick(96, 117),
    radius = pick(52, 72),
    angle = pick(-35, 27);
  const ring = (r: number, ry: number) =>
    `<ellipse rx="${r}" ry="${ry}" fill="none" stroke="currentColor" stroke-width=".85"/>`;
  const satellite = pick(98, 114);
  return (
    `<g transform="translate(${x} ${y}) rotate(${angle})">
    ${ring(radius + 11, radius + 11)}${ring(satellite, 51)}${ring(188, 33)}
    ${disc(0, 0, radius, ink)}${disc(0, 0, radius, stripe)}
    ${disc(-radius + 8, -radius + 17, pick(16, 28), warm)}
    ${disc(satellite, 0, 9, warm)}${disc(-satellite, 0, 4, 'currentColor')}
    <path d="M-188 0a188 33 0 0 0 376 0" stroke="ivory" stroke-width="2" fill="none"/>
    <path d="M-188 2a188 33 0 0 0 376 0" stroke="currentColor" stroke-width=".85" fill="none"/>
  </g>` +
    series(
      11,
      () =>
        `<path transform="translate(${pick(105, 461)} ${pick(39, 186)}) scale(.${pick(4, 9)})" fill="currentColor" d="M0-6Q0 0 6 0Q0 0 0 6Q0 0-6 0Q0 0 0-6"/>`
    )
  );
}

function hills(pick: PickNumber) {
  const ridges = series(5, (i) => {
    const y = 100 + i * 22;
    const ridge =
      'M0 172' +
      series(
        15,
        (k) => `L${k * 36} ${y + pick(-14, 13) - Math.round(22 * Math.cos(k * 0.69 + i * 1.7))}`
      ) +
      'V210H0Z';
    return `<g opacity="${(i + 2) / 6}">${path(ridge, i === 4 ? 'currentColor' : ink)}${path(ridge, stripe)}</g>`;
  });
  const birds = series(
    3,
    (i) =>
      `<path transform="translate(${195 + i * 25} ${pick(42, 72)})" d="M-8-2Q-2-3 0 2Q4-4 10-4Q3-2 0 5Q-4 0-8-2" fill="currentColor"/>`
  );
  return disc(pick(288, 399), pick(76, 110), pick(35, 53), warm) + birds + ridges;
}

function skyline(pick: PickNumber) {
  return (
    disc(pick(262, 377), pick(79, 114), pick(45, 66), warm) +
    series(2, (layer) => {
      let x = layer ? 98 : 77;
      return (
        `<g opacity="${layer ? 1 : 0.45}">` +
        series(14, () => {
          const w = pick(16, 36),
            y = pick(layer ? 85 : 45, 164) + Math.max(0, 230 - x, x - 340) * 0.55;
          const left = x;
          x += w + pick(1, 6);
          return `<g transform="translate(${left} ${Math.round(y)})">
        ${path(`M0 0l${w} -8v180H0Z`, ink)}
        ${path(`M${w} -8l10 6v178H${w}Z`, 'currentColor')}
        ${path(`M3 5l${w - 6} -6v160H3Z`, 'url(#windows)')}
      </g>`;
        }) +
        '</g>'
      );
    })
  );
}

function layers(pick: PickNumber) {
  const x = pick(260, 303);
  const count = pick(3, 5);
  const spacing = Math.floor(75 / (count - 1));
  const traces = series(15, (i) => {
    const end = pick(90, 230) * (i % 2 ? 1 : -1);
    const y = 58 + i * 8;
    const dy = Math.max(end > 0 ? 94 - y : -40, pick(-4, 4) * 10);
    return `<path d="M0 ${y}h${end / 2}l${end / 4} ${dy}H${end}" stroke="currentColor" fill="none"/>${disc(end, y + dy, pick(2, 5), i % 3 ? ink : warm)}`;
  });
  const plate = 'M-95 0L0-42 95 0 0 42Z';
  const stack = series(
    count,
    (i) =>
      `<g transform="translate(0 ${139 - spacing * i})">
      ${path('M-95 0L0 42 95 0v6L0 48-95 6Z', 'currentColor')}
      ${path(plate, i === count - 1 ? warm : ink)}${path(plate, stripe)}
    </g>`
  );
  return `<g transform="translate(${x} 0)">${traces}${stack}</g>`;
}

function waves(pick: PickNumber) {
  const x = pick(180, 360),
    y = pick(52, 110),
    gap = pick(46, 125);
  const sun = disc(pick(226, 344), pick(72, 102), pick(32, 60), warm);
  if (pick(0, 1)) {
    const crest = pick(40, 100);
    return (
      sun +
      `<g stroke="currentColor" fill="none" stroke-width="1.3">` +
      series(
        38,
        (i) =>
          `<path d="M0 ${110 + 3 * i}Q${x / 2} ${crest - i} ${x} ${y + 4 * i}T510 ${gap + i * 2}"/>`
      ) +
      '</g>'
    );
  }
  return (
    sun +
    series(
      2,
      (k) =>
        `<g stroke="${k ? 'currentColor' : ink}" stroke-width="${k ? 1.45 : 1.15}" fill="none">` +
        series(32, (i) => {
          const t = i / 31;
          return `<path d="M-20 ${120 + 2 * i} C${x - 73} ${k ? 260 - i * 6 : 12 + i * 9} ${x} ${k ? y - 132 + 8 * i : 255 - i * 6} 490 ${Math.round(y + (k ? 100 : -38) + gap * t)}"/>`;
        }) +
        '</g>'
    )
  );
}

function illustration(subject: string, pick: PickNumber) {
  for (const line of subject.split('\n')) {
    if (
      /天文|太空|星系|行星|航天|卫星|宇宙|太阳系|\b(?:space|orbit|planet|astronomy)\b/i.test(line)
    )
      return orbits;
    if (
      /城市|楼市|建筑|经济|商业|金融|财经|市场|股市|财报|\b(?:markets?|cities|architecture|finance|economy)\b/i.test(
        line
      )
    )
      return skyline;
    if (/山川|森林|生态|自然|气候|户外|旅行|徒步|\b(?:travel|climate|nature|forest)\b/i.test(line))
      return hills;
    if (/音乐|声音|海洋|\b(?:music|audio|ocean)\b/i.test(line)) return waves;
    if (/芯片|科技|模型|算法|智能|软件|编程|\b(?:AI|GPU|agent|tech|software|coding)\b/i.test(line))
      return pick(0, 1) ? layers : waves;
  }
  return [waves, orbits, hills, layers][pick(0, 3)]!;
}

export function briefCover(subject: string, edition: string) {
  const pick = editionNumbers(subject + '\n' + edition);
  const draw = illustration(subject, pick);
  const hue = pick(150, 286);
  const accent = pick(30, 78);
  const tone = (light: number, h = hue) => `oklch(${light}% 0.105 ${h})`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="400" viewBox="0 0 480 200" color="${tone(33)}">
    <defs>
      <linearGradient id="ink" x2=".25" y2="1"><stop stop-color="${tone(74, hue - 23)}"/><stop offset="1" stop-color="${tone(36)}"/></linearGradient>
      <linearGradient id="warm" x2=".6" y2="1"><stop stop-color="oklch(84% 0.16 ${accent + 13})"/><stop offset="1" stop-color="oklch(63% 0.2 ${accent - 14})"/></linearGradient>
      <pattern id="hatch" width="3" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(${pick(-35, 35)})"><path d="M0 0H3" stroke="ivory" opacity=".55"/></pattern>
      <pattern id="windows" width="5" height="7" patternUnits="userSpaceOnUse" patternTransform="skewY(-14)"><path d="M2 0v4" stroke="ivory" stroke-width="1.8" opacity=".6"/></pattern>
      <filter id="paper"><feTurbulence type="fractalNoise" baseFrequency=".85" numOctaves="2" seed="${pick(1, 100)}"/><feColorMatrix type="saturate" values="0"/></filter>
    </defs>
    <rect width="480" height="200" fill="oldlace"/>
    ${draw(pick)}
    <rect width="480" height="200" opacity=".32" filter="url(#paper)" style="mix-blend-mode:multiply"/>
  </svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

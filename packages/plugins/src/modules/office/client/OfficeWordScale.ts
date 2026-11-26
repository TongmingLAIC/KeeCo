/** Keep scaled glyphs in the inline flow. Each word (or CJK grapheme) owns its
 * painted width, so adjacent runs do not overlap and line breaks remain possible.
 * Text stays in ordinary DOM text nodes for native selection and editing. */
export function layoutWordScale(element: HTMLElement, text: string, percent: number) {
  const factor = percent / 100;
  element.textContent = text;
  if (!Number.isFinite(factor) || factor <= 0 || factor === 1) return;
  const words = new Intl.Segmenter(undefined, { granularity: 'word' });
  const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const pieces = [...words.segment(text)].flatMap(({ segment }) =>
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\s]/u.test(segment)
      ? [...graphemes.segment(segment)].map((part) => part.segment)
      : [segment]
  );
  const spans: Array<{ outer: HTMLSpanElement; inner: HTMLSpanElement }> = [];
  const fragment = document.createDocumentFragment();
  for (const piece of pieces) {
    if (/^[\r\n]+$/.test(piece)) {
      fragment.append(document.createTextNode(piece));
      continue;
    }
    const outer = document.createElement('span');
    const inner = document.createElement('span');
    outer.dataset.wordScale = String(percent);
    outer.style.display = 'inline-block';
    inner.style.display = 'inline-block';
    inner.style.whiteSpace = 'pre';
    inner.style.transform = `scaleX(${factor})`;
    inner.style.transformOrigin = 'left center';
    inner.textContent = piece;
    outer.append(inner);
    fragment.append(outer);
    spans.push({ outer, inner });
  }
  element.replaceChildren(fragment);
  const measure = () => {
    for (const { outer, inner } of spans) {
      // Computed width is in CSS pixels and excludes the document's zoom.
      const width = Number.parseFloat(getComputedStyle(inner).width);
      if (Number.isFinite(width)) outer.style.width = `${width * factor}px`;
    }
  };
  measure();
  if (typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(measure);
  for (const { inner } of spans) observer.observe(inner);
  return () => observer.disconnect();
}

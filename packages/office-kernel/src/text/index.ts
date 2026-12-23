/** Pure browser/server text entry. No document parsing, filesystem or host dependencies. */
export {
  renderText,
  layoutText,
  cssFontFamily,
  type TextLayoutInput,
  type TextLayout,
  type TextLayoutLine
} from './text-svg.js';
export {
  paragraphSize,
  paragraphLineHeight,
  wrapParagraph,
  advanceText,
  type DisplayParagraph,
  type DisplayRun
} from './text-layout.js';
export { restoreFontMetrics, type EmbeddedFontMetrics } from './render-font.js';
export { planTextBodyEdit } from './text-edit.js';
export { graphemeSegments } from 'unicode-segmenter/grapheme';

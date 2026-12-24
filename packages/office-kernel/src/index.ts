export {
  OfficeError,
  PROTOCOL_VERSION,
  KERNEL_VERSION,
  G0_CAPABILITIES,
  fidelityStatus
} from './protocol.js';
export type {
  CommandBatch,
  CommandReceipt,
  DocumentCommand,
  FidelityCertificate
} from './protocol.js';
export {
  openDocument,
  inspectDocument,
  exportUnmodified,
  applyCommands,
  verifyUnmodifiedExport
} from './document.js';
export type { InspectView } from './document.js';
export { isTemplateStylePart, templateStyleDigests } from './style-parts.js';
export { zipFromParts, parseZip, readPartBytes, writeZip, replaceZipParts } from './zip.js';
export {
  parseXml,
  walkElements,
  directChildren,
  attr,
  applyBytePatches,
  escapeXmlText
} from './xml.js';
export type { XmlElement, XmlNode } from './xml.js';
export type { KernelHost } from './host.js';
export { assertOfficeControlBudget, MAX_OFFICE_CONTROL_BYTES } from './resource-budget.js';
export { layoutOverflow, textOccupancy } from './model.js';
export { createPresentation } from './create.js';
export {
  deckFromTheme,
  layoutGeometry,
  listThemeLayouts,
  themeOverviewDeck
} from './theme-slide.js';
export {
  OFFICE_THEME_IDS,
  OFFICE_THEME_TABLE_STYLE,
  isOfficeThemeId,
  officeChartStyle,
  OFFICE_THEMES,
  THEME_LAYOUTS,
  convertLegacySlide,
  officeThemePackage,
  presentationWithSlide,
  rearrangeTheme,
  recolorOfficeTheme,
  recolorStoredPart,
  storedPart
} from './theme-package.js';
export {
  OFFICE_THEME_SCENES,
  OFFICE_THEME_VARIANTS,
  isThemeVariant,
  legacyThemeTarget,
  paintBrandDocxChrome,
  paintBrandDocxStyles,
  paintBrandFontNames,
  paintBrandThemeXml,
  paintBrandXlsxStyles,
  paintThemeXml,
  recolorDocxChrome,
  recolorDocxStyles,
  readableThemeText,
  readableDocxStyles,
  recolorXlsxStyles,
  themeVariantColors
} from './theme-variants.js';
export type { ThemeColors, ThemeVariant } from './theme-variants.js';
export type { OfficeThemeId, ThemeLayoutName } from './theme-package.js';
export { DRAWING_KINDS } from './drawing.js';
export type { DrawingLayer } from './drawing.js';
export { composeDeck, composePageBody, isBriefingCover } from './compose.js';
export { usesBriefingTheme } from './briefing.js';
export type { DeckPlan, SlideSpec } from './compose.js';
export { diagnoseLayout } from './layout.js';
export { displayList, renderSvg } from './render.js';
export { commandArgumentNames } from './validate-command.js';
export { COMMAND_REGISTRY, OFFICE_CHART_KINDS } from './protocol.js';
export { DECK_THEMES, SLIDE_LAYOUTS } from './templates.js';
export { standardizeCommands } from './standardize-commands.js';
export type { DeckTheme, SlideLayout } from './templates.js';

export { pngDimensions, jpegDimensions } from './picture.js';

export { renderStoredChart } from './render-svg.js';
export { parseChart } from './render-chart.js';

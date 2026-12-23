export default {
  async 'office.platform'() {
    await import('../../../../office/src/node-platform.ts');
  },
  async 'office.word'() {
    const { DocxFormatEngine } = await import('../../../../office/dist/docx-format.js');
    const { OoxmlPackage } = await import('../../../../office/dist/ooxml-package.js');
    return { DocxFormatEngine, OoxmlPackage };
  },
  async 'office.presentations'() {
    const { pptxEngine } = await import('@keeco/plugins/documents');
    return { pptxEngine };
  },
  async 'office.kernel'() {
    const { createNodeHost } = await import('@keeco/office-kernel/node-host');
    const {
      createPresentation,
      parseXml,
      walkElements,
      zipFromParts,
      openDocument,
      applyCommands,
      composeDeck,
      displayList,
      renderSvg,
      textOccupancy,
      OFFICE_THEME_VARIANTS
    } = await import('@keeco/office-kernel');
    return {
      createNodeHost,
      createPresentation,
      parseXml,
      walkElements,
      zipFromParts,
      openDocument,
      applyCommands,
      composeDeck,
      displayList,
      renderSvg,
      textOccupancy,
      OFFICE_THEME_VARIANTS,
      templates: new URL('../../../../office-kernel/templates/', import.meta.url)
    };
  },
  async 'office.formats'() {
    const { docxEngine } = await import('../../../../office/dist/formats.js');
    return { docxEngine };
  },
  async 'office.invocation'() {
    const { parseInvocation, requestDigest } = await import('../../../../office/dist/arguments.js');
    return { parseInvocation, requestDigest };
  },
  async 'office.review'() {
    const { chartData } = await import('../../../../office-kernel/dist/package-ops.js');
    const { calculateSheetCells } = await import('../../../../office/dist/xlsx-calculation.js');
    const {
      docxStructureFailures,
      officeSkillEvaluationTasks,
      pptStructureFailures,
      templatePartFailures,
      xlsxStructureFailures
    } = await import('./evaluation.ts');
    return {
      chartData,
      calculateSheetCells,
      docxStructureFailures,
      officeSkillEvaluationTasks,
      pptStructureFailures,
      templatePartFailures,
      xlsxStructureFailures
    };
  },
  async 'office.spreadsheet'() {
    const { XlsxFormatEngine } = await import('../../../../office/dist/xlsx-format.js');
    return { XlsxFormatEngine };
  }
};

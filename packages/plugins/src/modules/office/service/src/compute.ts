import {
  engineForFormat,
  isSourceFormat,
  docxEngine,
  xlsxEngine,
  getPdfEngine,
  pptxEngine
} from './formats-core.js';
import { generationSlides } from './generation.js';
import { TextFormatEngine } from './text-format.js';
import { officePlatform } from './platform.js';
import type { ComputeJob, ComputeResult } from './worker-host.js';

/** One dispatcher for Node workers and native trusted compute hosts. */
export async function runOfficeCompute(job: ComputeJob): Promise<ComputeResult> {
  if (job.operation === 'validate-image') {
    if (!job.content) throw new Error('office: image content required');
    return { document: job.content, metadata: officePlatform().validateImage(job.content) };
  }
  const format = job.format ?? 'pptx';
  const engine = engineForFormat(format);
  const source = isSourceFormat(format) ? new TextFormatEngine(format) : undefined;
  const baseHost = officePlatform().host;
  if (job.operation === 'capabilities') return { document: null, metadata: engine.capabilities() };
  if (job.operation === 'create' && format === 'xlsx')
    return xlsxEngine.create(job.title ?? '', job.theme, job.variant, job.sheetDraft);
  if (job.operation === 'create')
    return engine.create(job.title ?? '演示文稿', job.theme ?? '', job.variant);
  const content = job.content;
  if (!content) throw new Error('office: document content required');
  if (job.operation === 'inspect') {
    if (format === 'pptx' && job.generationSlides)
      return { document: content, metadata: generationSlides(content, baseHost) };
    if (format === 'pdf')
      return getPdfEngine().inspect(content, job.pdfTarget ? JSON.parse(job.pdfTarget) : undefined);
    if (format === 'xlsx')
      return job.sheetSearch
        ? xlsxEngine.search(
            content,
            job.sheetSearch,
            job.sheetTarget ? JSON.parse(job.sheetTarget) : undefined
          )
        : xlsxEngine.inspect(content, job.sheetTarget ? JSON.parse(job.sheetTarget) : undefined);
    if (format === 'docx' && job.wordSearch)
      return docxEngine.search(content, job.wordSearch, job.wordTarget ?? '');
    if (source && job.sourceSearch) return source.search(content, job.sourceSearch);
    if (source && job.sourceOffset !== undefined)
      return source.inspectWindow(content, job.sourceOffset);
    if (source) return source.inspect(content);
    if (format === 'docx') return docxEngine.inspect(content);
    return pptxEngine.inspect(content, baseHost);
  }
  if (job.operation === 'export') return engine.export(content, baseHost);
  if (job.operation === 'render')
    return {
      document: content,
      metadata: await engine.render(content, job.target ?? '', baseHost)
    };
  if (job.operation === 'render-pages') {
    if (format !== 'pdf') throw new Error('Page image rendering requires PDF');
    return {
      document: null,
      metadata: await getPdfEngine().renderPages(content, JSON.parse(job.target ?? '{}'))
    };
  }
  const assets = new Map(Object.entries(job.assets ?? {}));
  const host = {
    ...baseHost,
    asset(id: string) {
      const bytes = assets.get(id);
      if (!bytes) throw new Error('office: asset is not authorized for this invocation');
      return bytes;
    }
  };
  if (job.operation === 'apply') {
    const commands: unknown = JSON.parse(job.commands ?? '[]');
    if (source) return source.apply(content, commands);
    if (format === 'docx') return docxEngine.apply(content, commands, assets);
    if (format === 'xlsx') return xlsxEngine.apply(content, commands, job.sheetDraft);
    if (format === 'pdf') return getPdfEngine().apply(content, commands);
    return pptxEngine.apply(content, commands, host, assets);
  }
  if (job.operation === 'compose')
    return engine.compose(
      content,
      JSON.parse(job.plan ?? '{}'),
      host,
      job.singleSlide === undefined ? {} : { singleSlide: job.singleSlide }
    );
  throw new Error('office: unknown compute operation ' + job.operation);
}

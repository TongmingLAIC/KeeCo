/**
 * Office Cordis ownership — moved from `@keeco/office`'s plugin entry into the
 * office builtin module. The format engines, the `OfficeService` and the
 * bounded `ComputeHost` stay in `@keeco/office`; the module owns the Cordis
 * service registration (`ctx.office`), the `office.use` session surface
 * and the release path, exactly as the memory/websearch modules do with their
 * engines.
 */

import { Service, type Context } from '@keeco/cordis';
import type { PluginObject } from '@keeco/plugin-metadata';
import type { InstructionSkillArtifacts, SkillService } from '@keeco/skills';
import type { OfficeSkillDefinition } from './skills.js';
import { DocumentError, type DocumentActor } from '@keeco/document/portable';
import { sha256BytesHex, sha256Hex } from '@keeco/contracts/sha256';
import { decodeBase64Text } from '@keeco/contracts/base64';
import { newEntityId } from '@keeco/ids';
import { OfficeExtractionCache } from './extraction-cache.js';

import {
  FORMATS,
  OfficeService,
  attachmentTextFromInspection,
  understandingFromInspection,
  type AttachmentTextExtraction,
  type AttachmentUnderstanding,
  type ComputeJob,
  type OfficeFormat,
  type OfficeInvocationContext,
  type OfficeServiceOptions
} from '@keeco/office/portable';

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function mentionsExclusion(text: unknown) {
  return (
    typeof text === 'string' &&
    /(?:与|和)[^，。！？\n]{1,40}无关|不在本次.{0,12}范围内|\b(?:unrelated to|out of scope|outside the scope of)\b/i.test(
      text
    )
  );
}

function scopeReview(operation: string, body: string, receipt: Record<string, unknown>) {
  if (!['create', 'startgeneration', 'transact'].includes(operation)) return;
  const metadata = record(receipt.metadata);
  const generation = record(metadata?.generation);
  const word = receipt.format === 'docx';
  if (word) {
    const request = record(JSON.parse(body));
    if (operation === 'transact') {
      if (!Array.isArray(request?.commands)) return;
      const flagged = request.commands.some((cmd) => {
        const entry = record(cmd);
        return entry?.type === 'insertParagraph' && mentionsExclusion(entry.text);
      });
      if (!flagged) return;
      return {
        check:
          '复核刚追加的段落。用户要的是回答某个问题时，来源里与该问题无关的事项不算遗漏。若误加了另一个事项，撤回自己误加的段落，不改已有正文。保留用户明确要求的内容。'
      };
    }
    if (!request?.plan || request.template) return;
  }
  const outline = operation === 'startgeneration' && generation?.designMode === 'newTheme';
  const items = word ? metadata?.blocks : outline ? generation?.pages : undefined;
  if (!Array.isArray(items)) return;
  const locations: string[] = [];
  for (const [index, item] of items.entries()) {
    const entry = record(item);
    if (!entry || (word && entry.type !== 'paragraph')) continue;
    const text = word ? entry.text : `${entry.title} ${entry.purpose}`;
    if (mentionsExclusion(text)) {
      locations.push(word ? String(entry.blockId) : String(index + 1));
      if (locations.length === 4) break;
    }
  }
  if (!locations.length) {
    if (!word) return;
    return {
      check:
        '已写入正文。请按用户的问题核对成稿。材料明确说与议题无关的内容，省略是正确的，不要以补漏为由追加。用户明确要求完整收录的除外。分清原有规则与分析假设，别把测算情景写成额外的硬性条件。'
    };
  }
  return {
    [word ? 'blockIds' : 'pageNumbers']: locations,
    check:
      '草稿中有内容自称与议题无关。交付前对照用户原问题复核。如果是另一个事项且用户没要求收录，请移去该事项的标题、正文和附表。保留必要的范围说明、反证、引文和用户指定的内容。' +
      (word
        ? '单一决策简报可用 compose 在本稿以 plan.replaceExisting=true 写回精简稿，保留建议、关键差异和判断条件。'
        : '请在生成页面前用 updateoutline 修订本次大纲。')
  };
}

export interface OfficePluginOptions extends Omit<OfficeServiceOptions, 'compute'> {
  computeFactory: () => {
    run<T>(job: ComputeJob, signal?: AbortSignal): Promise<T>;
    dispose(): Promise<void>;
  };
  provideSkills?: (ctx: Context) => void;
  /** Publishes Office skills while this plugin is active. */
  skills?: SkillService;
  skillArtifacts?: InstructionSkillArtifacts;
  skillDefinitions?: readonly OfficeSkillDefinition[];
}

const TEXT_PARSER_VERSION = 'office-inspect-v2';
function extractionFormat(name: string): OfficeFormat {
  const extension = name.split('.').at(-1)?.toLowerCase();
  if (
    !extension ||
    !Object.hasOwn(FORMATS, extension) ||
    !['pdf', 'docx', 'xlsx', 'pptx'].includes(extension)
  )
    throw new Error('该文件格式暂不支持文本提取。');
  return extension as OfficeFormat;
}

declare module '@keeco/cordis' {
  interface Context {
    office: OfficeHost;
  }
}

/**
 * Trusted Cordis owner for the Office product service. Document and attachment
 * authorities are borrowed; the bounded compute host and admitted calls belong
 * to this plugin scope. Tenant installations never mount executable code here.
 */
export const officeProjection = {
  key: 'keeco.office',
  version: '0.1.0',
  uiService: 'office'
} as const;

/** Shown in plugin management only where the host actually wraps this plugin. */
export const officeManagement = {
  name: '办公',
  consequence: '停用后模板分区和办公能力不可用。已有文档和模板仍保留。',
  href: '/market/templates'
} as const;

export class OfficeHost extends Service {
  private readonly compute: ReturnType<OfficePluginOptions['computeFactory']>;
  private readonly service: OfficeService;
  private readonly inFlight = new Set<Promise<unknown>>();
  private closing = false;
  private readonly incarnation = newEntityId();
  private readonly extractionMemo = new OfficeExtractionCache();
  private closePromise: Promise<void> | null = null;
  released = false;

  constructor(
    ctx: Context,
    private readonly options: OfficePluginOptions
  ) {
    super(ctx, 'office');
    if (!options.store || !options.attachments || !options.installationAuthorizer)
      throw new Error('Office Cordis plugin requires Document, attachments and authorization');
    this.compute = options.computeFactory();
    this.service = new OfficeService({
      store: options.store,
      attachments: options.attachments,
      installationAuthorizer: options.installationAuthorizer,
      ...(options.invocationGuard ? { invocationGuard: options.invocationGuard } : {}),
      ...(options.writeActivity ? { writeActivity: options.writeActivity } : {}),
      ...(options.reviewPublication ? { reviewPublication: options.reviewPublication } : {}),
      ...(options.onHumanVersionCommitted
        ? { onHumanVersionCommitted: options.onHumanVersionCommitted }
        : {}),
      ...(options.templates ? { templates: options.templates } : {}),
      ...(options.now ? { now: options.now } : {}),
      compute: (job, signal) =>
        this.compute.run<{ document: Uint8Array; metadata: unknown }>(job, signal)
    });
  }

  probe() {
    if (this.closing || this.released) throw new Error('office_unavailable');
    return {
      version: officeProjection.version,
      abi: 'keeco-documents-local-v1',
      incarnation: this.incarnation
    };
  }

  private enter<T>(work: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error('Office Cordis plugin is closed'));
    const operation = Promise.resolve().then(work);
    this.inFlight.add(operation);
    void operation.finally(() => this.inFlight.delete(operation)).catch(() => {});
    return operation;
  }

  invokeWithContext(
    context: OfficeInvocationContext,
    operation: string,
    body: string,
    key: string
  ) {
    return this.enter(async () => {
      const result = await this.service.invokeWithContext(context, operation, body, key);
      if (context.source !== 'model') return result;
      const receipt = record(result);
      if (!receipt) return result;
      // The model may see only the beginning and end of a large native receipt.
      const review = !context.reviews?.length && scopeReview(operation, body, receipt);
      const draft = review ? { draftReview: review, ...receipt } : receipt;
      let guide: string | undefined;
      if (operation === 'create') {
        if (receipt.format === 'pptx')
          guide = record(receipt.template)?.kind === 'template' ? 'template-pptx' : 'report-pptx';
        else if (receipt.format === 'docx') guide = 'word-report';
        else if (receipt.format === 'xlsx') guide = 'excel-table';
      } else if (operation === 'generatepage') {
        const generation = record(record(receipt.metadata)?.generation);
        if (generation?.status === 'completed') guide = 'finished-check';
      }
      const skill =
        guide &&
        this.options.skillDefinitions?.find((entry) => entry.key === `builtin.office.${guide}`);
      return skill
        ? {
            ...draft,
            authoringGuide: {
              key: skill.key,
              version: skill.version,
              instruction: skill.instruction
            }
          }
        : draft;
    });
  }

  invoke(actor: DocumentActor, operation: string, body: string, key: string) {
    return this.enter(() => this.service.invoke(actor, operation, body, key));
  }

  /** Trusted read-only parser entry, with owner-scoped bytes and the same bounded compute host. */
  renderAttachmentPages(
    actor: DocumentActor,
    attachmentId: string,
    range: { fromPage?: number; count?: number } = {},
    signal?: AbortSignal
  ) {
    return this.enter(async () => {
      const attachment = await this.options.attachments.read(actor, attachmentId);
      const contentDigest = `sha256:${sha256BytesHex(attachment.content)}`;
      const result = await this.compute.run<{
        metadata: {
          pages: Array<{ page: number; width: number; height: number; png: string }>;
          pageCount: number;
          nextPage: number | null;
          coverage: string;
        };
      }>(
        {
          operation: 'render-pages',
          format: 'pdf',
          content: attachment.content,
          target: JSON.stringify(range)
        },
        signal
      );
      const pages = [];
      for (const image of result.metadata.pages) {
        signal?.throwIfAborted();
        // Check source access again before publishing derived material.
        await this.options.attachments.read(actor, attachmentId);
        const bytes = decodeBase64Text(image.png);
        const name = `${attachment.name}.page-${image.page}.png`;
        const published = await this.options.attachments.publish(actor, newEntityId(), name, bytes);
        pages.push({
          page: image.page,
          width: image.width,
          height: image.height,
          attachmentId: published.id,
          name,
          byteSize: bytes.length,
          mimeType: 'image/png',
          digest: `sha256:${sha256BytesHex(bytes)}`
        });
      }
      return {
        attachmentId,
        contentDigest,
        pageCount: result.metadata.pageCount,
        nextPage: result.metadata.nextPage,
        coverage: result.metadata.coverage,
        pages
      };
    });
  }

  /** Trusted read-only parser entry, with owner-scoped bytes and the same bounded compute host. */
  understandAttachment(
    actor: DocumentActor,
    attachmentId: string,
    target?: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<AttachmentUnderstanding> {
    return this.enter(async () => {
      const attachment = await this.options.attachments.read(actor, attachmentId);
      const extension = attachment.name.split('.').at(-1)?.toLowerCase();
      if (!extension || !['pdf', 'docx', 'xlsx', 'pptx'].includes(extension))
        throw new Error('Unsupported attachment format');
      const format = extension as OfficeFormat;
      if (target && format !== 'pdf' && format !== 'xlsx')
        throw new Error(
          'Attachment range reads are supported for PDF pages and spreadsheet ranges'
        );
      const result = await this.compute.run<{ metadata: unknown }>(
        {
          operation: 'inspect',
          format,
          content: attachment.content,
          ...(target && format === 'pdf' ? { pdfTarget: JSON.stringify(target) } : {}),
          ...(target && format === 'xlsx' ? { sheetTarget: JSON.stringify(target) } : {})
        },
        signal
      );
      return understandingFromInspection({
        attachmentId,
        name: attachment.name,
        format,
        contentDigest: `sha256:${sha256BytesHex(attachment.content)}`,
        metadata: result.metadata,
        ...(target ? { target } : {})
      });
    });
  }

  /** Trusted read-only parser entry, with owner-scoped bytes and the same bounded compute host. */
  extractAttachmentText(
    actor: DocumentActor,
    attachmentId: string
  ): Promise<AttachmentTextExtraction> {
    return this.enter(async () => {
      const attachment = await this.options.attachments.read(actor, attachmentId);
      const contentDigest = `sha256:${sha256BytesHex(attachment.content)}`;
      const format = extractionFormat(attachment.name);
      const memo = this.extractionMemo.get(format, contentDigest, TEXT_PARSER_VERSION);
      if (memo) return memo;
      const cacheId = `parsed_${sha256Hex(
        JSON.stringify([
          actor.tenantId,
          actor.userId,
          attachmentId,
          contentDigest,
          TEXT_PARSER_VERSION
        ])
      )}`;
      // Historical hash aliases are read-only compatibility records. New results
      // stay in this bounded memo; derived artifacts use backend-assigned UUID v7.
      const cached = this.options.attachments.find
        ? await this.options.attachments.find(actor, cacheId)
        : await this.options.attachments.read(actor, cacheId).catch((error: unknown) => {
            if (error instanceof DocumentError && error.code === 'document_not_found') return null;
            throw error;
          });
      if (cached) {
        const parsed: unknown = JSON.parse(new TextDecoder().decode(cached.content));
        if (
          parsed &&
          typeof parsed === 'object' &&
          'text' in parsed &&
          typeof parsed.text === 'string' &&
          'truncated' in parsed &&
          typeof parsed.truncated === 'boolean' &&
          'parserVersion' in parsed &&
          parsed.parserVersion === TEXT_PARSER_VERSION &&
          (!/\.xlsx$/i.test(attachment.name) || 'sheets' in parsed) &&
          'contentDigest' in parsed &&
          parsed.contentDigest === contentDigest &&
          'parseDigest' in parsed &&
          parsed.parseDigest === `sha256:${sha256Hex(parsed.text)}`
        ) {
          // Legacy artifacts remain owner-scoped; only actual parser output may
          // populate the shared content cache, never a stored compatibility record.
          return parsed as AttachmentTextExtraction;
        }
        if (/\.xlsx$/i.test(attachment.name))
          return this.parseFileText(attachment.name, attachment.content);
        throw new Error('附件解析缓存与来源不一致。');
      }
      return this.parseFileText(attachment.name, attachment.content);
    });
  }

  /** Trusted resource owners supply authorized bytes; this never opens filesystem paths. */
  extractFileText(name: string, content: Uint8Array, signal?: AbortSignal) {
    return this.enter(() => this.parseFileText(name, content, signal));
  }

  /** Owners must supply freshly authorized bytes. This only checks actual parser
   * results; a miss never parses, grants access or trusts a supplied digest. */
  withCachedFileText<T>(
    task: (
      lookup: (name: string, content: Uint8Array) => AttachmentTextExtraction | undefined
    ) => Promise<T>
  ): Promise<T> {
    return this.enter(async () => {
      let active = true;
      const assertActive = () => {
        if (!active || this.closing || this.released) throw new Error('office_unavailable');
      };
      try {
        assertActive();
        const result = await task((name, content) => {
          assertActive();
          return this.extractionMemo.get(
            extractionFormat(name),
            `sha256:${sha256BytesHex(content)}`,
            TEXT_PARSER_VERSION
          );
        });
        assertActive();
        return result;
      } finally {
        active = false;
      }
    });
  }

  private async parseFileText(
    name: string,
    content: Uint8Array,
    signal?: AbortSignal
  ): Promise<AttachmentTextExtraction> {
    signal?.throwIfAborted();
    const format = extractionFormat(name);
    const contentDigest = `sha256:${sha256BytesHex(content)}`;
    const memo = this.extractionMemo.get(format, contentDigest, TEXT_PARSER_VERSION);
    if (memo) return memo;
    // Pin the bytes used to derive the cache key before yielding to the worker.
    const snapshot = Uint8Array.from(content);
    const result = await this.compute.run<{ metadata: unknown }>(
      {
        operation: 'inspect',
        format,
        content: snapshot
      },
      signal
    );
    const parsed = attachmentTextFromInspection(format, result.metadata);
    signal?.throwIfAborted();
    const extracted: AttachmentTextExtraction = {
      ...parsed,
      parserVersion: TEXT_PARSER_VERSION,
      contentDigest,
      parseDigest: `sha256:${sha256Hex(parsed.text)}`
    };
    this.extractionMemo.remember(format, extracted);
    return extracted;
  }

  get available(): boolean {
    return !this.closing && !this.released;
  }

  close(): Promise<void> {
    this.closing = true;
    this.closePromise ??= (async () => {
      // Already admitted calls may still need to enter the compute host after
      // authorization or a Document transaction. Keep it alive until they end.
      await Promise.allSettled([...this.inFlight]);
      await this.compute.dispose();
      this.extractionMemo.clear();
      this.released = true;
    })();
    return this.closePromise;
  }
}

export function createOfficePlugin(options: OfficePluginOptions): PluginObject {
  return {
    name: 'keeco-office',
    session: {
      capabilities: ['office.use'],
      plugin: {
        name: 'office-session',
        inject: ['sessionCapabilities'],
        apply(ctx) {
          const host = ctx.get('sessionCapabilities') as {
            register(
              context: import('@keeco/cordis').Context,
              capabilities: readonly string[]
            ): void;
          };
          host.register(ctx, ['office.use']);
        }
      }
    },
    apply(ctx) {
      const host = new OfficeHost(ctx, options);
      options.provideSkills?.(ctx);
      ctx.effect(() => () => host.close(), 'keeco-office-service');
    }
  };
}

/** Use the Document service from this composition, so loss of it deactivates Office. */
export function createDocumentOfficePlugin(
  options: Omit<OfficePluginOptions, 'store'>
): PluginObject {
  return {
    name: 'keeco-office',
    session: {
      capabilities: ['office.use'],
      plugin: {
        name: 'office-session',
        inject: ['sessionCapabilities'],
        apply(ctx) {
          const host = ctx.get('sessionCapabilities') as {
            register(
              context: import('@keeco/cordis').Context,
              capabilities: readonly string[]
            ): void;
          };
          host.register(ctx, ['office.use']);
        }
      }
    },
    inject: ['document'],
    apply(ctx) {
      const host = new OfficeHost(ctx, { ...options, store: ctx.document.store });
      options.provideSkills?.(ctx);
      ctx.effect(() => () => host.close(), 'keeco-office-service');
    }
  };
}

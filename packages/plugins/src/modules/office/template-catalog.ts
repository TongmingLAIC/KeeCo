/**
 * Office template catalog. File bytes live in the attachment plane and are
 * pinned by revision id; a created document copies those bytes and keeps its
 * own source row after the template is revoked or the enterprise membership ends.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { newEntityId } from '@keeco/ids';
import { BUILTIN_CONTENT, isLegacyShippedPurpose } from './builtin-content-templates.js';
import type { DocumentActor } from '@keeco/document';
import {
  OfficeServiceError,
  type OfficeBrandColors,
  type OfficeBrandFonts,
  type OfficeBrandKit,
  type OfficeTemplateFormat,
  type OfficeTemplateKind,
  type OfficeTemplatePort,
  type OfficeTemplateSource,
  type OfficeTemplateSummary
} from '@keeco/office';
import type { SqliteDatabase, SqliteStatement, SqliteValue } from '@keeco/storage/local';
import type { OfficeTemplateMutation } from '@keeco/office/portable';

const kernelAssets = new URL(
  'kernel/',
  import.meta.resolve('@keeco/plugins/documents/package.json')
);

export const OFFICE_TEMPLATE_ACTOR = 'system:office-templates';
type OfficeTemplateOrigin = OfficeTemplateSummary['origin'];
type BuiltinCatalogCopy = Required<
  Pick<OfficeTemplateSummary, 'name' | 'description' | 'palette' | 'tags'>
>;

interface TemplateRow {
  projectId: string | undefined;
  id: string;
  tenantId: string;
  key: string;
  name: string;
  format: OfficeTemplateFormat;
  kind: OfficeTemplateKind;
  status: string;
  tags: string[];
  latestRevisionId: string | null;
  createdBy: string;
}
interface RevisionRow {
  id: string;
  tenantId: string;
  templateId: string;
  revisionNumber: number;
  format: OfficeTemplateFormat;
  digest: string;
  byteSize: number;
  createdAt?: string;
  artifactId: string;
  manifestStatus: 'pending' | 'confirmed';
  revoked: boolean;
  createdBy: string;
  manifest: string | null;
}
interface UseRow {
  editingContract?: OfficeTemplateSource['editingContract'];
  tenantId: string;
  ownerUserId: string;
  documentId: string;
  templateId: string;
  revisionId: string;
  digest: string;
}
interface BrandRow {
  id: string;
  tenantId: string;
  key: string;
  name: string;
  status: string;
  colors: OfficeBrandColors;
  fonts: OfficeBrandFonts;
  logoArtifactId: string | null;
  logoDigest: string | null;
  manifestStatus: 'pending' | 'confirmed';
  revoked: boolean;
  createdBy: string;
}

interface TemplateRepository {
  byId(id: string): Promise<TemplateRow | null>;
  byKey(tenantId: string, key: string): Promise<TemplateRow | null>;
  insertTemplate(row: TemplateRow, now: string): Promise<void>;
  insertRevision(row: RevisionRow, now: string): Promise<void>;
  setLatest(id: string, revisionId: string, now: string): Promise<void>;
  templates(tenantIds: readonly string[]): Promise<TemplateRow[]>;
  revisions(templateId: string): Promise<RevisionRow[]>;
  revisionById(tenantId: string, revisionId: string): Promise<RevisionRow | null>;
  revoke(tenantId: string, revisionId: string): Promise<boolean>;
  confirm(tenantId: string, revisionId: string): Promise<boolean>;
  upsertUse(row: UseRow, now: string): Promise<void>;
  readUse(tenantId: string, userId: string, documentId: string): Promise<UseRow | null>;
  brandById(id: string): Promise<BrandRow | null>;
  brandByKey(tenantId: string, key: string): Promise<BrandRow | null>;
  upsertBrand(row: BrandRow, now: string): Promise<void>;
  brands(tenantIds: readonly string[]): Promise<BrandRow[]>;
  revokeBrand(tenantId: string, id: string): Promise<boolean>;
  confirmBrand(tenantId: string, id: string): Promise<boolean>;
  readDefaults(
    tenantId: string,
    userId: string
  ): Promise<{ themeId: string | null; brandId: string | null } | null>;
  writeDefaults(
    tenantId: string,
    userId: string,
    themeId: string | null,
    brandId: string | null,
    now: string
  ): Promise<void>;
  rename(tenantId: string, id: string, name: string, now: string): Promise<void>;
}

export interface TemplateBlobPort {
  put(
    tenantId: string,
    createdBy: string,
    bytes: Uint8Array,
    name: string
  ): Promise<{ artifactId: string; digest: string }>;
  get(tenantId: string, artifactId: string): Promise<Uint8Array>;
  retain(input: {
    tenantId: string;
    referenceId: string;
    artifactId: string;
    digest: string;
  }): Promise<void>;
  /** Test and GC stand-in: drop bytes that no revision pin still names. */
  releaseUnretained(): Promise<void>;
}

const KEY = /^[a-z][a-z0-9_.-]{0,127}$/;
const BUILTIN_THEME_NAMES: Record<string, string> = {
  briefing: '商务汇报',
  launch: '科技发布',
  defense: '学术答辩',
  civic: '政务',
  studio: '创意',
  plain: '极简'
};
const BRAND_COLOR_SLOTS = [
  'ink',
  'accent',
  'paper',
  'soft',
  'muted',
  'accent3',
  'accent4',
  'accent5',
  'accent6'
] as const;
const BRAND_FONT_SLOTS = ['majorLatin', 'majorEa', 'minorLatin', 'minorEa'] as const;

function brandColors(input: OfficeBrandColors | undefined): OfficeBrandColors {
  const colors: OfficeBrandColors = {};
  if (!input) return colors;
  for (const [slot, raw] of Object.entries(input)) {
    if (!BRAND_COLOR_SLOTS.includes(slot as (typeof BRAND_COLOR_SLOTS)[number]))
      throw new OfficeServiceError('invalid_request', '品牌颜色槽位无效。');
    if (raw === undefined) continue;
    if (typeof raw !== 'string' || !/^#?[0-9a-fA-F]{6}$/.test(raw))
      throw new OfficeServiceError('invalid_request', '品牌颜色须是 #rrggbb。');
    colors[slot as keyof OfficeBrandColors] = `#${raw.replace(/^#/, '').toLowerCase()}`;
  }
  return colors;
}

function brandFonts(input: OfficeBrandFonts | undefined): OfficeBrandFonts {
  const fonts: OfficeBrandFonts = {};
  if (!input) return fonts;
  for (const [slot, raw] of Object.entries(input)) {
    if (!BRAND_FONT_SLOTS.includes(slot as (typeof BRAND_FONT_SLOTS)[number]))
      throw new OfficeServiceError('invalid_request', '品牌字体槽位无效。');
    if (raw === undefined) continue;
    if (typeof raw !== 'string' || !raw.trim() || raw.length > 64 || /["'<>\]]/.test(raw))
      throw new OfficeServiceError('invalid_request', '品牌字体名称无效。');
    fonts[slot as keyof OfficeBrandFonts] = raw.trim();
  }
  return fonts;
}

function parsedManifest(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new OfficeServiceError('unavailable', '已保存的模板清单无法读取。');
  }
}

function digestOf(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, canonicalize(record[key])])
  );
}

function stableJson(text: string): string | null {
  try {
    return JSON.stringify(canonicalize(JSON.parse(text) as unknown));
  } catch {
    return null;
  }
}

/** A shipped template states in its catalog copy whether new documents keep its structure. */
function declaredStructure(manifest: string | null): boolean | undefined {
  try {
    const catalog = (
      JSON.parse(manifest ?? 'null') as { catalog?: { preserveStructure?: unknown } }
    ).catalog;
    return typeof catalog?.preserveStructure === 'boolean' ? catalog.preserveStructure : undefined;
  } catch {
    return undefined;
  }
}

/** Keep a person's confirmed page purposes when a shipped file gains layout detail. */
function mergeBuiltinManifest(key: string, stored: string, fresh: string): string {
  try {
    const previous = JSON.parse(stored) as unknown;
    const next = JSON.parse(fresh) as unknown;
    if (!previous || typeof previous !== 'object' || Array.isArray(previous)) return fresh;
    if (!next || typeof next !== 'object' || Array.isArray(next)) return fresh;
    const merged = next as Record<string, unknown>;
    const oldPages = Array.isArray((previous as Record<string, unknown>)['pages'])
      ? ((previous as Record<string, unknown>)['pages'] as unknown[])
      : [];
    const filename = key.replace(/^builtin\.office\.template\./, '');
    const hadCatalogCopy = 'catalog' in previous;
    const nextPages = Array.isArray(merged['pages']) ? (merged['pages'] as unknown[]) : [];
    if (oldPages.length > 0 && oldPages.length === nextPages.length) {
      merged['pages'] = nextPages.map((page, index) => {
        const prior = oldPages[index];
        if (!page || typeof page !== 'object' || Array.isArray(page)) return page;
        if (!prior || typeof prior !== 'object' || Array.isArray(prior)) return page;
        const priorPage = prior as Record<string, unknown>;
        const purpose = priorPage['purpose'];
        if (typeof purpose !== 'string' || purpose.trim() === '') return page;
        const source = priorPage['purposeSource'];
        if (
          source === 'builtin' ||
          (source !== 'confirmed' &&
            isLegacyShippedPurpose(filename, hadCatalogCopy, index, purpose))
        )
          return page;
        return { ...page, purpose, purposeSource: 'confirmed' };
      });
    }
    return JSON.stringify(merged);
  } catch {
    return fresh;
  }
}

function originOf(row: TemplateRow, actor: DocumentActor): OfficeTemplateOrigin {
  if (row.projectId) return 'project';
  if (row.createdBy === OFFICE_TEMPLATE_ACTOR) return 'builtin';
  return row.tenantId === actor.tenantId ? 'personal' : 'enterprise';
}

type TemplateMutationRunner = (
  request: OfficeTemplateMutation,
  action: (repo: TemplateRepository, blobs: TemplateBlobPort) => Promise<unknown>
) => Promise<unknown>;

export class OfficeTemplateCatalog implements OfficeTemplatePort {
  private localLibrary?: (
    actor: DocumentActor
  ) => Promise<ReadonlyMap<string, { state: string; path: string }>>;

  bindLocalLibrary(view: NonNullable<OfficeTemplateCatalog['localLibrary']>) {
    this.localLibrary = view;
  }

  constructor(
    private readonly repo: TemplateRepository,
    private readonly blobs: TemplateBlobPort,
    private readonly visibleTenants: (actor: DocumentActor) => Promise<readonly string[]>,
    private readonly now: () => Date = () => new Date(),
    private readonly manifestOf?: (format: OfficeTemplateFormat, bytes: Uint8Array) => string,
    private readonly mutation?: TemplateMutationRunner,
    private readonly projectId?: string
  ) {}

  forProject(projectId: string): OfficeTemplateCatalog {
    return new OfficeTemplateCatalog(
      this.repo,
      this.blobs,
      this.visibleTenants,
      this.now,
      this.manifestOf,
      this.mutation,
      projectId
    );
  }

  private visibleInLibrary(actor: DocumentActor, row: TemplateRow): boolean {
    if (row.projectId !== this.projectId) return false;
    if (this.projectId) return row.tenantId === actor.tenantId;
    return (
      row.tenantId !== actor.tenantId ||
      row.createdBy === actor.userId ||
      row.createdBy === OFFICE_TEMPLATE_ACTOR
    );
  }

  private ownsTemplate(actor: DocumentActor, row: TemplateRow): boolean {
    return (
      row.tenantId === actor.tenantId &&
      row.projectId === this.projectId &&
      (Boolean(this.projectId) || row.createdBy === actor.userId)
    );
  }

  async mutate(
    request: OfficeTemplateMutation,
    action: (catalog: OfficeTemplatePort) => Promise<unknown>
  ): Promise<unknown> {
    if (!this.mutation) throw new OfficeServiceError('unavailable', '模板事务暂不可用。');
    return this.mutation(request, (repo, blobs) =>
      action(
        new OfficeTemplateCatalog(
          repo,
          blobs,
          this.visibleTenants,
          this.now,
          this.manifestOf,
          undefined,
          this.projectId
        )
      )
    );
  }

  async save(input: Parameters<OfficeTemplatePort['save']>[0]): Promise<OfficeTemplateSummary> {
    if (!KEY.test(input.key) || input.name.trim() === '' || input.bytes.byteLength === 0)
      throw new OfficeServiceError('invalid_request', '模板名称或文件无效。');
    const stamp = this.now().toISOString();
    const existing = await this.repo.byKey(input.actor.tenantId, input.key);
    const builtin = input.createdBy === OFFICE_TEMPLATE_ACTOR && !this.projectId;
    if (
      (this.projectId && input.key.startsWith('builtin.office.')) ||
      (existing &&
        !(builtin && existing.createdBy === OFFICE_TEMPLATE_ACTOR) &&
        !this.ownsTemplate(input.actor, existing))
    )
      throw new OfficeServiceError('permission_denied', '无权更新此模板。');
    const templateId = existing?.id ?? newEntityId();
    const revisionId = newEntityId();
    const stored = await this.blobs.put(
      input.actor.tenantId,
      input.createdBy ?? input.actor.userId,
      input.bytes,
      `${input.key}.${input.format}`
    );
    await this.blobs.retain({
      tenantId: input.actor.tenantId,
      referenceId: revisionId,
      artifactId: stored.artifactId,
      digest: stored.digest
    });
    const previous = existing ? await this.repo.revisions(templateId) : [];
    const row: TemplateRow = existing ?? {
      projectId: this.projectId,
      id: templateId,
      tenantId: input.actor.tenantId,
      key: input.key,
      name: input.name.trim(),
      format: input.format,
      kind: input.kind,
      status: 'active',
      tags: input.tags ?? [],
      latestRevisionId: null,
      createdBy: input.createdBy ?? input.actor.userId
    };
    if (!existing) await this.repo.insertTemplate(row, stamp);
    const revision: RevisionRow = {
      id: revisionId,
      tenantId: input.actor.tenantId,
      templateId,
      revisionNumber: previous.reduce((max, item) => Math.max(max, item.revisionNumber), 0) + 1,
      format: input.format,
      digest: stored.digest,
      byteSize: input.bytes.byteLength,
      createdAt: stamp,
      artifactId: stored.artifactId,
      manifestStatus: input.manifestStatus ?? 'pending',
      revoked: false,
      createdBy: input.createdBy ?? input.actor.userId,
      manifest: input.manifest ?? null
    };
    if (revision.manifest) {
      if (revision.manifest.length > 65_536)
        throw new OfficeServiceError('invalid_request', '模板清单超过可保存的长度。');
      try {
        JSON.parse(revision.manifest);
      } catch {
        throw new OfficeServiceError('invalid_request', '模板清单不是有效的 JSON。');
      }
    }
    await this.repo.insertRevision(revision, stamp);
    await this.repo.setLatest(templateId, revisionId, stamp);
    return this.summary(input.actor, { ...row, latestRevisionId: revisionId }, revision);
  }

  async list(
    actor: DocumentActor,
    filter: { format?: string; kind?: string; tag?: string; source?: string },
    revisions?: ReadonlyMap<string, string>
  ): Promise<OfficeTemplateSummary[]> {
    const local = this.localLibrary && !revisions ? await this.localLibrary(actor) : undefined;
    if (!this.projectId && !revisions) await this.materializeBuiltins(actor.tenantId);
    const tenants = this.projectId ? [actor.tenantId] : await this.visibleTenants(actor);
    const rows = await this.repo.templates(tenants);
    const summaries: OfficeTemplateSummary[] = [];
    for (const row of rows) {
      if (row.status !== 'active' || !this.visibleInLibrary(actor, row)) continue;
      const disk = local?.get(row.id);
      if (disk && disk.state !== 'available') continue;
      if (revisions && !revisions.has(row.id)) continue;
      const revision = await this.liveRevision(row, revisions?.get(row.id));
      if (!revision) continue;
      if (row.tenantId !== actor.tenantId && revision.manifestStatus !== 'confirmed') continue;
      const summary = this.summary(actor, row, revision);
      if (filter.format && summary.format !== filter.format) continue;
      if (filter.kind && summary.kind !== filter.kind) continue;
      if (filter.tag && !summary.tags?.includes(filter.tag)) continue;
      if (filter.source && summary.origin !== filter.source) continue;
      summaries.push(disk ? { ...summary, localPath: disk.path } : summary);
    }
    return summaries;
  }

  async resolve(
    actor: DocumentActor,
    ref: { templateId: string; revisionId?: string }
  ): ReturnType<OfficeTemplatePort['resolve']> {
    const disk =
      this.localLibrary && !ref.revisionId
        ? (await this.localLibrary(actor)).get(ref.templateId)
        : undefined;
    if (disk && disk.state !== 'available')
      throw new OfficeServiceError('not_found', '模板文件已移出本机目录。');
    const row = await this.repo.byId(ref.templateId);
    const tenants = await this.visibleTenants(actor);
    if (
      !row ||
      row.status !== 'active' ||
      !tenants.includes(row.tenantId) ||
      !this.visibleInLibrary(actor, row)
    )
      throw new OfficeServiceError('not_found', '模板不存在或已不可用。');
    const revision = await this.liveRevision(row, ref.revisionId);
    if (!revision) throw new OfficeServiceError('not_found', '模板修订不存在或已撤销。');
    if (row.tenantId !== actor.tenantId && revision.manifestStatus !== 'confirmed')
      throw new OfficeServiceError('permission_denied', '企业模板须确认后才能使用。');
    const bytes = await this.blobs.get(row.tenantId, revision.artifactId);
    if (digestOf(bytes) !== revision.digest)
      throw new OfficeServiceError('unavailable', '模板文件与修订摘要不一致。');
    const preserveStructure =
      row.createdBy === OFFICE_TEMPLATE_ACTOR ? declaredStructure(revision.manifest) : undefined;
    return {
      bytes,
      source: {
        templateId: row.id,
        revisionId: revision.id,
        digest: revision.digest,
        format: revision.format,
        kind: row.kind
      },
      revisionNumber: revision.revisionNumber,
      key: row.key,
      ...(preserveStructure === undefined ? {} : { preserveStructure })
    };
  }

  async recordUse(
    actor: DocumentActor,
    documentId: string,
    source: OfficeTemplateSource
  ): Promise<void> {
    await this.repo.upsertUse(
      {
        tenantId: actor.tenantId,
        ownerUserId: actor.userId,
        documentId,
        templateId: source.templateId,
        revisionId: source.revisionId,
        digest: source.digest,
        editingContract: source.editingContract
      },
      this.now().toISOString()
    );
  }

  async readUse(actor: DocumentActor, documentId: string): Promise<OfficeTemplateSource | null> {
    const row = await this.repo.readUse(actor.tenantId, actor.userId, documentId);
    if (!row) return null;
    const template = await this.repo.byId(row.templateId);
    if (!template) throw new OfficeServiceError('not_found', '文档使用的模板记录已不存在。');
    return {
      templateId: row.templateId,
      revisionId: row.revisionId,
      digest: row.digest,
      format: template.format,
      kind: template.kind,
      ...(row.editingContract ? { editingContract: row.editingContract } : {})
    };
  }

  async confirm(actor: DocumentActor, revisionId: string): Promise<void> {
    const revision = await this.repo.revisionById(actor.tenantId, revisionId);
    const row = revision && (await this.repo.byId(revision.templateId));
    if (
      !row ||
      !this.ownsTemplate(actor, row) ||
      !(await this.repo.confirm(actor.tenantId, revisionId))
    )
      throw new OfficeServiceError('not_found', '模板修订不存在。');
  }

  async confirmTemplate(
    actor: DocumentActor,
    revisionId: string,
    purposes: readonly { order: number; purpose: string }[]
  ): Promise<OfficeTemplateSummary> {
    const revision = await this.repo.revisionById(actor.tenantId, revisionId);
    const template = revision ? await this.repo.byId(revision.templateId) : null;
    if (
      !revision ||
      !template ||
      !this.visibleInLibrary(actor, template) ||
      revision.revoked ||
      template.status !== 'active'
    )
      throw new OfficeServiceError('not_found', '模板修订不存在。');
    if (!this.ownsTemplate(actor, template))
      throw new OfficeServiceError('permission_denied', '只能确认自己的模板。');
    if (revision.manifestStatus === 'confirmed')
      throw new OfficeServiceError('invalid_request', '用途已确认。');
    const parsed = revision.manifest ? parsedManifest(revision.manifest) : null;
    const pages =
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Array.isArray((parsed as { pages?: unknown }).pages)
        ? (parsed as { pages: Record<string, unknown>[] }).pages
        : [];
    if (pages.length === 0) {
      if (purposes.length > 0)
        throw new OfficeServiceError('invalid_request', '这份模板没有可确认的页面。');
      if (!(await this.repo.confirm(actor.tenantId, revisionId)))
        throw new OfficeServiceError('not_found', '模板修订不存在。');
      return this.summary(actor, template, { ...revision, manifestStatus: 'confirmed' });
    }
    const used = new Set<number>();
    const nextPages = pages.map((page) => {
      const order = Number(page['order']);
      const purpose = purposes.find((item) => item.order === order);
      const text = purpose?.purpose.trim() ?? '';
      if (!purpose || used.has(order) || text === '' || [...text].length > 40)
        throw new OfficeServiceError('invalid_request', '每一页都要填写用途。');
      used.add(order);
      return { ...page, purpose: text, purposeSource: 'confirmed' };
    });
    if (used.size !== purposes.length)
      throw new OfficeServiceError('invalid_request', '每一页都要填写用途。');
    const bytes = await this.blobs.get(template.tenantId, revision.artifactId);
    return this.save({
      actor,
      key: template.key,
      name: template.name,
      format: template.format,
      kind: template.kind,
      bytes,
      tags: template.tags,
      manifest: JSON.stringify({ ...(parsed as Record<string, unknown>), pages: nextPages }),
      manifestStatus: 'confirmed'
    });
  }

  async revoke(actor: DocumentActor, revisionId: string): Promise<void> {
    const revision = await this.repo.revisionById(actor.tenantId, revisionId);
    const template = revision ? await this.repo.byId(revision.templateId) : null;
    if (
      !revision ||
      !template ||
      !this.visibleInLibrary(actor, template) ||
      template.tenantId !== actor.tenantId
    )
      throw new OfficeServiceError('not_found', '模板修订不存在。');
    if (template.key.startsWith('builtin.office.'))
      throw new OfficeServiceError('invalid_request', '随插件提供的模板不能撤销。');
    if (!(await this.repo.revoke(actor.tenantId, revisionId)))
      throw new OfficeServiceError('not_found', '模板修订不存在。');
  }

  async saveBrand(input: Parameters<OfficeTemplatePort['saveBrand']>[0]): Promise<OfficeBrandKit> {
    if (!KEY.test(input.key) || input.name.trim() === '')
      throw new OfficeServiceError('invalid_request', '品牌名称无效。');
    const colors = brandColors(input.colors);
    const fonts = brandFonts(input.fonts);
    if (Object.keys(colors).length === 0 && Object.keys(fonts).length === 0 && !input.logo)
      throw new OfficeServiceError('invalid_request', '品牌套件至少要有颜色、字体或标志。');
    const stamp = this.now().toISOString();
    const existing = await this.repo.brandByKey(input.actor.tenantId, input.key);
    const id = existing?.id ?? newEntityId();
    let logoArtifactId = existing?.logoArtifactId ?? null;
    let logoDigest = existing?.logoDigest ?? null;
    if (input.logo) {
      if (input.logo.byteLength === 0)
        throw new OfficeServiceError('invalid_request', '品牌标志文件无效。');
      const stored = await this.blobs.put(
        input.actor.tenantId,
        input.createdBy ?? input.actor.userId,
        input.logo,
        `${input.key}.logo`
      );
      await this.blobs.retain({
        tenantId: input.actor.tenantId,
        referenceId: `brand:${id}`,
        artifactId: stored.artifactId,
        digest: stored.digest
      });
      logoArtifactId = stored.artifactId;
      logoDigest = stored.digest;
    }
    const row: BrandRow = {
      id,
      tenantId: input.actor.tenantId,
      key: input.key,
      name: input.name.trim(),
      status: 'active',
      colors,
      fonts,
      logoArtifactId,
      logoDigest,
      manifestStatus: input.manifestStatus ?? 'pending',
      revoked: false,
      createdBy: input.createdBy ?? input.actor.userId
    };
    await this.repo.upsertBrand(row, stamp);
    return this.brandView(input.actor, row);
  }

  async listBrands(actor: DocumentActor): Promise<OfficeBrandKit[]> {
    const tenants = await this.visibleTenants(actor);
    const rows = await this.repo.brands(tenants);
    return rows
      .filter((row) => row.status === 'active' && !row.revoked)
      .filter((row) => row.tenantId === actor.tenantId || row.manifestStatus === 'confirmed')
      .map((row) => this.brandView(actor, row));
  }

  async resolveBrand(
    actor: DocumentActor,
    brandId: string
  ): Promise<{ kit: OfficeBrandKit; logo?: Uint8Array }> {
    const row = await this.repo.brandById(brandId);
    const tenants = await this.visibleTenants(actor);
    if (!row || row.status !== 'active' || row.revoked || !tenants.includes(row.tenantId))
      throw new OfficeServiceError('not_found', '品牌套件不存在或已不可用。');
    if (row.tenantId !== actor.tenantId && row.manifestStatus !== 'confirmed')
      throw new OfficeServiceError('permission_denied', '企业品牌须确认后才能使用。');
    const logo =
      row.logoArtifactId !== null
        ? await this.blobs.get(row.tenantId, row.logoArtifactId)
        : undefined;
    if (logo && row.logoDigest && digestOf(logo) !== row.logoDigest)
      throw new OfficeServiceError('unavailable', '品牌标志与摘要不一致。');
    return { kit: this.brandView(actor, row), ...(logo ? { logo } : {}) };
  }

  async revokeBrand(actor: DocumentActor, brandId: string): Promise<void> {
    if (!(await this.repo.revokeBrand(actor.tenantId, brandId)))
      throw new OfficeServiceError('not_found', '品牌套件不存在。');
  }

  async confirmBrand(actor: DocumentActor, brandId: string): Promise<void> {
    if (!(await this.repo.confirmBrand(actor.tenantId, brandId)))
      throw new OfficeServiceError('not_found', '品牌套件不存在。');
  }

  async readDefaults(
    actor: DocumentActor
  ): Promise<{ themeId: string | null; brandId: string | null }> {
    return (
      (await this.repo.readDefaults(actor.tenantId, actor.userId)) ?? {
        themeId: null,
        brandId: null
      }
    );
  }

  async saveDefaults(
    actor: DocumentActor,
    input: { themeId?: string | null; brandId?: string | null }
  ): Promise<{ themeId: string | null; brandId: string | null }> {
    const current = await this.readDefaults(actor);
    const themeId = input.themeId === undefined ? current.themeId : input.themeId;
    const brandId = input.brandId === undefined ? current.brandId : input.brandId;
    if (themeId) await this.resolve(actor, { templateId: themeId });
    if (brandId) await this.resolveBrand(actor, brandId);
    await this.repo.writeDefaults(
      actor.tenantId,
      actor.userId,
      themeId,
      brandId,
      this.now().toISOString()
    );
    return { themeId, brandId };
  }

  async materializeBuiltins(tenantId: string): Promise<void> {
    const directory = new URL('themes/', kernelAssets);
    let names: string[];
    try {
      names = readdirSync(directory);
    } catch {
      names = [];
    }
    for (const name of names) {
      const match = /^(briefing|launch|defense|civic|studio|plain)\.(pptx|docx|xlsx)$/.exec(name);
      if (!match) continue;
      const themeId = match[1]!;
      const format = match[2] as OfficeTemplateFormat;
      const key = `builtin.office.theme.${themeId}.${format}`;
      const label = BUILTIN_THEME_NAMES[themeId] ?? themeId;
      const bytes = new Uint8Array(readFileSync(new URL(name, directory)));
      const existing = await this.repo.byKey(tenantId, key);
      if (
        existing?.createdBy === OFFICE_TEMPLATE_ACTOR &&
        existing.name === themeId &&
        label !== themeId
      )
        await this.repo.rename(tenantId, existing.id, label, this.now().toISOString());
      await this.refreshBuiltin({
        tenantId,
        key,
        name: label,
        format,
        kind: 'theme',
        bytes
      });
    }
    const content = new URL('templates/', kernelAssets);
    let contentNames: string[];
    try {
      contentNames = readdirSync(content);
    } catch {
      contentNames = [];
    }
    for (const name of contentNames) {
      const spec = BUILTIN_CONTENT[name];
      if (!spec) continue;
      const key = `builtin.office.template.${name}`;
      const bytes = new Uint8Array(readFileSync(new URL(name, content)));
      await this.refreshBuiltin({
        tenantId,
        key,
        name: spec.name,
        format: spec.format,
        kind: 'template',
        bytes
      });
    }
  }

  /** Write a new builtin revision when the shipped file or its manifest changed. */
  private async refreshBuiltin(input: {
    tenantId: string;
    key: string;
    name: string;
    format: OfficeTemplateFormat;
    kind: OfficeTemplateKind;
    bytes: Uint8Array;
  }): Promise<void> {
    const existing = await this.repo.byKey(input.tenantId, input.key);
    if (existing && existing.createdBy !== OFFICE_TEMPLATE_ACTOR) return;
    const current = existing ? await this.liveRevision(existing, undefined) : null;
    const sameBytes = current?.digest === digestOf(input.bytes);
    const manifest = this.builtinManifest(
      input.format,
      input.bytes,
      input.key,
      sameBytes ? current?.manifest : null
    );
    const merged =
      current?.manifest && manifest
        ? mergeBuiltinManifest(input.key, current.manifest, manifest)
        : manifest;
    const sameManifest =
      !manifest ||
      (current?.manifest != null &&
        merged != null &&
        stableJson(current.manifest) === stableJson(merged));
    if (existing && current && sameBytes && sameManifest) return;
    await this.save({
      actor: { tenantId: input.tenantId, userId: OFFICE_TEMPLATE_ACTOR },
      key: input.key,
      name: input.name,
      format: input.format,
      kind: input.kind,
      bytes: input.bytes,
      ...(merged ? { manifest: merged } : {}),
      manifestStatus: current?.manifestStatus ?? 'confirmed',
      createdBy: OFFICE_TEMPLATE_ACTOR
    });
  }

  private builtinManifest(
    format: OfficeTemplateFormat,
    bytes: Uint8Array,
    key: string,
    previous: string | null | undefined
  ): string | undefined {
    try {
      const manifest = this.manifestOf?.(format, bytes) ?? previous;
      const spec = BUILTIN_CONTENT[key.replace(/^builtin\.office\.template\./, '')];
      if (!spec) return manifest ?? undefined;
      const parsed = (manifest ? JSON.parse(manifest) : { format }) as {
        pages?: Array<Record<string, unknown>>;
      };
      const purposes = spec.pagePurposes;
      if (purposes && Array.isArray(parsed.pages) && parsed.pages.length === purposes.length)
        parsed.pages = parsed.pages.map((page, index) => ({
          ...page,
          purpose: purposes[index],
          purposeSource: 'builtin'
        }));
      return JSON.stringify({
        ...parsed,
        catalog: {
          name: spec.name,
          description: spec.description,
          tags: spec.tags,
          palette: spec.palette,
          // Shipped templates are blank forms: filling them may add paragraphs or table rows.
          preserveStructure: spec.fixedStructure === true
        }
      });
    } catch {
      return undefined;
    }
  }

  private async liveRevision(
    row: TemplateRow,
    revisionId: string | undefined
  ): Promise<RevisionRow | null> {
    if (revisionId) {
      const revision = await this.repo.revisionById(row.tenantId, revisionId);
      return revision?.templateId === row.id && !revision.revoked ? revision : null;
    }
    const revisions = await this.repo.revisions(row.id);
    const chosen =
      revisions.find((item) => item.id === row.latestRevisionId) ??
      [...revisions].reverse().find((item) => !item.revoked);
    if (!chosen || chosen.revoked) return null;
    return chosen;
  }

  private brandView(actor: DocumentActor, row: BrandRow): OfficeBrandKit {
    return {
      brandId: row.id,
      key: row.key,
      name: row.name,
      origin: row.tenantId === actor.tenantId ? 'personal' : 'enterprise',
      tenantId: row.tenantId,
      manifestStatus: row.manifestStatus,
      colors: row.colors,
      fonts: row.fonts,
      ...(row.logoDigest ? { logoDigest: row.logoDigest } : {})
    };
  }

  private summary(
    actor: DocumentActor,
    row: TemplateRow,
    revision: RevisionRow
  ): OfficeTemplateSummary {
    const manifest = revision.manifest ? parsedManifest(revision.manifest) : undefined;
    // Bind the shipped copy to its revision, including when resolving an older pin.
    const catalog =
      row.createdBy === OFFICE_TEMPLATE_ACTOR && row.kind === 'template'
        ? (manifest as { catalog?: BuiltinCatalogCopy } | undefined)?.catalog
        : undefined;
    return {
      templateId: row.id,
      revisionId: revision.id,
      digest: revision.digest,
      format: row.format,
      kind: row.kind,
      key: row.key,
      name: row.name,
      origin: originOf(row, actor),
      manifestStatus: revision.manifestStatus,
      revisionNumber: revision.revisionNumber,
      sizeBytes: revision.byteSize,
      ...(revision.createdAt ? { updatedAt: revision.createdAt } : {}),
      tenantId: row.tenantId,
      ...(row.tags.length ? { tags: row.tags } : {}),
      ...(catalog
        ? {
            name: catalog.name,
            description: catalog.description,
            tags: catalog.tags,
            palette: catalog.palette
          }
        : {}),
      ...(manifest === undefined ? {} : { manifest })
    };
  }
}

export class MemoryTemplateBlobs implements TemplateBlobPort {
  private readonly bytes = new Map<string, { digest: string; bytes: Uint8Array }>();
  private readonly pins = new Set<string>();

  async put(
    _tenantId: string,
    _createdBy: string,
    bytes: Uint8Array
  ): Promise<{ artifactId: string; digest: string }> {
    const digest = digestOf(bytes);
    const artifactId = `blob:${digest.slice(7)}`;
    this.bytes.set(artifactId, { digest, bytes: new Uint8Array(bytes) });
    return { artifactId, digest };
  }

  async get(_tenantId: string, artifactId: string): Promise<Uint8Array> {
    const found = this.bytes.get(artifactId);
    if (!found) throw new OfficeServiceError('not_found', '模板文件已不在附件存储中。');
    return found.bytes;
  }

  async retain(input: { referenceId: string; artifactId: string; digest: string }): Promise<void> {
    this.pins.add(`${input.referenceId}\u0000${input.artifactId}\u0000${input.digest}`);
  }

  async releaseUnretained(): Promise<void> {
    const pinned = new Set(
      [...this.pins].flatMap((pin) => {
        const [, artifactId, digest] = pin.split('\u0000');
        return [artifactId, digest];
      })
    );
    for (const [artifactId, item] of this.bytes)
      if (!pinned.has(artifactId) && !pinned.has(item.digest)) this.bytes.delete(artifactId);
  }
}

class MemoryTemplateRepository implements TemplateRepository {
  private readonly templateRows = new Map<string, TemplateRow>();
  private readonly revisionRows = new Map<string, RevisionRow>();
  private readonly uses = new Map<string, UseRow>();
  private readonly brandRows = new Map<string, BrandRow>();
  private readonly defaults = new Map<string, { themeId: string | null; brandId: string | null }>();

  clone(): MemoryTemplateRepository {
    const clone = new MemoryTemplateRepository();
    clone.replace(this);
    return clone;
  }
  replace(source: MemoryTemplateRepository): void {
    for (const key of ['templateRows', 'revisionRows', 'uses', 'brandRows', 'defaults'] as const) {
      const target = this[key] as Map<string, unknown>;
      target.clear();
      for (const [id, row] of source[key]) target.set(id, structuredClone(row));
    }
  }
  async byId(id: string): Promise<TemplateRow | null> {
    return this.templateRows.get(id) ?? null;
  }
  async byKey(tenantId: string, key: string): Promise<TemplateRow | null> {
    return (
      [...this.templateRows.values()].find((row) => row.tenantId === tenantId && row.key === key) ??
      null
    );
  }
  async insertTemplate(row: TemplateRow): Promise<void> {
    this.templateRows.set(row.id, { ...row });
  }
  async insertRevision(row: RevisionRow): Promise<void> {
    this.revisionRows.set(row.id, { ...row });
  }
  async setLatest(id: string, revisionId: string): Promise<void> {
    const row = this.templateRows.get(id);
    if (row) row.latestRevisionId = revisionId;
  }
  async templates(tenantIds: readonly string[]): Promise<TemplateRow[]> {
    return [...this.templateRows.values()].filter((row) => tenantIds.includes(row.tenantId));
  }
  async revisions(templateId: string): Promise<RevisionRow[]> {
    return [...this.revisionRows.values()]
      .filter((row) => row.templateId === templateId)
      .sort((a, b) => a.revisionNumber - b.revisionNumber);
  }
  async revisionById(tenantId: string, revisionId: string): Promise<RevisionRow | null> {
    const row = this.revisionRows.get(revisionId);
    return row && row.tenantId === tenantId ? row : null;
  }
  async revoke(tenantId: string, revisionId: string): Promise<boolean> {
    const row = this.revisionRows.get(revisionId);
    if (!row || row.tenantId !== tenantId) return false;
    row.revoked = true;
    return true;
  }
  async confirm(tenantId: string, revisionId: string): Promise<boolean> {
    const row = this.revisionRows.get(revisionId);
    if (!row || row.tenantId !== tenantId) return false;
    row.manifestStatus = 'confirmed';
    return true;
  }
  async upsertUse(row: UseRow): Promise<void> {
    this.uses.set(`${row.tenantId}\u0000${row.ownerUserId}\u0000${row.documentId}`, { ...row });
  }
  async readUse(tenantId: string, userId: string, documentId: string): Promise<UseRow | null> {
    return this.uses.get(`${tenantId}\u0000${userId}\u0000${documentId}`) ?? null;
  }
  async brandById(id: string): Promise<BrandRow | null> {
    return this.brandRows.get(id) ?? null;
  }
  async brandByKey(tenantId: string, key: string): Promise<BrandRow | null> {
    return (
      [...this.brandRows.values()].find((row) => row.tenantId === tenantId && row.key === key) ??
      null
    );
  }
  async upsertBrand(row: BrandRow): Promise<void> {
    this.brandRows.set(row.id, { ...row, colors: { ...row.colors }, fonts: { ...row.fonts } });
  }
  async brands(tenantIds: readonly string[]): Promise<BrandRow[]> {
    return [...this.brandRows.values()].filter((row) => tenantIds.includes(row.tenantId));
  }
  async revokeBrand(tenantId: string, id: string): Promise<boolean> {
    const row = this.brandRows.get(id);
    if (!row || row.tenantId !== tenantId) return false;
    row.revoked = true;
    return true;
  }
  async confirmBrand(tenantId: string, id: string): Promise<boolean> {
    const row = this.brandRows.get(id);
    if (!row || row.tenantId !== tenantId) return false;
    row.manifestStatus = 'confirmed';
    return true;
  }
  async readDefaults(
    tenantId: string,
    userId: string
  ): Promise<{ themeId: string | null; brandId: string | null } | null> {
    return this.defaults.get(`${tenantId}\u0000${userId}`) ?? null;
  }
  async writeDefaults(
    tenantId: string,
    userId: string,
    themeId: string | null,
    brandId: string | null,
    _now: string
  ): Promise<void> {
    this.defaults.set(`${tenantId}\u0000${userId}`, { themeId, brandId });
  }
  async rename(tenantId: string, id: string, name: string, _now: string): Promise<void> {
    const row = this.templateRows.get(id);
    if (row && row.tenantId === tenantId) row.name = name;
  }
}

export function memoryOfficeTemplateCatalog(
  input: {
    blobs?: TemplateBlobPort;
    visibleTenants?: (actor: DocumentActor) => Promise<readonly string[]>;
    now?: () => Date;
    manifestOf?: (format: OfficeTemplateFormat, bytes: Uint8Array) => string;
  } = {}
): OfficeTemplateCatalog {
  const repo = new MemoryTemplateRepository();
  const blobs = input.blobs ?? new MemoryTemplateBlobs();
  const receipts = new Map<string, { digest: string; result: unknown }>();
  let pending: Promise<unknown> = Promise.resolve();
  const mutate: TemplateMutationRunner = (request, action) => {
    const next = pending
      .catch(() => {})
      .then(async () => {
        await request.assertCommit();
        const id = JSON.stringify([request.actor.tenantId, request.actor.userId, request.key]);
        const prior = receipts.get(id);
        if (prior) {
          if (prior.digest !== request.digest)
            throw new OfficeServiceError('idempotency_conflict', '模板请求内容与原回执不同。');
          return structuredClone(prior.result);
        }
        const staged = repo.clone();
        const pins: Parameters<TemplateBlobPort['retain']>[0][] = [];
        const stagedBlobs: TemplateBlobPort = {
          ...blobs,
          put: (...args) => blobs.put(...args),
          get: (...args) => blobs.get(...args),
          retain: async (pin) => {
            pins.push(pin);
          },
          releaseUnretained: () => blobs.releaseUnretained()
        };
        const result = await action(staged, stagedBlobs);
        await request.assertCommit();
        for (const pin of pins) await blobs.retain(pin);
        await request.assertCommit();
        repo.replace(staged);
        receipts.set(id, { digest: request.digest, result: structuredClone(result) });
        return result;
      });
    pending = next;
    return next;
  };
  return new OfficeTemplateCatalog(
    repo,
    blobs,
    input.visibleTenants ?? (async (actor) => [actor.tenantId]),
    input.now,
    input.manifestOf,
    mutate
  );
}

/** A transaction working copy of the original template rows, never another authority.
 * Reads observe staged domain mutations; SQL effects remain one CAS-guarded batch. */
async function stageTemplateRepository(
  sql: SqlRunner,
  tenants: readonly string[]
): Promise<TemplateRepository> {
  const memory = new MemoryTemplateRepository();
  const marks = tenants.map(() => '?').join(',');
  const read = (table: string) =>
    sql.all(`SELECT * FROM ${table} WHERE tenant_id IN (${marks})`, tenants);
  for (const row of await read('office_templates')) await memory.insertTemplate(templateOf(row));
  for (const row of await read('office_template_revisions'))
    await memory.insertRevision(revisionOf(row));
  for (const row of await read('office_brand_kits')) await memory.upsertBrand(brandOf(row));
  for (const row of await read('office_template_uses'))
    await memory.upsertUse({
      tenantId: String(row['tenant_id']),
      ownerUserId: String(row['owner_user_id']),
      documentId: String(row['document_id']),
      templateId: String(row['template_id']),
      revisionId: String(row['revision_id']),
      digest: String(row['digest']),
      ...(row['editing_contract']
        ? { editingContract: JSON.parse(String(row['editing_contract'])) }
        : {})
    });
  for (const row of await read('office_user_defaults'))
    await memory.writeDefaults(
      String(row['tenant_id']),
      String(row['user_id']),
      row['theme_id'] ? String(row['theme_id']) : null,
      row['brand_id'] ? String(row['brand_id']) : null,
      ''
    );
  const writes = new Set<keyof TemplateRepository>([
    'insertTemplate',
    'insertRevision',
    'setLatest',
    'revoke',
    'confirm',
    'upsertUse',
    'upsertBrand',
    'revokeBrand',
    'confirmBrand',
    'writeDefaults',
    'rename'
  ]);
  const persisted = new SqlTemplateRepository(sql);
  return new Proxy(memory, {
    get(target, property) {
      const key = property as keyof TemplateRepository;
      const method = target[key];
      if (typeof method !== 'function') return method;
      return async (...args: unknown[]): Promise<unknown> => {
        const result: unknown = await Reflect.apply(method, target, args);
        if (writes.has(key)) await Reflect.apply(persisted[key], persisted, args);
        return result;
      };
    }
  });
}

interface SqlRunner {
  all(sql: string, params: readonly unknown[]): Promise<Record<string, unknown>[]>;
  run(sql: string, params: readonly unknown[]): Promise<void>;
}

const TEMPLATE_RECEIPTS_DDL = `CREATE TABLE office_template_receipts (
  tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, request_key TEXT NOT NULL,
  digest TEXT NOT NULL, result TEXT NOT NULL,
  PRIMARY KEY (tenant_id, owner_user_id, request_key))`;

const TEMPLATE_DDL = [
  `CREATE TABLE IF NOT EXISTS office_templates (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '', format TEXT NOT NULL, kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active', tags TEXT NOT NULL DEFAULT '[]',
    latest_revision_id TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE (tenant_id, key))`,
  `CREATE TABLE IF NOT EXISTS office_template_revisions (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, template_id TEXT NOT NULL, revision_number INTEGER NOT NULL,
    format TEXT NOT NULL, digest TEXT NOT NULL, byte_size INTEGER NOT NULL, artifact_id TEXT NOT NULL,
    manifest TEXT, manifest_digest TEXT, manifest_status TEXT NOT NULL, preview_pages INTEGER NOT NULL DEFAULT 0,
    revoked INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, created_at TEXT NOT NULL,
    UNIQUE (tenant_id, template_id, revision_number))`,
  `CREATE TABLE IF NOT EXISTS office_template_uses (
    tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, document_id TEXT NOT NULL,
    template_id TEXT NOT NULL, revision_id TEXT NOT NULL, digest TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, owner_user_id, document_id))`,
  `CREATE TABLE IF NOT EXISTS office_template_blobs (
    tenant_id TEXT NOT NULL, artifact_id TEXT NOT NULL, digest TEXT NOT NULL, bytes BLOB NOT NULL,
    PRIMARY KEY (tenant_id, artifact_id))`,
  `CREATE TABLE IF NOT EXISTS office_template_pins (
    tenant_id TEXT NOT NULL, reference_id TEXT NOT NULL, artifact_id TEXT NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY (tenant_id, reference_id))`
];

const BRAND_DDL = [
  `CREATE TABLE IF NOT EXISTS office_brand_kits (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active', colors TEXT NOT NULL DEFAULT '{}', fonts TEXT NOT NULL DEFAULT '{}',
    logo_artifact_id TEXT, logo_digest TEXT, manifest_status TEXT NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE (tenant_id, key))`
];

const DEFAULTS_DDL = [
  `CREATE TABLE IF NOT EXISTS office_user_defaults (
    tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, theme_id TEXT, brand_id TEXT, updated_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, user_id))`
];

function templateOf(row: Record<string, unknown>): TemplateRow {
  return {
    projectId: row['project_id'] ? String(row['project_id']) : undefined,
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    key: String(row['key']),
    name: String(row['name']),
    format: String(row['format']) as OfficeTemplateFormat,
    kind: String(row['kind']) as OfficeTemplateKind,
    status: String(row['status']),
    tags: JSON.parse(String(row['tags'] ?? '[]')) as string[],
    latestRevisionId: row['latest_revision_id'] ? String(row['latest_revision_id']) : null,
    createdBy: String(row['created_by'])
  };
}
function revisionOf(row: Record<string, unknown>): RevisionRow {
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    templateId: String(row['template_id']),
    revisionNumber: Number(row['revision_number']),
    format: String(row['format']) as OfficeTemplateFormat,
    digest: String(row['digest']),
    byteSize: Number(row['byte_size']),
    ...(typeof row['created_at'] === 'string' ? { createdAt: row['created_at'] } : {}),
    artifactId: String(row['artifact_id']),
    manifestStatus: String(row['manifest_status']) as 'pending' | 'confirmed',
    revoked: Number(row['revoked']) === 1,
    createdBy: String(row['created_by']),
    manifest: row['manifest'] ? String(row['manifest']) : null
  };
}

class SqlTemplateRepository implements TemplateRepository {
  constructor(private readonly sql: SqlRunner) {}
  async byId(id: string): Promise<TemplateRow | null> {
    const rows = await this.sql.all('SELECT * FROM office_templates WHERE id=?', [id]);
    return rows[0] ? templateOf(rows[0]) : null;
  }
  async byKey(tenantId: string, key: string): Promise<TemplateRow | null> {
    const rows = await this.sql.all('SELECT * FROM office_templates WHERE tenant_id=? AND key=?', [
      tenantId,
      key
    ]);
    return rows[0] ? templateOf(rows[0]) : null;
  }
  async insertTemplate(row: TemplateRow, now: string): Promise<void> {
    await this.sql.run(
      `INSERT INTO office_templates
        (id,tenant_id,key,name,description,format,kind,status,tags,latest_revision_id,created_by,created_at,updated_at,project_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        row.id,
        row.tenantId,
        row.key,
        row.name,
        '',
        row.format,
        row.kind,
        row.status,
        JSON.stringify(row.tags),
        row.latestRevisionId,
        row.createdBy,
        now,
        now,
        row.projectId ?? null
      ]
    );
  }
  async insertRevision(row: RevisionRow, now: string): Promise<void> {
    await this.sql.run(
      `INSERT INTO office_template_revisions
        (id,tenant_id,template_id,revision_number,format,digest,byte_size,artifact_id,manifest,manifest_digest,manifest_status,preview_pages,revoked,created_by,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        row.id,
        row.tenantId,
        row.templateId,
        row.revisionNumber,
        row.format,
        row.digest,
        row.byteSize,
        row.artifactId,
        row.manifest,
        row.manifest ? digestOf(Buffer.from(row.manifest)) : null,
        row.manifestStatus,
        0,
        row.revoked ? 1 : 0,
        row.createdBy,
        now
      ]
    );
  }
  async setLatest(id: string, revisionId: string, now: string): Promise<void> {
    await this.sql.run(
      'UPDATE office_templates SET latest_revision_id=?, updated_at=? WHERE id=?',
      [revisionId, now, id]
    );
  }
  async templates(tenantIds: readonly string[]): Promise<TemplateRow[]> {
    if (tenantIds.length === 0) return [];
    const marks = tenantIds.map(() => '?').join(',');
    const rows = await this.sql.all(
      `SELECT * FROM office_templates WHERE tenant_id IN (${marks})`,
      tenantIds
    );
    return rows.map(templateOf);
  }
  async revisions(templateId: string): Promise<RevisionRow[]> {
    const rows = await this.sql.all(
      'SELECT * FROM office_template_revisions WHERE template_id=? ORDER BY revision_number',
      [templateId]
    );
    return rows.map(revisionOf);
  }
  async revisionById(tenantId: string, revisionId: string): Promise<RevisionRow | null> {
    const rows = await this.sql.all(
      'SELECT * FROM office_template_revisions WHERE tenant_id=? AND id=?',
      [tenantId, revisionId]
    );
    return rows[0] ? revisionOf(rows[0]) : null;
  }
  async revoke(tenantId: string, revisionId: string): Promise<boolean> {
    const before = await this.sql.all(
      'SELECT id FROM office_template_revisions WHERE tenant_id=? AND id=? AND revoked=0',
      [tenantId, revisionId]
    );
    if (!before[0]) return false;
    await this.sql.run(
      'UPDATE office_template_revisions SET revoked=1 WHERE tenant_id=? AND id=?',
      [tenantId, revisionId]
    );
    return true;
  }
  async confirm(tenantId: string, revisionId: string): Promise<boolean> {
    const before = await this.sql.all(
      'SELECT id FROM office_template_revisions WHERE tenant_id=? AND id=?',
      [tenantId, revisionId]
    );
    if (!before[0]) return false;
    await this.sql.run(
      `UPDATE office_template_revisions SET manifest_status='confirmed' WHERE tenant_id=? AND id=?`,
      [tenantId, revisionId]
    );
    return true;
  }
  async upsertUse(row: UseRow, now: string): Promise<void> {
    await this.sql.run(
      `INSERT INTO office_template_uses
        (tenant_id,owner_user_id,document_id,template_id,revision_id,digest,created_at,editing_contract)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT (tenant_id, owner_user_id, document_id) DO UPDATE SET
        template_id=excluded.template_id, revision_id=excluded.revision_id, digest=excluded.digest, editing_contract=excluded.editing_contract`,
      [
        row.tenantId,
        row.ownerUserId,
        row.documentId,
        row.templateId,
        row.revisionId,
        row.digest,
        now,
        row.editingContract ? JSON.stringify(row.editingContract) : null
      ]
    );
  }
  async readUse(tenantId: string, userId: string, documentId: string): Promise<UseRow | null> {
    const rows = await this.sql.all(
      'SELECT * FROM office_template_uses WHERE tenant_id=? AND owner_user_id=? AND document_id=?',
      [tenantId, userId, documentId]
    );
    const row = rows[0];
    if (!row) return null;
    return {
      tenantId: String(row['tenant_id']),
      ownerUserId: String(row['owner_user_id']),
      documentId: String(row['document_id']),
      templateId: String(row['template_id']),
      revisionId: String(row['revision_id']),
      digest: String(row['digest']),
      ...(row['editing_contract']
        ? { editingContract: JSON.parse(String(row['editing_contract'])) }
        : {})
    };
  }
  async brandById(id: string): Promise<BrandRow | null> {
    const rows = await this.sql.all('SELECT * FROM office_brand_kits WHERE id=?', [id]);
    return rows[0] ? brandOf(rows[0]) : null;
  }
  async brandByKey(tenantId: string, key: string): Promise<BrandRow | null> {
    const rows = await this.sql.all('SELECT * FROM office_brand_kits WHERE tenant_id=? AND key=?', [
      tenantId,
      key
    ]);
    return rows[0] ? brandOf(rows[0]) : null;
  }
  async upsertBrand(row: BrandRow, now: string): Promise<void> {
    await this.sql.run(
      `INSERT INTO office_brand_kits
        (id,tenant_id,key,name,status,colors,fonts,logo_artifact_id,logo_digest,manifest_status,revoked,created_by,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (tenant_id, key) DO UPDATE SET
        name=excluded.name, status=excluded.status, colors=excluded.colors, fonts=excluded.fonts,
        logo_artifact_id=excluded.logo_artifact_id, logo_digest=excluded.logo_digest,
        manifest_status=excluded.manifest_status, revoked=0, updated_at=excluded.updated_at`,
      [
        row.id,
        row.tenantId,
        row.key,
        row.name,
        row.status,
        JSON.stringify(row.colors),
        JSON.stringify(row.fonts),
        row.logoArtifactId,
        row.logoDigest,
        row.manifestStatus,
        row.revoked ? 1 : 0,
        row.createdBy,
        now,
        now
      ]
    );
  }
  async brands(tenantIds: readonly string[]): Promise<BrandRow[]> {
    if (tenantIds.length === 0) return [];
    const marks = tenantIds.map(() => '?').join(',');
    const rows = await this.sql.all(
      `SELECT * FROM office_brand_kits WHERE tenant_id IN (${marks})`,
      tenantIds
    );
    return rows.map(brandOf);
  }
  async revokeBrand(tenantId: string, id: string): Promise<boolean> {
    const before = await this.sql.all(
      'SELECT id FROM office_brand_kits WHERE tenant_id=? AND id=? AND revoked=0',
      [tenantId, id]
    );
    if (!before[0]) return false;
    await this.sql.run('UPDATE office_brand_kits SET revoked=1 WHERE tenant_id=? AND id=?', [
      tenantId,
      id
    ]);
    return true;
  }
  async confirmBrand(tenantId: string, id: string): Promise<boolean> {
    const before = await this.sql.all(
      'SELECT id FROM office_brand_kits WHERE tenant_id=? AND id=?',
      [tenantId, id]
    );
    if (!before[0]) return false;
    await this.sql.run(
      `UPDATE office_brand_kits SET manifest_status='confirmed' WHERE tenant_id=? AND id=?`,
      [tenantId, id]
    );
    return true;
  }
  async readDefaults(
    tenantId: string,
    userId: string
  ): Promise<{ themeId: string | null; brandId: string | null } | null> {
    const rows = await this.sql.all(
      'SELECT theme_id, brand_id FROM office_user_defaults WHERE tenant_id=? AND user_id=?',
      [tenantId, userId]
    );
    const row = rows[0];
    if (!row) return null;
    return {
      themeId: row['theme_id'] ? String(row['theme_id']) : null,
      brandId: row['brand_id'] ? String(row['brand_id']) : null
    };
  }
  async writeDefaults(
    tenantId: string,
    userId: string,
    themeId: string | null,
    brandId: string | null,
    now: string
  ): Promise<void> {
    await this.sql.run(
      `INSERT INTO office_user_defaults (tenant_id, user_id, theme_id, brand_id, updated_at)
       VALUES (?,?,?,?,?)
       ON CONFLICT (tenant_id, user_id) DO UPDATE SET
        theme_id=excluded.theme_id, brand_id=excluded.brand_id, updated_at=excluded.updated_at`,
      [tenantId, userId, themeId, brandId, now]
    );
  }
  async rename(tenantId: string, id: string, name: string, now: string): Promise<void> {
    await this.sql.run(
      'UPDATE office_templates SET name=?, updated_at=? WHERE tenant_id=? AND id=?',
      [name, now, tenantId, id]
    );
  }
}

function brandOf(row: Record<string, unknown>): BrandRow {
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    key: String(row['key']),
    name: String(row['name']),
    status: String(row['status']),
    colors: JSON.parse(String(row['colors'] ?? '{}')) as OfficeBrandColors,
    fonts: JSON.parse(String(row['fonts'] ?? '{}')) as OfficeBrandFonts,
    logoArtifactId: row['logo_artifact_id'] ? String(row['logo_artifact_id']) : null,
    logoDigest: row['logo_digest'] ? String(row['logo_digest']) : null,
    manifestStatus: String(row['manifest_status']) as 'pending' | 'confirmed',
    revoked: Number(row['revoked']) === 1,
    createdBy: String(row['created_by'])
  };
}

function pgSql(sql: string): string {
  let index = 0;
  return sql.replaceAll('?', () => `$${++index}`);
}

export function artifactTemplateBlobs(artifacts: {
  findLiveByDigest(
    tenantId: string,
    digest: string
  ): Promise<{ id: string; digest: string | null } | null>;
  put(input: {
    tenantId: string;
    name: string;
    mediaType: string;
    content: AsyncIterable<Uint8Array>;
    createdBy: string;
    idempotencyKey?: string;
    expectedDigest?: string;
  }): Promise<{ record: { id: string; digest: string | null } }>;
  open(tenantId: string, id: string): Promise<{ stream: AsyncIterable<Uint8Array> }>;
}): TemplateBlobPort {
  return {
    async put(tenantId, createdBy, bytes, name) {
      const digest = digestOf(bytes);
      const existing = await artifacts.findLiveByDigest(tenantId, digest);
      if (existing?.digest === digest) return { artifactId: existing.id, digest };
      const saved = await artifacts.put({
        tenantId,
        name,
        mediaType: 'application/octet-stream',
        content: (async function* () {
          yield bytes;
        })(),
        createdBy,
        idempotencyKey: digest,
        expectedDigest: digest
      });
      if (!saved.record.digest)
        throw new OfficeServiceError('unavailable', '附件存储没有返回摘要。');
      return { artifactId: saved.record.id, digest: saved.record.digest };
    },
    async get(tenantId, artifactId) {
      const opened = await artifacts.open(tenantId, artifactId);
      const chunks: Uint8Array[] = [];
      for await (const chunk of opened.stream) chunks.push(chunk);
      const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return bytes;
    },
    async retain() {
      // The revision row is the pin. Artifact collection asks officeTemplateBytesRetained.
    },
    async releaseUnretained() {}
  };
}

const sqliteBlobOwners = new WeakMap<TemplateBlobPort, Pick<SqliteDatabase, 'query'>>();
export function sqliteTemplateBlobs(
  db: Pick<SqliteDatabase, 'query'>,
  files?: Pick<import('@keeco/storage').ObjectStore, 'get' | 'put'>
): TemplateBlobPort {
  const diskKey = (tenantId: string, artifactId: string) => {
    if (!/^blob:[a-f0-9]{64}$/.test(artifactId))
      throw new OfficeServiceError('not_found', '模板文件地址无效。');
    return `${digestOf(Buffer.from(tenantId)).slice(7)}/${artifactId.slice(5)}`;
  };
  const port: TemplateBlobPort = {
    async put(tenantId, _createdBy, bytes) {
      const digest = digestOf(bytes);
      const artifactId = `blob:${digest.slice(7)}`;
      if (files) await files.put(diskKey(tenantId, artifactId), Buffer.from(bytes));
      else
        await db.query(
          `INSERT INTO office_template_blobs (tenant_id, artifact_id, digest, bytes) VALUES (?,?,?,?)
         ON CONFLICT (tenant_id, artifact_id) DO UPDATE SET digest=excluded.digest, bytes=excluded.bytes`,
          [tenantId, artifactId, digest, bytes]
        );
      return { artifactId, digest };
    },
    async get(tenantId, artifactId) {
      const key = files && diskKey(tenantId, artifactId);
      const disk = key && (await files?.get(key));
      if (disk) return disk;
      const row = (
        await db.query(
          'SELECT bytes FROM office_template_blobs WHERE tenant_id=? AND artifact_id=?',
          [tenantId, artifactId]
        )
      ).rows[0];
      const bytes = row?.['bytes'];
      if (bytes instanceof Uint8Array) {
        if (key && digestOf(bytes).slice(7) === artifactId.slice(5))
          await files?.put(key, Buffer.from(bytes));
        return bytes;
      }
      throw new OfficeServiceError('not_found', '模板文件已不在附件存储中。');
    },
    async retain(input) {
      await db.query(
        `INSERT INTO office_template_pins (tenant_id, reference_id, artifact_id, digest) VALUES (?,?,?,?)
         ON CONFLICT (tenant_id, reference_id) DO UPDATE SET artifact_id=excluded.artifact_id, digest=excluded.digest`,
        [input.tenantId, input.referenceId, input.artifactId, input.digest]
      );
    },
    async releaseUnretained() {
      await db.query(
        `DELETE FROM office_template_blobs WHERE NOT EXISTS (
          SELECT 1 FROM office_template_pins
          WHERE office_template_pins.tenant_id=office_template_blobs.tenant_id
            AND (office_template_pins.artifact_id=office_template_blobs.artifact_id
              OR office_template_pins.digest=office_template_blobs.digest))`
      );
    }
  };
  sqliteBlobOwners.set(port, db);
  return port;
}

export async function sqliteOfficeTemplateCatalog(
  db: SqliteDatabase,
  blobs: TemplateBlobPort,
  visibleTenants?: (actor: DocumentActor) => Promise<readonly string[]>,
  manifestOf?: (format: OfficeTemplateFormat, bytes: Uint8Array) => string
): Promise<OfficeTemplateCatalog> {
  let current = 0;
  try {
    current = Number(
      (
        await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
          'office-templates'
        ])
      ).rows[0]?.['version'] ?? 0
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (!message.includes('no such table')) throw error;
  }
  const steps = [
    { version: 1, statements: TEMPLATE_DDL.map((sql) => ({ sql })) },
    { version: 2, statements: BRAND_DDL.map((sql) => ({ sql })) },
    { version: 3, statements: DEFAULTS_DDL.map((sql) => ({ sql })) },
    { version: 4, statements: [{ sql: TEMPLATE_RECEIPTS_DDL }] },
    {
      version: 5,
      statements: [{ sql: 'ALTER TABLE office_template_uses ADD COLUMN editing_contract TEXT' }]
    },
    { version: 6, statements: [{ sql: 'ALTER TABLE office_templates ADD COLUMN project_id TEXT' }] }
  ];
  for (const step of steps) {
    if (step.version >= current)
      await db.migrate('office-templates', step.version, step.statements);
  }
  const sql: SqlRunner = {
    all: async (text, params) =>
      (await db.query(text, params as never[])).rows as Record<string, unknown>[],
    run: async (text, params) => {
      await db.query(text, params as never[]);
    }
  };
  return new OfficeTemplateCatalog(
    new SqlTemplateRepository(sql),
    blobs,
    visibleTenants ?? (async (actor) => [actor.tenantId]),
    undefined,
    manifestOf,
    (request, action) =>
      db.coordinate(`office-template-mutation:${request.actor.tenantId}`, async () => {
        await request.assertCommit();
        const params = [request.actor.tenantId, request.actor.userId, request.key];
        const prior = (
          await db.query(
            'SELECT digest,result FROM office_template_receipts WHERE tenant_id=? AND owner_user_id=? AND request_key=?',
            params
          )
        ).rows[0];
        if (prior) {
          if (prior.digest !== request.digest)
            throw new OfficeServiceError('idempotency_conflict', '模板请求内容与原回执不同。');
          return JSON.parse(String(prior.result)) as unknown;
        }
        const statements: SqliteStatement[] = [];
        const guards: SqliteStatement[] = [];
        const stagedSql: SqlRunner = {
          all: async (text, values) => {
            const rows = await sql.all(text, values);
            guards.push({
              sql: `SELECT 1 FROM (SELECT count(*) AS count FROM (${text})) WHERE count=?`,
              params: [...values, rows.length] as never[],
              expectRows: 1
            });
            for (const row of rows) {
              const keys = Object.keys(row);
              guards.push({
                sql: `SELECT 1 FROM (${text}) WHERE ${keys.map((key) => `"${key}" IS ?`).join(' AND ')}`,
                params: [...values, ...keys.map((key) => row[key])] as never[],
                expectRows: 1
              });
            }
            return rows;
          },
          run: async (text, values) => {
            statements.push({ sql: text, params: values as never[] });
          }
        };
        if (sqliteBlobOwners.get(blobs) !== db)
          throw new OfficeServiceError('unavailable', '模板附件事务未接通。');
        const stagedBytes = new Map<string, Uint8Array>();
        const stagedBlobs = sqliteTemplateBlobs({
          query: async (text: string, values: readonly unknown[] = []) => {
            if (text.startsWith('SELECT bytes FROM office_template_blobs')) {
              const pending = stagedBytes.get(JSON.stringify(values));
              if (pending) return { rows: [{ bytes: pending }], changes: 0 };
            }
            if (text.trimStart().startsWith('SELECT'))
              return {
                rows: (await stagedSql.all(text, values)) as Record<string, SqliteValue>[],
                changes: 0
              };
            if (
              text.includes('INSERT INTO office_template_blobs') &&
              values[3] instanceof Uint8Array
            )
              stagedBytes.set(JSON.stringify(values.slice(0, 2)), values[3]);
            await stagedSql.run(text, values);
            return { rows: [], changes: 0 };
          }
        });
        // Immutable content-addressed bytes are internal preparation. Only the final
        // catalog rows and pins publish a usable template. Keep the owner byte-budget
        // path instead of placing every shipped package inside one IPC request.
        stagedBlobs.put = (...args) => blobs.put(...args);
        stagedBlobs.get = (...args) => blobs.get(...args);
        const tenants = [
          ...new Set([
            request.actor.tenantId,
            ...(await (visibleTenants ?? (async (actor: DocumentActor) => [actor.tenantId]))(
              request.actor
            ))
          ])
        ];
        const stagedRepo = await stageTemplateRepository(stagedSql, tenants);
        const result = await action(stagedRepo, stagedBlobs);
        await request.assertCommit();
        await db.transaction([
          ...guards,
          ...statements,
          {
            sql: 'INSERT INTO office_template_receipts(tenant_id,owner_user_id,request_key,digest,result) VALUES(?,?,?,?,?)',
            params: [...params, request.digest, JSON.stringify(result)]
          }
        ]);
        return result;
      })
  );
}

export type TemplateSqlQuery = (
  sql: string,
  params: readonly unknown[]
) => Promise<Record<string, unknown>[]>;
export type TemplatePgTransaction = <T>(
  action: (query: TemplateSqlQuery) => Promise<T>
) => Promise<T>;
export function pgOfficeTemplateCatalog(
  query: TemplateSqlQuery,
  blobs: TemplateBlobPort,
  visibleTenants: (actor: DocumentActor) => Promise<readonly string[]>,
  manifestOf?: (format: OfficeTemplateFormat, bytes: Uint8Array) => string,
  transaction?: TemplatePgTransaction
): OfficeTemplateCatalog {
  const runner = (execute: TemplateSqlQuery): SqlRunner => ({
    all: (text, params) => execute(pgSql(text), params),
    run: async (text, params) => {
      await execute(pgSql(text), params);
    }
  });
  return new OfficeTemplateCatalog(
    new SqlTemplateRepository(runner(query)),
    blobs,
    visibleTenants,
    undefined,
    manifestOf,
    async (request, action) => {
      if (!transaction) throw new OfficeServiceError('unavailable', '模板事务暂不可用。');
      return transaction(async (execute) => {
        await execute('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          `office-templates:${request.actor.tenantId}`
        ]);
        await request.assertCommit();
        const params = [request.actor.tenantId, request.actor.userId, request.key];
        const prior = (
          await execute(
            'SELECT digest,result FROM office_template_receipts WHERE tenant_id=$1 AND owner_user_id=$2 AND request_key=$3',
            params
          )
        )[0];
        if (prior) {
          if (prior.digest !== request.digest)
            throw new OfficeServiceError('idempotency_conflict', '模板请求内容与原回执不同。');
          return JSON.parse(String(prior.result)) as unknown;
        }
        const result = await action(new SqlTemplateRepository(runner(execute)), blobs);
        await request.assertCommit();
        await execute(
          'INSERT INTO office_template_receipts(tenant_id,owner_user_id,request_key,digest,result) VALUES($1,$2,$3,$4,$5)',
          [...params, request.digest, JSON.stringify(result)]
        );
        return result;
      });
    }
  );
}

export function membershipVisibleTenants(
  query: (sql: string, params: readonly unknown[]) => Promise<Record<string, unknown>[]>,
  dialect: 'pg' | 'sqlite' = 'pg'
): (actor: DocumentActor) => Promise<readonly string[]> {
  const text = `SELECT m2.tenant_id AS tenant_id
    FROM identity_account_memberships m1
    JOIN identity_account_memberships m2 ON m2.account_id = m1.account_id AND m2.status = 'linked'
    WHERE m1.user_id = ? AND m1.status = 'linked'`;
  return async (actor) => {
    try {
      const rows = await query(dialect === 'pg' ? pgSql(text) : text, [actor.userId]);
      const ids = rows.map((row) => String(row['tenant_id'])).filter((id) => id !== '');
      return ids.length > 0 ? ids : [actor.tenantId];
    } catch (error) {
      const code = typeof error === 'object' && error && 'code' in error ? String(error.code) : '';
      const message = error instanceof Error ? error.message : '';
      if (code === '42P01' || message.includes('no such table')) return [actor.tenantId];
      throw error;
    }
  };
}

/** True while a template revision still names these bytes. */
export async function officeTemplateBytesRetained(
  query: (sql: string, params: readonly unknown[]) => Promise<Record<string, unknown>[]>,
  fact: { artifactId: string; digest: string | null },
  dialect: 'pg' | 'sqlite' = 'pg'
): Promise<boolean> {
  const revisionText =
    'SELECT 1 FROM office_template_revisions WHERE artifact_id=? OR digest=? LIMIT 1';
  const brandText =
    'SELECT 1 FROM office_brand_kits WHERE logo_artifact_id=? OR logo_digest=? LIMIT 1';
  const sql = (text: string) => (dialect === 'pg' ? pgSql(text) : text);
  try {
    const revisions = await query(sql(revisionText), [fact.artifactId, fact.digest]);
    if (revisions.length > 0) return true;
  } catch {
    return false;
  }
  try {
    const brands = await query(sql(brandText), [fact.artifactId, fact.digest]);
    return brands.length > 0;
  } catch {
    return false;
  }
}

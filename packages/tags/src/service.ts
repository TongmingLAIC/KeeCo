import { localizedText, assetI18nSchema } from '@keeco/contracts';
import type {
  CreateCommand,
  ListQuery,
  ListResult,
  SortKey,
  SortOrder,
  TagStore,
  TagUsageReader,
  TagsActor,
  TagsAuditWriter,
  TagsPermissionPort,
  TagsPermissionQuery,
  TagsTransactor,
  UpdateCommand
} from './ports.js';
import { PERMISSION_PLATFORM_CATALOG_MANAGE, PERMISSION_WORKSPACE_ACCESS } from './ports.js';
import { TAG_STATUSES, TAG_TYPES, TagsError, type Tag } from './types.js';

/**
 * Global tag use cases, ported from the legacy `tags/service/service.go`,
 * with the permission re-verification and transactional audit this migration
 * requires. List requires an authenticated tenant principal holding
 * workspace.access; mutations require platform.catalog.manage and are
 * re-verified here, not only in transport.
 */

const DEFAULT_PAGE_SIZE = 10;
const MAXIMUM_PAGE_SIZE = 100;
const HEX_COLOR_PATTERN = /^#[0-9A-Fa-f]{6}$/;

export interface TagsServiceDeps {
  store: TagStore | null;
  audit: TagsAuditWriter | null;
  transactor: TagsTransactor | null;
  permission: TagsPermissionPort | null;
  /** null = usage counts report as unavailable, never as fake zeros. */
  usage: TagUsageReader | null;
  now?: () => Date;
}

export class TagsService {
  private readonly store: TagStore | null;
  private readonly audit: TagsAuditWriter | null;
  private readonly transactor: TagsTransactor | null;
  private readonly permission: TagsPermissionPort | null;
  private readonly usage: TagUsageReader | null;
  private readonly now: () => Date;
  private closedFlag = false;
  /** In-flight admitted calls; drains to 0 before dispose completes. */
  private active = 0;
  private readonly idle: Array<() => void> = [];

  constructor(deps: TagsServiceDeps) {
    this.store = deps.store;
    this.audit = deps.audit;
    this.transactor = deps.transactor;
    this.permission = deps.permission;
    this.usage = deps.usage;
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Stop accepting work (plugin dispose). Calls that already passed their
   * guard are still tracked and converge normally; drain() resolves only
   * once the last of them has settled. The injected store/pool stays with
   * its owner.
   */
  close(): void {
    this.closedFlag = true;
  }

  /**
   * Wait until every call admitted before close() has settled. The plugin's
   * dispose awaits this, so "plugin disposed" implies "owned writes are no
   * longer in flight" — the pool's owner can then close it safely.
   */
  async drain(): Promise<void> {
    if (this.active === 0) return;
    await new Promise<void>((resolve) => {
      this.idle.push(resolve);
    });
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  private assertOpen(): void {
    if (this.closedFlag) {
      throw new TagsError('unavailable', 'tags_unavailable', 'Tags service has been shut down.');
    }
  }

  /**
   * Track one admitted call so drain() can observe its convergence.
   * assertOpen() and the counter bump run in the same synchronous stretch —
   * close() can never interleave between the guard and the admission.
   */
  private async track<T>(work: () => Promise<T>): Promise<T> {
    this.active += 1;
    try {
      return await work();
    } finally {
      this.active -= 1;
      if (this.active === 0) {
        const waiters = this.idle.splice(0);
        for (const resolve of waiters) resolve();
      }
    }
  }

  /** Router-level permission check consumed by the HTTP registrar. */
  async authorize(actor: TagsActor, permission: string): Promise<void> {
    if (actor.userId.trim() === '') {
      throw new TagsError(
        'unauthenticated',
        'authentication_required',
        'Authentication is required.'
      );
    }
    if (permission === PERMISSION_WORKSPACE_ACCESS && actor.tenantId.trim() === '') {
      throw new TagsError(
        'unauthenticated',
        'tenant_context_required',
        'Tenant context is required.'
      );
    }
    if (!this.permission) {
      throw new TagsError(
        'unavailable',
        'tags_permission_unavailable',
        'Tags permission authority is unavailable.'
      );
    }
    const query: TagsPermissionQuery = {
      tenantId: actor.tenantId.trim(),
      userId: actor.userId.trim(),
      permission
    };
    // A throwing port is a dependency failure: unavailable, never allow and
    // never a raw internals leak.
    let decision: 'allow' | 'deny';
    try {
      decision = await this.permission.authorize(query);
    } catch {
      throw new TagsError(
        'unavailable',
        'tags_permission_unavailable',
        'Tags permission authority is unavailable.'
      );
    }
    if (decision !== 'allow') {
      throw new TagsError(
        'forbidden',
        'platform_catalog_permission_required',
        'Permission to manage the platform catalog is required.'
      );
    }
  }

  async list(actor: TagsActor, query: ListQuery): Promise<ListResult> {
    this.assertOpen();
    return this.track(async () => {
      await this.authorize(actor, PERMISSION_WORKSPACE_ACCESS);
      this.requireStore();
      const clean = normalizeListQuery(query);
      const result = await this.store!.list(clean);
      if (result.items.length === 0) return result;
      if (!this.usage) {
        // No reader wired. A store that computed honest counts itself (the
        // PostgreSQL join) already discloses its own unavailable sources; only
        // a store without any usage knowledge gets the fully-unavailable marker.
        if (result.usageUnavailable !== undefined) return result;
        return { total: result.total, items: result.items, usageUnavailable: ['models', 'agents'] };
      }
      // One aggregate read for the whole page — never per-tag scans.
      const snapshot = await this.usage.usageByIds(result.items.map((tag) => tag.id));
      if (snapshot.unavailable.length === 0) {
        return {
          total: result.total,
          items: result.items.map((tag) => ({
            ...tag,
            usageCount: snapshot.counts.get(tag.id) ?? 0
          }))
        };
      }
      return {
        total: result.total,
        items: result.items.map((tag) => ({
          ...tag,
          usageCount: snapshot.counts.get(tag.id) ?? 0
        })),
        usageUnavailable: snapshot.unavailable
      };
    });
  }

  /** Legacy Reader surface: active-only, normalized, deduplicated. */
  async listByIds(labels: readonly string[]): Promise<Tag[]> {
    this.assertOpen();
    return this.track(async () => {
      this.requireStore();
      const keys = normalizeTagIds(labels);
      if (keys.length === 0) return [];
      return this.store!.listByIds(keys);
    });
  }

  async create(actor: TagsActor, command: CreateCommand): Promise<Tag> {
    this.assertOpen();
    return this.track(async () => {
      await this.authorize(actor, PERMISSION_PLATFORM_CATALOG_MANAGE);
      this.requireMutationConfigured();
      const clean = normalizeCreate(command);
      return this.transactor!.within(async (tx) => {
        const stored = await this.store!.create(clean, tx);
        await this.audit!.record(
          {
            tenantId: actor.tenantId.trim(),
            actorUserId: actor.userId.trim(),
            action: 'tag.create',
            resourceId: stored.id,
            payload: { label: stored.label, type: stored.type },
            at: this.now()
          },
          tx
        );
        return stored;
      });
    });
  }

  async update(actor: TagsActor, id: string, command: UpdateCommand): Promise<Tag> {
    this.assertOpen();
    return this.track(async () => {
      await this.authorize(actor, PERMISSION_PLATFORM_CATALOG_MANAGE);
      this.requireMutationConfigured();
      const cleanId = id.trim();
      if (cleanId === '') {
        throw new TagsError('invalid', 'invalid_tag_input', 'Tag input is invalid.');
      }
      const clean = normalizeUpdate(command);
      return this.transactor!.within(async (tx) => {
        const stored = await this.store!.update(cleanId, clean, tx);
        await this.audit!.record(
          {
            tenantId: actor.tenantId.trim(),
            actorUserId: actor.userId.trim(),
            action: 'tag.update',
            resourceId: stored.id,
            payload: { label: stored.label, status: stored.status },
            at: this.now()
          },
          tx
        );
        return stored;
      });
    });
  }

  async delete(actor: TagsActor, id: string): Promise<void> {
    this.assertOpen();
    return this.track(async () => {
      await this.authorize(actor, PERMISSION_PLATFORM_CATALOG_MANAGE);
      this.requireMutationConfigured();
      const cleanId = id.trim();
      if (cleanId === '') {
        throw new TagsError('invalid', 'invalid_tag_input', 'Tag input is invalid.');
      }
      await this.transactor!.within(async (tx) => {
        await this.store!.delete(cleanId, tx);
        await this.audit!.record(
          {
            tenantId: actor.tenantId.trim(),
            actorUserId: actor.userId.trim(),
            action: 'tag.delete',
            resourceId: cleanId,
            payload: {},
            at: this.now()
          },
          tx
        );
      });
    });
  }

  private requireStore(): void {
    if (!this.store) {
      throw new TagsError('unavailable', 'tags_unavailable', 'Tags are not configured.');
    }
  }

  /**
   * Mutations additionally require the transactor and the audit writer: a
   * write without transactional audit is refused before any side effect,
   * never silently committed.
   */
  private requireMutationConfigured(): void {
    this.requireStore();
    if (!this.transactor || !this.audit) {
      throw new TagsError('unavailable', 'tags_unavailable', 'Tags are not configured.');
    }
  }
}

export function normalizeListQuery(query: ListQuery): ListQuery {
  const rawPage = Number.isFinite(query.page) ? Math.trunc(query.page) : 1;
  let page = rawPage < 1 ? 1 : rawPage;
  const rawPageSize = Number.isFinite(query.pageSize)
    ? Math.trunc(query.pageSize)
    : DEFAULT_PAGE_SIZE;
  let pageSize = rawPageSize < 1 ? DEFAULT_PAGE_SIZE : rawPageSize;
  if (pageSize > MAXIMUM_PAGE_SIZE) pageSize = MAXIMUM_PAGE_SIZE;
  page = Math.min(page, Math.floor(Number.MAX_SAFE_INTEGER / pageSize) + 1);
  const search = query.search.trim();
  const type = query.type.trim();
  const status = query.status.trim();
  const sort: SortKey = validSort(query.sort) ? query.sort : 'sort_order';
  const order: SortOrder =
    query.order === 'asc' || query.order === 'desc'
      ? query.order
      : sort === 'sort_order'
        ? 'asc'
        : 'desc';
  return {
    page,
    pageSize,
    offset: (page - 1) * pageSize,
    ...(query.id ? { id: query.id } : {}),
    search,
    type: validType(type) ? type : '',
    status: validStatus(status) ? status : '',
    sort,
    order
  };
}

const invalidTag = (): TagsError =>
  new TagsError('invalid', 'invalid_tag_input', 'Tag input is invalid.');

function parseTagI18n(value: unknown) {
  const parsed = assetI18nSchema.safeParse(value);
  if (!parsed.success) throw invalidTag();
  return parsed.data;
}

function tagText(value: unknown, max = 8000) {
  try {
    if (typeof value !== 'string' || value.length > max) throw invalidTag();
    return value.trim();
  } catch {
    throw invalidTag();
  }
}
function trimOrDefault(value: string, fallback: string): string {
  const trimmed = value.trim();
  return trimmed !== '' ? trimmed : fallback;
}

export function normalizeCreate(command: CreateCommand): CreateCommand {
  const label = tagText(command.label, 200);
  if (localizedText(label).trim() === '') throw invalidTag();
  const colorHex = command.colorHex.trim();
  if (colorHex !== '' && !HEX_COLOR_PATTERN.test(colorHex)) throw invalidTag();
  const type = trimOrDefault(command.type, 'general');
  if (!validType(type)) throw invalidTag();
  const status = trimOrDefault(command.status, 'active');
  if (!validStatus(status)) throw invalidTag();
  return {
    label,
    ...(command.i18n ? { i18n: parseTagI18n(command.i18n) } : {}),
    iconKey: command.iconKey.trim(),
    avatarUrl: command.avatarUrl.trim(),
    badge: command.badge.trim(),
    colorTheme: trimOrDefault(command.colorTheme, 'system'),
    colorHex,
    type,
    description: tagText(command.description),
    status,
    sortOrder: command.sortOrder
  };
}

export function normalizeUpdate(command: UpdateCommand): UpdateCommand {
  const clean: UpdateCommand = {};
  if (command.i18n !== undefined) clean.i18n = parseTagI18n(command.i18n);
  if (command.label !== undefined) {
    const label = tagText(command.label, 200);
    if (localizedText(label).trim() === '') throw invalidTag();
    clean.label = label;
  }
  if (command.iconKey !== undefined) clean.iconKey = command.iconKey.trim();
  if (command.avatarUrl !== undefined) clean.avatarUrl = command.avatarUrl.trim();
  if (command.badge !== undefined) clean.badge = command.badge.trim();
  if (command.colorTheme !== undefined)
    clean.colorTheme = trimOrDefault(command.colorTheme, 'system');
  if (command.colorHex !== undefined) {
    const colorHex = command.colorHex.trim();
    if (colorHex !== '' && !HEX_COLOR_PATTERN.test(colorHex)) throw invalidTag();
    clean.colorHex = colorHex;
  }
  if (command.type !== undefined) {
    const type = trimOrDefault(command.type, 'general');
    if (!validType(type)) throw invalidTag();
    clean.type = type;
  }
  if (command.description !== undefined) clean.description = tagText(command.description);
  if (command.status !== undefined) {
    const status = trimOrDefault(command.status, 'active');
    if (!validStatus(status)) throw invalidTag();
    clean.status = status;
  }
  if (command.sortOrder !== undefined) clean.sortOrder = command.sortOrder;
  return clean;
}

export function normalizeTagIds(labels: readonly string[]): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const label of labels) {
    const key = label.trim();
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

export function validStatus(status: string): boolean {
  return status === '' || (TAG_STATUSES as readonly string[]).includes(status);
}

export function validType(value: string): boolean {
  return value === '' || (TAG_TYPES as readonly string[]).includes(value);
}

function validSort(sort: SortKey): boolean {
  return (
    sort === 'sort_order' ||
    sort === 'label' ||
    sort === 'type' ||
    sort === 'status' ||
    sort === 'usage_count' ||
    sort === 'updated_at'
  );
}

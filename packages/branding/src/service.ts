import { createHash } from 'node:crypto';
import { validateAsset } from './asset-policy.js';
import type {
  BrandingActor,
  BrandingAuditWriter,
  BrandingHostResolver,
  BrandingPermissionPort,
  BrandingPermissionQuery,
  BrandingStore,
  BrandingTransactor,
  UpdateProfileCommand,
  UploadAssetCommand
} from './ports.js';
import { BRANDING_MANAGE_PERMISSION } from './ports.js';
import {
  BrandingError,
  defaultProfile,
  type Asset,
  type AssetMetadata,
  type AssetSlot,
  type Profile
} from './types.js';

/**
 * Branding use cases, ported from the legacy `branding/service/service.go`:
 * host-scoped public reads with protocol fallback, tenant.manage-guarded
 * mutations that validate strictly, and audit records committed inside the
 * same transaction as the mutation.
 */

const HEX_COLOR_PATTERN = /^#[0-9A-F]{6}$/;
const SUPPORTED_LOCALES = new Set(['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR']);
/** Legacy mail.ParseAddress subset: a single bare address, no display names. */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

export interface PublicProfileResult {
  profile: Profile;
  fallback: boolean;
}

export interface BrandingServiceDeps {
  store: BrandingStore | null;
  hostResolver: BrandingHostResolver | null;
  audit: BrandingAuditWriter | null;
  transactor: BrandingTransactor | null;
  permission: BrandingPermissionPort | null;
  now?: () => Date;
}

export class BrandingService {
  private readonly store: BrandingStore | null;
  private readonly hostResolver: BrandingHostResolver | null;
  private readonly audit: BrandingAuditWriter | null;
  private readonly transactor: BrandingTransactor | null;
  private readonly permission: BrandingPermissionPort | null;
  private readonly now: () => Date;
  private closedFlag = false;
  /** In-flight admitted calls; drains to 0 before dispose completes. */
  private active = 0;
  private readonly idle: Array<() => void> = [];

  constructor(deps: BrandingServiceDeps) {
    this.store = deps.store;
    this.hostResolver = deps.hostResolver;
    this.audit = deps.audit;
    this.transactor = deps.transactor;
    this.permission = deps.permission;
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Stop accepting work. Set by the plugin's dispose path; every method
   * entry checks it, so a call that starts after close rejects with
   * unavailable. Calls already past their guard are still tracked and
   * converge normally — drain() resolves only once the last of them has
   * settled. Their stores/pools are owned by the composition root, not by
   * this service, and are never closed here.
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
      throw new BrandingError(
        'unavailable',
        'branding_unavailable',
        'Branding service has been shut down.'
      );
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

  /**
   * Authorize a manage-surface mutation. No injected permission port means
   * the wiring is missing — that is a rejection, never an implicit allow.
   * A port that throws is a dependency failure: it surfaces as unavailable,
   * never as deny and never as allow.
   */
  async authorizeManage(actor: BrandingActor): Promise<void> {
    if (actor.userId.trim() === '') {
      throw new BrandingError('unauthenticated', 'authentication_required', '请先登录。');
    }
    if (!this.permission) {
      throw new BrandingError('unavailable', 'branding_unavailable', '品牌管理权限服务暂不可用。');
    }
    const query: BrandingPermissionQuery = {
      tenantId: actor.tenantId.trim(),
      userId: actor.userId.trim(),
      permission: BRANDING_MANAGE_PERMISSION
    };
    let decision: 'allow' | 'deny';
    try {
      decision = await this.permission.authorize(query);
    } catch {
      throw new BrandingError('unavailable', 'branding_unavailable', '品牌管理权限服务暂不可用。');
    }
    if (decision !== 'allow') {
      throw new BrandingError('forbidden', 'branding_forbidden', '没有执行此操作的权限。');
    }
  }

  /** Public, anonymous profile read. Persistence failures fall back to the
   * in-memory default profile plus the protocol fallback marker. */
  async publicProfile(hostname: string): Promise<PublicProfileResult> {
    this.assertOpen();
    return this.track(async () => {
      if (this.store && this.hostResolver) {
        try {
          const { hostId } = await this.hostResolver.resolveHost(hostname);
          const profile = await this.store.getProfile(hostId);
          return { profile, fallback: false };
        } catch {
          // Legacy protocol: never leak repository failure to anonymous callers.
        }
      }
      return { profile: defaultProfile(this.now()), fallback: true };
    });
  }

  async manageProfile(hostId: string, actor: BrandingActor): Promise<Profile> {
    this.assertOpen();
    return this.track(async () => {
      await this.authorizeManage(actor);
      this.requireReadWired();
      const resolved = await this.resolveManageHost(hostId);
      return this.store!.getProfile(resolved);
    });
  }

  async updateProfile(
    hostId: string,
    actor: BrandingActor,
    command: UpdateProfileCommand
  ): Promise<Profile> {
    this.assertOpen();
    return this.track(async () => {
      await this.authorizeManage(actor);
      this.requireMutationWired();
      const resolved = await this.resolveManageHost(hostId);
      const clean = normalizeAndValidateProfile(command);
      // Mutation and audit commit on one transaction; with the transactor and
      // audit writer both required above, the record can never be skipped.
      return this.transactor!.within(async (tx) => {
        const profile = await this.store!.updateProfile(resolved, clean, actor.userId, tx);
        await this.audit!.record(
          {
            tenantId: actor.tenantId.trim(),
            actorUserId: actor.userId.trim(),
            action: 'branding.profile.update',
            resourceType: 'platform_branding',
            resourceId: 'platform-default',
            ipAddress: actor.ipAddress.trim(),
            userAgent: actor.userAgent.trim(),
            payload: {
              hostId: resolved,
              revision: profile.revision,
              productName: profile.productName,
              companyName: profile.companyName
            },
            at: this.now()
          },
          tx
        );
        return profile;
      });
    });
  }

  async publicAsset(hostname: string, slot: AssetSlot): Promise<Asset> {
    this.assertOpen();
    return this.track(async () => {
      this.requireReadWired();
      const { hostId } = await this.hostResolver!.resolveHost(hostname);
      return this.store!.getAsset(hostId, slot);
    });
  }

  async manageAsset(hostId: string, actor: BrandingActor, slot: AssetSlot): Promise<Asset> {
    this.assertOpen();
    return this.track(async () => {
      await this.authorizeManage(actor);
      this.requireReadWired();
      const resolved = await this.resolveManageHost(hostId);
      return this.store!.getAsset(resolved, slot);
    });
  }

  async uploadAsset(
    hostId: string,
    actor: BrandingActor,
    command: UploadAssetCommand
  ): Promise<AssetMetadata> {
    this.assertOpen();
    return this.track(async () => {
      await this.authorizeManage(actor);
      this.requireMutationWired();
      const resolved = await this.resolveManageHost(hostId);
      const contentType = canonicalAssetContentType(command.content);
      const validated = validateAsset(command.slot, contentType, command.content);
      const asset: Asset = {
        slot: command.slot,
        contentType: validated.contentType,
        byteSize: validated.byteSize,
        revision: 0,
        updatedAt: this.now(),
        content: command.content.slice(),
        sha256: createHash('sha256').update(command.content).digest('hex')
      };
      return this.transactor!.within(async (tx) => {
        const metadata = await this.store!.putAsset(resolved, asset, actor.userId, tx);
        await this.audit!.record(
          {
            tenantId: actor.tenantId.trim(),
            actorUserId: actor.userId.trim(),
            action: 'branding.asset.update',
            resourceType: 'platform_branding',
            resourceId: command.slot,
            ipAddress: actor.ipAddress.trim(),
            userAgent: actor.userAgent.trim(),
            payload: {
              hostId: resolved,
              contentType: metadata.contentType,
              byteSize: metadata.byteSize,
              revision: metadata.revision
            },
            at: this.now()
          },
          tx
        );
        return metadata;
      });
    });
  }

  async resetAsset(hostId: string, actor: BrandingActor, slot: AssetSlot): Promise<void> {
    this.assertOpen();
    return this.track(async () => {
      await this.authorizeManage(actor);
      this.requireMutationWired();
      const resolved = await this.resolveManageHost(hostId);
      await this.transactor!.within(async (tx) => {
        await this.store!.deleteAsset(resolved, slot, tx);
        await this.audit!.record(
          {
            tenantId: actor.tenantId.trim(),
            actorUserId: actor.userId.trim(),
            action: 'branding.asset.reset',
            resourceType: 'platform_branding',
            resourceId: slot,
            ipAddress: actor.ipAddress.trim(),
            userAgent: actor.userAgent.trim(),
            payload: { hostId: resolved },
            at: this.now()
          },
          tx
        );
      });
    });
  }

  /** Read paths need persistence and host resolution only. */
  private requireReadWired(): void {
    if (!this.store || !this.hostResolver) {
      throw new BrandingError(
        'unavailable',
        'branding_unavailable',
        'Branding service is unavailable.'
      );
    }
  }

  /**
   * Write paths additionally require the transactor and the audit writer.
   * A mutation without transactional audit is refused before any side
   * effect — missing dependencies never degrade into unaudited writes.
   */
  private requireMutationWired(): void {
    this.requireReadWired();
    if (!this.transactor || !this.audit) {
      throw new BrandingError(
        'unavailable',
        'branding_unavailable',
        'Branding service is unavailable.'
      );
    }
  }

  private async resolveManageHost(hostId: string): Promise<string> {
    const trimmed = hostId.trim();
    if (trimmed !== '') return trimmed;
    const { hostId: resolved } = await this.hostResolver!.resolveHost('');
    return resolved;
  }
}

/**
 * Magic bytes are authoritative over any declared Content-Type: browsers
 * frequently mislabel favicon uploads (PNG saved as .ico etc.).
 */
export function canonicalAssetContentType(content: Uint8Array): string {
  if (
    content.byteLength >= 8 &&
    content[0] === 0x89 &&
    content[1] === 0x50 &&
    content[2] === 0x4e &&
    content[3] === 0x47 &&
    content[4] === 0x0d &&
    content[5] === 0x0a &&
    content[6] === 0x1a &&
    content[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    content.byteLength >= 3 &&
    content[0] === 0xff &&
    content[1] === 0xd8 &&
    content[2] === 0xff
  ) {
    return 'image/jpeg';
  }
  if (
    content.byteLength >= 12 &&
    String.fromCharCode(content[0]!, content[1]!, content[2]!, content[3]!) === 'RIFF' &&
    String.fromCharCode(content[8]!, content[9]!, content[10]!, content[11]!) === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (
    content.byteLength >= 4 &&
    content[0] === 0 &&
    content[1] === 0 &&
    content[2] === 1 &&
    content[3] === 0
  ) {
    return 'image/x-icon';
  }
  throw new BrandingError(
    'invalid',
    'branding_asset_invalid',
    'Image content type is not supported.'
  );
}

const invalidProfile = (message: string): BrandingError =>
  new BrandingError('invalid', 'branding_profile_invalid', message);

function validatePublicUrl(value: string): void {
  if (value === '') return;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw invalidProfile('support and legal URLs must use http or https without credentials');
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.host === '' ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    throw invalidProfile('support and legal URLs must use http or https without credentials');
  }
}

export function normalizeAndValidateProfile(command: UpdateProfileCommand): UpdateProfileCommand {
  const clean: UpdateProfileCommand = {
    companyName: command.companyName.trim(),
    companyShortName: command.companyShortName.trim(),
    productName: command.productName.trim(),
    productShortName: command.productShortName.trim(),
    loginCardSubtitle: command.loginCardSubtitle.trim(),
    loginStoryLines: command.loginStoryLines,
    adminTitle: command.adminTitle.trim(),
    appTitle: command.appTitle.trim(),
    defaultLocale: command.defaultLocale.trim(),
    themeColor: command.themeColor.trim().toUpperCase(),
    copyrightText: command.copyrightText.trim(),
    supportEmail: command.supportEmail.trim(),
    supportUrl: command.supportUrl.trim(),
    privacyUrl: command.privacyUrl.trim(),
    termsUrl: command.termsUrl.trim(),
    icpNumber: command.icpNumber.trim()
  };

  for (const value of [
    clean.companyName,
    clean.companyShortName,
    clean.productName,
    clean.productShortName,
    clean.loginCardSubtitle,
    clean.adminTitle,
    clean.appTitle
  ]) {
    if (value === '' || Array.from(value).length > 120) {
      throw invalidProfile(
        'company, product, login, and browser title fields are required and limited to 120 characters'
      );
    }
  }
  if (!SUPPORTED_LOCALES.has(clean.defaultLocale)) {
    throw invalidProfile('default_locale is invalid');
  }
  if (!HEX_COLOR_PATTERN.test(clean.themeColor)) {
    throw invalidProfile('theme_color must be a six-digit hex color');
  }
  for (const value of [clean.copyrightText, clean.supportEmail, clean.icpNumber]) {
    if (Array.from(value).length > 120) {
      throw invalidProfile(
        'copyright, support email, and ICP fields are limited to 120 characters'
      );
    }
  }
  for (const value of [clean.supportUrl, clean.privacyUrl, clean.termsUrl]) {
    if (Array.from(value).length > 300) {
      throw invalidProfile('support and legal URLs are limited to 300 characters');
    }
  }
  if (clean.loginStoryLines.length === 0 || clean.loginStoryLines.length > 12) {
    throw invalidProfile('login_story_lines must contain between 1 and 12 lines');
  }
  const lines: string[] = [];
  for (const line of clean.loginStoryLines) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    if (Array.from(trimmed).length > 120) {
      throw invalidProfile('each login story line is limited to 120 characters');
    }
    lines.push(trimmed);
  }
  if (lines.length === 0) {
    throw invalidProfile('login_story_lines must contain a non-empty line');
  }
  clean.loginStoryLines = lines;

  if (clean.supportEmail !== '' && !EMAIL_PATTERN.test(clean.supportEmail)) {
    throw invalidProfile('support_email is invalid');
  }
  validatePublicUrl(clean.supportUrl);
  validatePublicUrl(clean.privacyUrl);
  validatePublicUrl(clean.termsUrl);
  return clean;
}

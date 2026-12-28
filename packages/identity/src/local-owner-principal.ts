import type { Context, Plugin } from '@keeco/cordis';
import type {
  AccountLinkView,
  IncomingRequestFacts,
  Principal,
  PrincipalView
} from '@keeco/contracts';
import { PrincipalHost, type PrincipalFacet } from './principal-service.js';

/**
 * 条目 `@keeco/identity/local-owner-principal`（根作用域，authority，桌面/移动）。
 *
 * 本机会话主体：本轮唯一授权边界是 HTTP 层核实的回环 socket（`loopback`
 * 事实）。非回环请求一律拒绝——远程受信通道必须先有实际校验端口，
 * 默认拒绝。宿主通道标识（原始头与 `trustedHostChannel` 事实）当前由
 * HTTP 层从未经核对的头盲拷而来，既不授权，也不抬高证明强度：所有
 * 经回环事实通过的请求一律只记 `proof.channel='loopback'`。
 * 取代 `/auth/local-default`（§6）。设备端 `default` 账号按设备所有者
 * 设计迁移；本条目不再读账号表。
 */

/** 本机所有者事实；由设备宿主（`@keeco/identity/device`）提供。 */
export interface LocalOwnerFacts {
  readonly ownerId: string;
  readonly deviceId: string;
  readonly deviceName: string;
  /** 本机个人范围的归属键（tenant 列语义为设备本地范围）。 */
  readonly scope: { readonly tenantId: string; readonly userId: string };
}

/**
 * 受信宿主通道的引导头名，仅作标识保留。当前没有任何实际校验端口，
 * 本 facet 既不读取该头，也不读取 `trustedHostChannel` 事实——两者都
 * 未经验证（HTTP 层只是盲拷），不构成授权证明，也不改变 proof 记录。
 * 无头请求按纯回环判定。
 */
export const TRUSTED_HOST_CHANNEL_HEADER = 'x-keeco-host-channel';

export class LocalOwnerPrincipalFacet implements PrincipalFacet {
  readonly kinds = ['local-owner'] as const;

  constructor(
    private readonly owners: LocalOwnerFacts | (() => Promise<LocalOwnerFacts | null>),
    private readonly accountLinks: () => Promise<readonly AccountLinkView[]>
  ) {}

  private async ownerFacts(): Promise<LocalOwnerFacts | null> {
    return typeof this.owners === 'function' ? await this.owners() : this.owners;
  }

  async resolve(request: IncomingRequestFacts): Promise<Principal | null> {
    // 非回环请求一律拒绝：远程受信通道尚无实际校验端口，默认拒绝，
    // 请求头（TRUSTED_HOST_CHANNEL_HEADER）与宿主通道标识都不是证明。
    if (!request.loopback) return null;
    const owners = await this.ownerFacts();
    // 引导完成前没有本机所有者；如实匿名，不虚构主体。
    if (!owners) return null;
    // 唯一被核实的边界是回环 socket：通道头/事实未经验证，一律只记
    // loopback，不伪造更强的证明强度。
    return {
      kind: 'local-owner',
      ownerId: owners.ownerId,
      deviceId: owners.deviceId,
      scope: { tenantId: owners.scope.tenantId, userId: owners.scope.userId },
      proof: {
        kind: 'loopback',
        channel: 'loopback',
        verifiedAt: new Date().toISOString()
      }
    };
  }

  async view(principal: Principal): Promise<PrincipalView> {
    if (principal.kind !== 'local-owner')
      throw new Error('本地所有者主体 facet 只能描述本地所有者主体。');
    const owners = (await this.ownerFacts()) ?? {
      ownerId: principal.ownerId,
      deviceId: principal.deviceId,
      deviceName: principal.deviceId,
      scope: principal.scope
    };
    return {
      kind: 'local-owner',
      ownerId: principal.ownerId,
      deviceId: principal.deviceId,
      deviceName: owners.deviceName,
      accountLinks: await this.accountLinks()
    };
  }
}

export function createLocalOwnerPrincipalPlugin(options: {
  owner: LocalOwnerFacts | (() => Promise<LocalOwnerFacts | null>);
  accountLinks?: () => Promise<readonly AccountLinkView[]>;
}): Plugin.Object {
  const links = options.accountLinks ?? (() => Promise.resolve([]));
  return {
    name: 'keeco-identity-local-owner-principal',
    apply(ctx: Context) {
      new PrincipalHost(ctx, [new LocalOwnerPrincipalFacet(options.owner, links)]);
    }
  };
}

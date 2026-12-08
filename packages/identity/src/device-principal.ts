import type { Context, Plugin } from '@keeco/cordis';
import type { IncomingRequestFacts, Principal } from '@keeco/contracts';
import { PrincipalHost, requestHeader, type PrincipalFacet } from './principal-service.js';
import type { DeviceAuthorizationPrincipal } from './device-authorization.js';

/**
 * `device` 主体的解析 facet（2026-10-30 身份、设备与连接器的插件设计
 * §4.1/§7.5）。
 *
 * 云端设备通道上的请求带 `Authorization: Bearer <deviceKey>`；本 facet
 * 把凭据交给设备信任权威（Web：`deviceRegistry` 背后的 DeviceTrustStore；
 * 设备端：`deviceTrust`）核验，得到的是"这台设备代表哪个账号"的事实。
 * 未知、封禁、过期或已退役的凭据一律解析不出主体（I07：主体永远来自
 * 凭据核验，不来自自报的设备/账号 id），后续授权失败关闭。
 *
 * 设备主体没有面向人的视图（`PrincipalView` 只覆盖 account/local-owner）；
 * `view` 如实抛错，`/api/v1/me` 由组合根只对前两种主体开放。
 */

/** 设备凭据核验端口（结构化最小面；DeviceTrustStore 等实现满足）。 */
export interface DeviceCredentialAuthority {
  resolveDevicePrincipal(input: {
    deviceKey: string;
  }): Promise<DeviceAuthorizationPrincipal | null>;
}

export class DevicePrincipalFacet implements PrincipalFacet {
  readonly kinds = ['device'] as const;

  constructor(
    private readonly trust: DeviceCredentialAuthority,
    private readonly verifiedBy: 'device-trust' | 'device-registry' = 'device-trust'
  ) {}

  async resolve(request: IncomingRequestFacts): Promise<Principal | null> {
    const header = requestHeader(request, 'authorization');
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
    const deviceKey = header.slice('Bearer '.length).trim();
    if (!deviceKey) return null;
    // 核验失败按"无主体"处理：不区分未知/封禁/过期，避免存在性泄漏。
    const facts = await this.trust.resolveDevicePrincipal({ deviceKey }).catch(() => null);
    if (!facts) return null;
    return {
      kind: 'device',
      deviceId: facts.deviceId,
      onBehalfOf: { kind: 'account', accountId: facts.accountId },
      proof: {
        kind: 'device',
        // 活动代次就是凭据身份；轮换/撤销退役旧代次，keyId 随之改变。
        keyId: `${facts.deviceId}:${facts.generation}`,
        verifiedBy: this.verifiedBy
      }
    };
  }

  async view(principal: Principal): Promise<never> {
    if (principal.kind !== 'device')
      throw new Error('device principal facet can only describe device principals');
    throw new Error('device principal has no user-facing view');
  }
}

/** 单独挂载设备主体（测试/设备端组合用）；Web 上通常与账号 facet 组合。 */
export function createDevicePrincipalPlugin(options: {
  trust: DeviceCredentialAuthority;
  verifiedBy?: 'device-trust' | 'device-registry';
}): Plugin.Object {
  return {
    name: 'keeco-identity-device-principal',
    apply(ctx: Context) {
      new PrincipalHost(ctx, [new DevicePrincipalFacet(options.trust, options.verifiedBy)]);
    }
  };
}

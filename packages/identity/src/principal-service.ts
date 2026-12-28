import { Service, type Context, type Plugin } from '@keeco/cordis';
import type { IncomingRequestFacts, Principal, PrincipalView } from '@keeco/contracts';

/**
 * 统一主体服务（2026-10-30 身份、设备与连接器的插件设计 §4.1）。
 *
 * `http` 在每个请求上调用一次 `resolve`；返回 null 时路由返回 401。
 * 路由模块不再各自解析主体（`resolveActor` 逐步退役）。
 */
export interface PrincipalService {
  /** 由 http 在每个请求上调用一次；返回 null 时路由返回 401。 */
  resolve(request: IncomingRequestFacts): Promise<Principal | null>;
  /** GET /api/v1/me */
  view(principal: Principal): Promise<PrincipalView>;
  /** 本实现能解析的主体种类；装配校验用。 */
  readonly kinds: readonly Principal['kind'][];
}

declare module '@keeco/cordis' {
  interface Context {
    principal: PrincipalService;
  }
}

/**
 * 一个主体种类的解析/视图实现（§4.1）。不注册服务：组合根把若干
 * facet 交给 `PrincipalHost`，由唯一的 `ctx.principal` 服务按序解析。
 */
export interface PrincipalFacet {
  readonly kinds: readonly Principal['kind'][];
  resolve(request: IncomingRequestFacts): Promise<Principal | null>;
  view(principal: Principal): Promise<PrincipalView>;
}

/**
 * 唯一的主体服务：按组合根给的 facet 顺序解析（先到先得），视图按
 * `kind` 派发到对应 facet。一个宿主挂多种主体（Web：账号 + 设备；
 * 设备端：本机所有者）时不需要多个服务。
 */
export class PrincipalHost extends Service implements PrincipalService {
  private readonly facets: readonly PrincipalFacet[];
  constructor(ctx: Context, facets: readonly PrincipalFacet[], name = 'principal') {
    super(ctx, name);
    this.facets = [...facets];
  }
  get kinds(): readonly Principal['kind'][] {
    return this.facets.flatMap((facet) => [...facet.kinds]);
  }
  async resolve(request: IncomingRequestFacts): Promise<Principal | null> {
    for (const facet of this.facets) {
      const resolved = await facet.resolve(request);
      if (resolved) return resolved;
    }
    return null;
  }
  async view(principal: Principal): Promise<PrincipalView> {
    const facet = this.facets.find((entry) => entry.kinds.includes(principal.kind));
    if (!facet) throw new Error(`此宿主没有描述类型 "${principal.kind}" 的主体 facet。`);
    return facet.view(principal);
  }
}

/** 组合多个主体 facet 的条目（§12 principal 权威位只有一个服务）。 */
export function createCompositePrincipalPlugin(facets: readonly PrincipalFacet[]): Plugin.Object {
  return {
    name: 'keeco-identity-principal-composite',
    apply(ctx: Context) {
      new PrincipalHost(ctx, facets);
    }
  };
}

/** 从请求事实提取单个 header 的宽容读取。 */
export function requestHeader(request: IncomingRequestFacts, name: string): string | null {
  const value = request.headers[name];
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

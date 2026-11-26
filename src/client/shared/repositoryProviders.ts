/**
 * 仓库托管服务（GitHub / Gitee）的前端展示与校验元数据。
 *
 * 为什么放在 shared 而不是 projects/client 或 connections/client：使用方横跨
 * 这两个模块（`RepositoryAuthorization`、`RepositoryBrowserDialog` 属 projects；
 * `PluginServiceAccounts`、`ConnectServiceForm`、`catalogDetail` 属 connections），
 * 而两者之间已存在双向依赖。放在任一侧都会加深耦合；shared 是中立层。
 *
 * 安全约束：`consentOrigin` 与 `authorizePath` 是浏览器侧的白名单，用于在跳转
 * 前确认授权地址确实是服务方的官方端点。它们必须与后端声明保持一致——
 * GitHub 和 Gitee 插件的仓库协议声明中的
 * `endpoints.authorize`。后端返回的 URL 即使被篡改，也不能把用户导向仿冒站点。
 */

/** 随宿主发布且具有静态校验元数据的仓库服务提供方。 */
export const REPOSITORY_PROVIDER_IDS = ['github', 'gitee'] as const;
type BuiltinRepositoryProvider = (typeof REPOSITORY_PROVIDER_IDS)[number];

/** 是否为仓库托管服务（区别于 http-request、feishu 等其它连接器）。 */
export function isRepositoryProvider(value: string): value is BuiltinRepositoryProvider {
  return (REPOSITORY_PROVIDER_IDS as readonly string[]).includes(value);
}

export interface RepositoryProviderDescriptor {
  readonly id: BuiltinRepositoryProvider;
  /** 品牌名。专有名词，不参与翻译。 */
  readonly title: string;
  /** 官方授权端点的 origin，用于跳转前校验。 */
  readonly consentOrigin: string;
  /** 官方授权端点的路径，用于跳转前校验。 */
  readonly authorizePath: string;
  /** 网页授权会获得的权限范围，作为 `interfaceCopy` 的源键。 */
  readonly scopeSummary: string;
  /** 如何创建个人访问令牌，作为 `interfaceCopy` 的源键。 */
  readonly tokenHint: string;
}

const DESCRIPTORS: Readonly<Record<BuiltinRepositoryProvider, RepositoryProviderDescriptor>> = {
  github: {
    id: 'github',
    title: 'GitHub',
    consentOrigin: 'https://github.com',
    authorizePath: '/login/oauth/authorize',
    scopeSummary: '读取个人资料，读写公开和私有仓库。',
    tokenHint:
      '在 GitHub「Settings → Developer settings → Personal access tokens」创建一个具备 repo 权限的令牌。'
  },
  gitee: {
    id: 'gitee',
    title: 'Gitee',
    consentOrigin: 'https://gitee.com',
    authorizePath: '/oauth/authorize',
    scopeSummary: '读取个人资料，查看、创建和更新项目。',
    tokenHint: '在 Gitee「设置 → 私人令牌」创建一个具备项目读取权限的令牌。'
  }
};

/** 取得提供方的展示与校验元数据。 */
export function repositoryProviderDescriptor(
  provider: BuiltinRepositoryProvider
): RepositoryProviderDescriptor {
  return DESCRIPTORS[provider];
}

/** 提供方的品牌显示名（GitHub / Gitee）。 */
export function repositoryProviderName(provider: BuiltinRepositoryProvider): string {
  return DESCRIPTORS[provider].title;
}

/**
 * 校验一个授权地址确实是该提供方的官方端点，并返回规范化后的 href。
 *
 * 拒绝：非官方 origin、非官方授权路径、带 userinfo（`user:pass@`）或 fragment。
 * 任何一项不符都返回 `undefined`，调用方据此显示"授权地址无效"而不是跳转。
 */
export function officialAuthorizeUrl(
  provider: BuiltinRepositoryProvider,
  value?: string
): string | undefined {
  const descriptor = DESCRIPTORS[provider];
  try {
    const url = new URL(value ?? '');
    return url.origin === descriptor.consentOrigin &&
      url.pathname === descriptor.authorizePath &&
      !url.username &&
      !url.password &&
      !url.hash
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

import type { Context, Plugin } from '@keeco/cordis';
import type {
  IncomingRequestFacts,
  MembershipView,
  Principal,
  PrincipalView
} from '@keeco/contracts';
import { PrincipalHost, type PrincipalFacet } from './principal-service.js';

/**
 * 条目 `@keeco/identity/account-principal`（根作用域，authority，仅 Web）。
 *
 * 包装 `apps/api/src/session-auth.ts` 的会话解析：组合根注入
 * `resolveSession`（账号会话权威）与 `directory`（账号视图事实），
 * 本条目只把结果折成统一主体。设备证明（`device` 主体）由
 * `deviceTrust`/`deviceRegistry` 在各自的通道上解析后交给端口。
 */

/** 已核验的账号会话事实；由组合根的会话权威给出，绝不被客户端伪造。 */
export interface AccountSessionFacts {
  readonly accountId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly sessionId: string;
}

/** 账号主体视图所需的目录事实；组合根从身份目录取得。 */
export interface AccountPrincipalDirectory {
  profile(accountId: string): Promise<{
    displayName: string;
    email: string | null;
  }>;
  memberships(accountId: string): Promise<readonly MembershipView[]>;
}

export class AccountPrincipalFacet implements PrincipalFacet {
  readonly kinds = ['account'] as const;

  constructor(
    private readonly resolveSession: (
      request: IncomingRequestFacts
    ) => Promise<AccountSessionFacts | null>,
    private readonly directory: AccountPrincipalDirectory
  ) {}

  async resolve(request: IncomingRequestFacts): Promise<Principal | null> {
    const facts = await this.resolveSession(request);
    if (!facts) return null;
    return {
      kind: 'account',
      accountId: facts.accountId,
      scope: { tenantId: facts.tenantId, userId: facts.userId },
      proof: { kind: 'session', sessionId: facts.sessionId }
    };
  }

  async view(principal: Principal): Promise<PrincipalView> {
    if (principal.kind !== 'account') throw new Error('账号主体 facet 只能描述账号主体。');
    const [profile, memberships] = await Promise.all([
      this.directory.profile(principal.accountId),
      this.directory.memberships(principal.accountId)
    ]);
    return {
      kind: 'account',
      accountId: principal.accountId,
      displayName: profile.displayName,
      email: profile.email,
      memberships: [...memberships]
    };
  }
}

export function createAccountPrincipalPlugin(options: {
  resolveSession: (request: IncomingRequestFacts) => Promise<AccountSessionFacts | null>;
  directory: AccountPrincipalDirectory;
}): Plugin.Object {
  return {
    name: 'keeco-identity-account-principal',
    apply(ctx: Context) {
      new PrincipalHost(ctx, [
        new AccountPrincipalFacet(options.resolveSession, options.directory)
      ]);
    }
  };
}

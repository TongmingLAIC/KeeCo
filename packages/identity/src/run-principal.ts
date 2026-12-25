import type { Context, Plugin } from '@keeco/cordis';
import type { IncomingRequestFacts, Principal, PrincipalView } from '@keeco/contracts';
import { PrincipalHost, type PrincipalFacet } from './principal-service.js';
import { runPrincipalOf, type RunAuthorizationSource } from './sealed-run-principal.js';

export {
  runPrincipalOf,
  type RunAuthorizationSource,
  type SealedRunAuthorization
} from './sealed-run-principal.js';

export class RunPrincipalFacet implements PrincipalFacet {
  readonly kinds = ['agent-run'] as const;
  readonly principalOf: (runId: string) => Promise<Principal | null>;

  constructor(
    source: RunAuthorizationSource,
    private readonly describe?: (
      principal: Principal & { kind: 'agent-run' }
    ) => Promise<PrincipalView>
  ) {
    this.principalOf = runPrincipalOf(source);
  }

  /** 执行泵入口：按 runId 恢复主体，供授权端口与账本回执使用。 */
  principalForRun(runId: string): Promise<Principal | null> {
    return this.principalOf(runId);
  }

  async resolve(request: IncomingRequestFacts): Promise<Principal | null> {
    // worker 没有用户 HTTP 面；run 主体只经 principalForRun 恢复。
    void request;
    return null;
  }

  async view(principal: Principal): Promise<PrincipalView> {
    if (principal.kind !== 'agent-run')
      throw new Error('run principal facet can only describe agent-run principals');
    // 运行主体没有面向人的 /me 视图；需要展示时由宿主提供描述器。
    if (!this.describe) throw new Error('run principal has no user-facing view');
    return this.describe(principal);
  }
}

export function createRunPrincipalPlugin(options: {
  source: RunAuthorizationSource;
  describe?: (principal: Principal & { kind: 'agent-run' }) => Promise<PrincipalView>;
}): Plugin.Object {
  return {
    name: 'keeco-identity-run-principal',
    apply(ctx: Context) {
      new PrincipalHost(ctx, [new RunPrincipalFacet(options.source, options.describe)]);
    }
  };
}

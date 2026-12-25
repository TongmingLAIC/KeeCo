import type { Context } from '@keeco/cordis';
import type {
  KeeCoCreationCandidate,
  KeeCoCreationSource,
  KeeCoCreationKind
} from '@keeco/contracts';
import type { BuiltinToolContribution } from '../../modules/types.js';
type Actor = { tenantId: string; userId: string; ownerId: string };
export type CreationTools = (
  ctx: Context,
  options: {
    actor(
      run: Parameters<BuiltinToolContribution['run']>[1]
    ): Promise<Actor & { sessionId: string }>;
    service: {
      current(actor: Actor, sessionId: string): Promise<KeeCoCreationCandidate | null>;
      sources(
        actor: Actor,
        sessionId: string,
        kind: KeeCoCreationKind
      ): Promise<KeeCoCreationSource[]>;
      importSource(
        actor: Actor,
        sessionId: string,
        value: unknown
      ): Promise<KeeCoCreationCandidate>;
      generate(
        actor: Actor,
        sessionId: string,
        value: unknown,
        signal?: AbortSignal
      ): Promise<KeeCoCreationCandidate>;
    };
  }
) => readonly BuiltinToolContribution[];

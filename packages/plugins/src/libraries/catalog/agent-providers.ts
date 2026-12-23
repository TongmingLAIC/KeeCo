import { Service, type Context } from '@keeco/cordis';
import type {
  AgentSubmissionReference,
  ExecutionBinding,
  ExecutionPrincipal
} from '@keeco/agent-runtime';
import type { SessionCatalogTarget } from '@keeco/contracts';

interface SessionAgentPreset {
  kind: 'agent';
  id: string;
  name?: string;
  description?: string;
  agent: AgentSubmissionReference;
}
type Provider = (
  principal: ExecutionPrincipal,
  target?: SessionCatalogTarget,
  model?: ExecutionBinding['model']
) => Promise<SessionAgentPreset[]>;
declare module '@keeco/cordis' {
  interface Context {
    sessionAgents: SessionAgentProviders;
  }
}

/** A provider contributes ready, installed presets. The run authority resolves the
 * installation and release again when dispatching the delegated task. */
export class SessionAgentProviders extends Service {
  private readonly sources = new Map<string, { read: Provider }>();
  constructor(ctx: Context) {
    super(ctx, 'sessionAgents');
  }
  registerProvider(name: string, source: Provider) {
    return this.ctx.effect(() => {
      if (this.sources.has(name)) throw new Error('agent_provider_already_registered');
      this.sources.set(name, { read: source });
      return () => {
        this.sources.delete(name);
      };
    }, 'sessionAgents.registerProvider');
  }
  async list(
    principal: ExecutionPrincipal,
    target?: SessionCatalogTarget,
    model?: ExecutionBinding['model']
  ) {
    const entries = [...this.sources];
    const results = await Promise.allSettled(
      entries.map(([, source]) =>
        Promise.resolve().then(() => source.read(principal, target, model))
      )
    );
    const byId = new Map<string, SessionAgentPreset | null>();
    for (const [index, result] of results.entries()) {
      const [name, source] = entries[index]!;
      if (result.status !== 'fulfilled' || this.sources.get(name) !== source) continue;
      for (const row of result.value) {
        if (row.kind !== 'agent' || (target && row.id !== target.id)) continue;
        byId.set(row.id, byId.has(row.id) ? null : row);
      }
    }
    return [...byId.values()].filter((row): row is SessionAgentPreset => row !== null);
  }
}

import { Service, type Context, type Plugin } from '@keeco/cordis';
import type { SessionCommandDefinition } from '@keeco/contracts';

export interface CommandCompactionInput {
  tenantId: string;
  userId: string;
  sessionId: string;
  modelId: string;
  signal: AbortSignal;
}
export interface SessionCommandPorts {
  compact?: (input: CommandCompactionInput) => Promise<unknown>;
}

export class SessionCommandRegistry {
  private readonly entries = new Map<string, SessionCommandDefinition>();
  private readonly handlers = new Map<string, NonNullable<SessionCommandPorts['compact']>>();
  register(
    command: SessionCommandDefinition,
    execute?: SessionCommandPorts['compact']
  ): () => void {
    if (
      this.entries.has(command.id) ||
      this.list().some((entry) => entry.command === command.command)
    )
      throw new Error('session_command_conflict');
    const entry = Object.freeze({ ...command, action: Object.freeze({ ...command.action }) });
    this.entries.set(command.id, entry);
    if (execute) this.handlers.set(command.id, execute);
    return () => {
      if (this.entries.get(command.id) === entry) {
        this.entries.delete(command.id);
        this.handlers.delete(command.id);
      }
    };
  }
  list(): SessionCommandDefinition[] {
    return [...this.entries.values()];
  }
  has(id: string): boolean {
    return this.entries.has(id);
  }
  execute(id: string, input: CommandCompactionInput): Promise<unknown> {
    const handler = this.handlers.get(id);
    if (!handler || !this.has(id)) throw new Error('session_command_unavailable');
    return handler(input);
  }
}

declare module '@keeco/cordis' {
  interface Context {
    sessionCommands: SessionCommandsHost;
  }
}
export class SessionCommandsHost extends Service {
  constructor(
    ctx: Context,
    readonly registry: SessionCommandRegistry,
    readonly ports: SessionCommandPorts
  ) {
    super(ctx, 'sessionCommands');
  }
}
export function createSessionCommandRegistryPlugin(
  registry: SessionCommandRegistry,
  ports: SessionCommandPorts = {}
): Plugin.Object {
  return {
    name: 'keeco-session-commands',
    apply(ctx) {
      new SessionCommandsHost(ctx, registry, ports);
    }
  };
}

import type { PluginComponentBinding } from '@keeco/contracts';
import type { Context, Plugin } from '@keeco/cordis';
import type { desktopNativePorts } from '@keeco/plugin-metadata/host';
import type { SqliteDatabase } from '@keeco/storage';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { LocalActor } from '@keeco/plugin-platform/composition/portable';

export interface DesktopPluginUse {
  readonly binding: PluginComponentBinding;
  readonly owner: LocalActor & { deviceId: string };
  readonly signal: AbortSignal;
  assert(): Promise<void>;
}

export interface DesktopPluginGate<
  Platform extends 'macos' | 'windows' | 'linux' = 'macos' | 'windows'
> {
  readonly platform: Platform;
  /** Discovery may offer first use. Invocation always needs the active installation. */
  enabled(): boolean;
  acquire(operation: string): Promise<DesktopPluginUse>;
  onStop(callback: () => void | Promise<void>): () => void;
  onChange?(callback: () => void): () => void;
}

export interface DesktopServiceGate<
  Platform extends 'macos' | 'windows' | 'linux' = 'macos' | 'windows'
> extends DesktopPluginGate<Platform> {
  available(): Promise<boolean>;
}

export interface PersonalDesktopService {
  port: Exclude<(typeof desktopNativePorts)[number], 'notifications'>;
  create(host: {
    db: SqliteDatabase;
    gate: DesktopServiceGate;
    homeDirectory?: string;
    resolveActor(): Promise<LocalActor | null>;
    session(actor: LocalActor, id: string): Promise<{ ownerId: string; lifecycle: string } | null>;
    project(actor: LocalActor, id: string): Promise<{ lifecycle: string; localFolder?: unknown }>;
    folder(
      actor: LocalActor,
      id: string
    ): Promise<{ path: string; validate(): Promise<void> } | undefined>;
  }): Plugin.Object;
  routes(
    app: FastifyInstance,
    context: Context,
    actor: (request: FastifyRequest) => LocalActor | null
  ): void;
}

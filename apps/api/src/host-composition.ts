/** One part of a host: it reads what earlier parts declared and returns its own declarations. */
export type Part = (scope: never) => Promise<object>;

/**
 * The order every host composes in. A stage two hosts both supply is the same
 * domain; a host leaves out the stages it does not have.
 */
export const STAGES = [
  'foundation',
  'runtime',
  'identity',
  'hostServices',
  'sessionResources',
  'applications',
  'agentRuntime',
  'sessionPlugins',
  'runLedger',
  'runOrchestration',
  'runRouting',
  'storage',
  'pluginPlatform',
  'catalogs',
  'channelsDocuments',
  'sessionCatalog',
  'usageModels',
  'skillsSandbox',
  'nativeTools',
  'connectionsProjects',
  'execution',
  'dispatch',
  'management',
  'lifecycle',
  'publicRoutes',
  'workspaceRoutes',
  'accountRoutes',
  'modelCatalog',
  'platformRoutes',
  'interactionServices',
  'interactionRoutes',
  'productRoutes',
  'realtime'
] as const;

export type Stage = (typeof STAGES)[number];

export interface HostDefinition<S extends object, R> {
  /** What the first part starts from. */
  readonly seed: object;
  readonly parts: Partial<Record<Stage, Part>>;
  result(scope: S): R;
  /** Releases what the finished stages opened, then rejects. */
  failed?(scope: S, stage: Stage, cause: unknown): Promise<never>;
}

/** Composes one host: each stage adds its declarations to the scope the next one reads. */
export async function startHost<S extends object, R>(host: HostDefinition<S, R>): Promise<R> {
  const scope = host.seed as S;
  for (const stage of STAGES) {
    const part = host.parts[stage];
    if (!part) continue;
    try {
      Object.defineProperties(scope, Object.getOwnPropertyDescriptors(await part(scope as never)));
    } catch (cause) {
      if (!host.failed) throw cause;
      return host.failed(scope, stage, cause);
    }
  }
  return host.result(scope);
}

import { pluginClientModuleSchema, type PluginClientModule } from '@keeco/contracts';
import { clientRequirements, compatibleClient } from './clientDependencies';
export interface ClientExport {
  version: string;
  exports: unknown;
}
export type ClientModuleDescriptor = PluginClientModule;
export type ClientAsset = PluginClientModule['assets'][number];
type Require = ((name: string) => unknown) & { async(name: string): Promise<unknown> };
type Handoff = {
  id: string;
  chunk?: string;
  factory(require: Require): unknown;
  meta?: () => {
    stylesheets?: Record<string, { text(context: { asset(path: string): string }): string }>;
  };
};
type Facade = { load(value: Handoff): void };
type Channel = {
  facade: Facade;
  pending: WeakMap<HTMLScriptElement, (value: Handoff) => void>;
  owners: number;
};
const channels = new WeakMap<Document, Channel>();

// Only script dispatch is shared. Each loader keeps its own imports and active installations.
function acquireChannel(document: Document): Channel {
  const window = document.defaultView as (Window & { __ModuleLoader__?: Facade }) | null;
  if (!window) throw new Error('Client document has no browser window');
  const current = channels.get(document);
  if (current && current.facade === window.__ModuleLoader__) {
    current.owners++;
    return current;
  }
  if (window.__ModuleLoader__ || current)
    throw new Error('A client module loader already owns this document');
  const pending = new WeakMap<HTMLScriptElement, (value: Handoff) => void>();
  const facade: Facade = {
    load(value) {
      const script = document.currentScript as HTMLScriptElement | null;
      if (script) pending.get(script)?.(value);
    }
  };
  const channel = { pending, facade, owners: 1 };
  channels.set(document, channel);
  window.__ModuleLoader__ = facade;
  return channel;
}

/** Loads only the authenticated host's approved asset manifest. SRI pins the bytes the browser executes. */
export class ClientModuleLoader {
  private readonly channel: Channel;
  private readonly modules = new Map<string, ClientExport & { generation: string }>();
  private readonly inflight = new Set<string>();
  private readonly installations = new Map<string, AbortController>();
  private readonly loads = new Set<AbortController>();
  private readonly disposers = new Set<() => void>();
  private closed = false;

  constructor(
    private readonly document: Document,
    private readonly hostModules: Readonly<Record<string, unknown>>
  ) {
    this.channel = acquireChannel(document);
  }

  private assetUrl(asset: ClientAsset): string {
    const url = new URL(asset.url, this.document.baseURI);
    if (
      url.origin !== new URL(this.document.baseURI).origin ||
      !url.pathname.startsWith('/api/v1/plugins/client-assets/') ||
      url.username ||
      url.password ||
      url.hash ||
      !/^sha256-[A-Za-z0-9+/]{43}=$/.test(asset.integrity)
    )
      throw new Error('Client asset is outside the authenticated content boundary');
    return url.href;
  }

  private read(
    descriptor: ClientModuleDescriptor,
    asset: ClientAsset,
    signal: AbortSignal
  ): Promise<Handoff> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const script = this.document.createElement('script');
      script.src = this.assetUrl(asset);
      script.integrity = asset.integrity;
      script.crossOrigin = 'use-credentials';
      script.async = true;
      let handoff: Handoff | undefined;
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        signal.removeEventListener('abort', canceled);
        this.channel.pending.delete(script);
        script.remove();
        if (error) reject(error);
        else if (!handoff) reject(new Error('Client script did not register its declared module'));
        else resolve(handoff);
      };
      const canceled = () => finish(new Error('Client module loading canceled'));
      const timeout = setTimeout(
        () => finish(new Error('Client module loading timed out')),
        15_000
      );
      this.channel.pending.set(script, (value) => {
        if (signal.aborted || this.closed) return;
        if (
          handoff ||
          !value ||
          value.id !== descriptor.moduleId ||
          typeof value.factory !== 'function' ||
          (asset.path === descriptor.entry ? value.chunk !== undefined : value.chunk !== asset.path)
        ) {
          finish(new Error('Client module registration differs from the approved asset'));
          return;
        }
        handoff = value;
      });
      signal.addEventListener('abort', canceled, { once: true });
      script.onload = () => finish();
      script.onerror = () =>
        finish(new Error('Client asset failed to load or failed integrity verification'));
      this.document.head.append(script);
    });
  }

  async load(
    descriptor: ClientModuleDescriptor,
    signal?: AbortSignal,
    visibility: 'shared' | 'installation' = 'shared',
    providers: ReadonlyMap<string, ClientExport> = this.modules
  ): Promise<{ exports: unknown; dispose(): void }> {
    descriptor = pluginClientModuleSchema.parse(descriptor);
    if (this.closed) throw new Error('Client module loader is closed');
    const shared = visibility === 'shared';
    if (!shared && (descriptor.format !== 'keeco-client-v1' || !descriptor.members?.length))
      throw new Error('An installation-local client requires declared members');
    if (
      this.installations.has(descriptor.installationId) ||
      (shared && (this.modules.has(descriptor.moduleId) || this.inflight.has(descriptor.moduleId)))
    )
      throw new Error('Client module has a conflicting active installation');
    const paths = new Set(descriptor.assets.map((asset) => asset.path));
    if (
      paths.size !== descriptor.assets.length ||
      !descriptor.assets.some((asset) => asset.path === descriptor.entry && asset.kind === 'script')
    )
      throw new Error('Client asset manifest has no unique entry');
    for (const asset of descriptor.assets) this.assetUrl(asset);
    const imports = new Map<string, unknown>();
    for (const [name, requirement] of clientRequirements(descriptor)) {
      if (!requirement.version && Object.hasOwn(this.hostModules, name)) continue;
      const provider = providers.get(name);
      if (provider && compatibleClient(requirement, provider.version))
        imports.set(name, provider.exports);
      else if (requirement.optional) imports.set(name, undefined);
      else throw new Error(`Client dependency is unavailable: ${name}`);
    }
    const lifetime = new AbortController();
    const canceled = () => dispose();
    signal?.addEventListener('abort', canceled, { once: true });
    this.loads.add(lifetime);
    this.installations.set(descriptor.installationId, lifetime);
    if (shared) this.inflight.add(descriptor.moduleId);
    const styles: HTMLStyleElement[] = [];
    let retained = false;
    const dispose = () => {
      lifetime.abort();
      signal?.removeEventListener('abort', canceled);
      this.loads.delete(lifetime);
      if (this.installations.get(descriptor.installationId) === lifetime)
        this.installations.delete(descriptor.installationId);
      for (const style of styles) style.remove();
      if (retained && this.modules.get(descriptor.moduleId)?.generation === descriptor.generation)
        this.modules.delete(descriptor.moduleId);
      retained = false;
      this.disposers.delete(dispose);
    };
    if (signal?.aborted) dispose();
    try {
      const scripts = descriptor.assets.filter((asset) => asset.kind === 'script');
      const values = await Promise.all(
        scripts.map((asset) => this.read(descriptor, asset, lifetime.signal))
      );
      lifetime.signal.throwIfAborted();
      const chunks = new Map(values.map((value) => [value.chunk ?? descriptor.entry, value]));
      const cache = new Map<string, unknown>();
      const evaluating = new Set<string>();
      const evaluate = (path: string): unknown => {
        if (cache.has(path)) return cache.get(path);
        if (evaluating.has(path)) throw new Error('Client chunk dependency cycle');
        const chunk = chunks.get(path);
        if (!chunk) throw new Error(`Client chunk is outside the approved manifest: ${path}`);
        evaluating.add(path);
        const require = ((name: string) => {
          lifetime.signal.throwIfAborted();
          if (name.startsWith('./')) return evaluate(name.slice(2));
          if (['react', 'react/jsx-runtime'].includes(name) || descriptor.external.includes(name)) {
            if (imports.has(name)) return imports.get(name);
            if (Object.hasOwn(this.hostModules, name)) return this.hostModules[name];
          }
          throw new Error(`Client module request is not supported: ${name}`);
        }) as Require;
        require.async = async (name) => require(name);
        const result = chunk.factory(require);
        cache.set(path, result);
        evaluating.delete(path);
        return result;
      };
      const exports = evaluate(descriptor.entry);
      for (const value of values) {
        const metadata = value.meta?.();
        for (const stylesheet of Object.values(metadata?.stylesheets ?? {})) {
          const style = this.document.createElement('style');
          style.textContent = stylesheet.text({
            asset: (path) => {
              const asset = descriptor.assets.find(
                (entry) => entry.path === path.replace(/^\.\//, '')
              );
              if (!asset) throw new Error('Stylesheet asset is outside the approved manifest');
              return this.assetUrl(asset);
            }
          });
          styles.push(style);
          this.document.head.append(style);
        }
      }
      lifetime.signal.throwIfAborted();
      if (shared) {
        this.modules.set(descriptor.moduleId, {
          generation: descriptor.generation,
          version: descriptor.version,
          exports
        });
        retained = true;
      }
      signal?.removeEventListener('abort', canceled);
      this.disposers.add(dispose);
      return { exports, dispose };
    } catch (error) {
      dispose();
      throw error;
    } finally {
      if (shared) this.inflight.delete(descriptor.moduleId);
    }
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    for (const load of this.loads) load.abort();
    for (const dispose of [...this.disposers]) dispose();
    if (--this.channel.owners === 0) {
      channels.delete(this.document);
      const window = this.document.defaultView as (Window & { __ModuleLoader__?: Facade }) | null;
      if (window?.__ModuleLoader__ === this.channel.facade) delete window.__ModuleLoader__;
    }
  }
}

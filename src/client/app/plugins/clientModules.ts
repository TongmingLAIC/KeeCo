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
  if (!window) throw new Error('客户端文档没有浏览器窗口');
  const current = channels.get(document);
  if (current && current.facade === window.__ModuleLoader__) {
    current.owners++;
    return current;
  }
  if (window.__ModuleLoader__ || current) throw new Error('已有客户端模块加载器拥有此文档');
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
      throw new Error('客户端资源不在已认证内容边界之内');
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
        else if (!handoff) reject(new Error('客户端脚本未注册其声明的模块'));
        else resolve(handoff);
      };
      const canceled = () => finish(new Error('客户端模块加载已取消'));
      const timeout = setTimeout(() => finish(new Error('客户端模块加载超时')), 15_000);
      this.channel.pending.set(script, (value) => {
        if (signal.aborted || this.closed) return;
        if (
          handoff ||
          !value ||
          value.id !== descriptor.moduleId ||
          typeof value.factory !== 'function' ||
          (asset.path === descriptor.entry ? value.chunk !== undefined : value.chunk !== asset.path)
        ) {
          finish(new Error('客户端模块注册与已批准的资产不一致'));
          return;
        }
        handoff = value;
      });
      signal.addEventListener('abort', canceled, { once: true });
      script.onload = () => finish();
      script.onerror = () => finish(new Error('客户端资源加载失败或完整性校验失败'));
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
    if (this.closed) throw new Error('客户端模块加载器已关闭');
    const shared = visibility === 'shared';
    if (!shared && (descriptor.format !== 'keeco-client-v1' || !descriptor.members?.length))
      throw new Error('安装本地客户端需要声明成员');
    if (
      this.installations.has(descriptor.installationId) ||
      (shared && (this.modules.has(descriptor.moduleId) || this.inflight.has(descriptor.moduleId)))
    )
      throw new Error('客户端模块存在冲突的活动安装');
    const paths = new Set(descriptor.assets.map((asset) => asset.path));
    if (
      paths.size !== descriptor.assets.length ||
      !descriptor.assets.some((asset) => asset.path === descriptor.entry && asset.kind === 'script')
    )
      throw new Error('客户端资产清单没有唯一入口');
    for (const asset of descriptor.assets) this.assetUrl(asset);
    const imports = new Map<string, unknown>();
    for (const [name, requirement] of clientRequirements(descriptor)) {
      if (!requirement.version && Object.hasOwn(this.hostModules, name)) continue;
      const provider = providers.get(name);
      if (provider && compatibleClient(requirement, provider.version))
        imports.set(name, provider.exports);
      else if (requirement.optional) imports.set(name, undefined);
      else throw new Error(`客户端依赖不可用：${name}`);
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
        if (evaluating.has(path)) throw new Error('客户端 chunk 依赖循环');
        const chunk = chunks.get(path);
        if (!chunk) throw new Error(`客户端 chunk 不在已批准清单内：${path}`);
        evaluating.add(path);
        const require = ((name: string) => {
          lifetime.signal.throwIfAborted();
          if (name.startsWith('./')) return evaluate(name.slice(2));
          if (['react', 'react/jsx-runtime'].includes(name) || descriptor.external.includes(name)) {
            if (imports.has(name)) return imports.get(name);
            if (Object.hasOwn(this.hostModules, name)) return this.hostModules[name];
          }
          throw new Error(`不支持的客户端模块请求：${name}`);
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
              if (!asset) throw new Error('样式表资产不在已批准清单内');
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

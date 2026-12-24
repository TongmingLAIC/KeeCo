import { RouteError, type HostRoute } from '@keeco/contracts/host-route';
import {
  KernelRefusal,
  type CallSource,
  type KernelCalls,
  type KernelInstallation,
  type KernelPort
} from '@keeco/harness/kernel';
import type { Call, KernelErrorCode, Routes } from '@keeco/kernel-api';
import { pluginOf, type KernelAdmission } from './kernel-admission.js';
import type { Installations } from './kernel-shipped.js';

/** A mounted route as a host serves it: the host states who asks, the handler runs as one Call. */
export type ServedRoute = HostRoute<CallSource>;
export interface KernelRouteTarget {
  /** Rejects a route the host already serves itself. The result withdraws it. */
  add(route: ServedRoute): () => void;
}

interface Mounted {
  readonly route: ServedRoute;
  readonly segments: readonly string[];
  withdraw(): void;
}
type Contract = Omit<HostRoute<Call>, 'handler'>;
interface Serving {
  readonly calls: KernelCalls;
  readonly handler: HostRoute<Call>['handler'];
}
const shape = ({ method, path }: Pick<Contract, 'method' | 'path'>) =>
  `${method} ${path.replace(/:[^/]+/g, ':')}`;

const refusals: Record<KernelErrorCode, readonly [status: number, message: string]> = {
  unavailable: [503, '当前设备不支持这项操作。'],
  denied: [403, '没有权限执行这项操作。'],
  connection_required: [409, '请先完成连接。'],
  approval_required: [409, '请先确认这项操作。'],
  withdrawn: [503, '插件已停止，请重试。'],
  budget_exceeded: [429, '已达到用量上限。'],
  conflict: [409, '内容已发生变化，请刷新后重试。'],
  outcome_unknown: [502, '无法确认操作结果，请先查看实际状态。']
};
/** A refusal as its caller sees it. The host's admission may state its own status and words. */
function refusal(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const kernel = error instanceof KernelRefusal ? error : undefined;
  const stated = 'applicationPublicMessage' in error && 'statusCode' in error;
  if (!kernel && !stated) return error;
  const [status, message] = refusals[kernel?.code ?? 'denied'];
  return new RouteError(
    stated ? Number(error.statusCode) : status,
    kernel?.code ?? 'denied',
    stated ? String(error.applicationPublicMessage) : message
  );
}

/** The `routes` capability of a host composition. */
export class KernelRoutes implements KernelPort<'routes'> {
  private readonly mounted = new Set<Mounted>();
  /** The handlers that running plugins mounted for the routes their release states. */
  private readonly serving = new Map<string, Serving>();
  private target: KernelRouteTarget | undefined;
  constructor(
    private readonly installations: Installations,
    private readonly admission: () => KernelAdmission | undefined
  ) {
    for (const { packageKey, routes = [] } of installations.shipped)
      for (const contract of routes)
        this.add(packageKey, contract, async () => {
          await installations.enter(packageKey);
          const serving = this.serving.get(contract.operation);
          if (!serving)
            throw new KernelRefusal('unavailable', `${contract.operation} has no handler`);
          return serving;
        });
  }

  connect(target: KernelRouteTarget): void {
    if (this.target) throw new Error('kernel routes are already connected');
    for (const entry of this.mounted) entry.withdraw = target.add(entry.route);
    this.target = target;
  }

  private add(plugin: string, contract: Contract, serving: () => Promise<Serving>): Mounted {
    const { operation, path, capability: permission } = contract;
    if (!path.startsWith('/api/v1/')) throw new Error(`route ${path} is outside /api/v1/`);
    for (const { route } of this.mounted)
      if (route.operation === operation || shape(route) === shape(contract))
        throw new Error(`route ${contract.method} ${path} is already mounted`);
    const route: ServedRoute = {
      ...contract,
      handler: async (source, input) => {
        const handle = async (served: CallSource) => {
          const { calls, handler } = await serving();
          return calls.run(served, (call) => handler(call, input));
        };
        try {
          if (permission === undefined) return await handle(source);
          const admission = this.admission();
          if (!admission)
            throw new KernelRefusal('unavailable', 'This host cannot check permissions.');
          const served = { ...source, permission };
          return await admission.admit({ plugin, source: served }, () => handle(served));
        } catch (error) {
          throw refusal(error);
        }
      }
    };
    const row = {
      route,
      segments: path.split('/'),
      withdraw: this.target?.add(route) ?? (() => {})
    };
    this.mounted.add(row);
    return row;
  }

  open(installation: KernelInstallation): Routes {
    const { entry, calls } = installation;
    const plugin = pluginOf(installation);
    const stated = new Map(
      this.installations.release(plugin)?.routes?.map((route) => [route.operation, shape(route)])
    );
    return {
      mount: (routes) =>
        entry.effect(() => {
          const undo: (() => void)[] = [];
          const release = () => {
            for (const step of undo.splice(0)) step();
          };
          try {
            for (const { handler, ...contract } of routes) {
              const { operation, capability } = contract;
              if (capability !== undefined && !this.admission())
                throw new KernelRefusal(
                  'unavailable',
                  `${operation}: this host cannot check a route's capability`
                );
              const serving = { calls, handler };
              if (stated.get(operation) === shape(contract)) {
                if (this.serving.has(operation))
                  throw new Error(`route ${operation} is already mounted`);
                this.serving.set(operation, serving);
                undo.push(() => this.serving.delete(operation));
              } else {
                const row = this.add(plugin, contract, async () => serving);
                undo.push(() => {
                  this.mounted.delete(row);
                  row.withdraw();
                });
              }
            }
          } catch (error) {
            release();
            throw error;
          }
          return release;
        }, 'kernel routes')
    };
  }

  /** The most specific mounted route for an HTTP request. */
  match(
    method: string,
    pathname: string
  ): { route: ServedRoute; params: Record<string, string> } | null {
    if (!this.mounted.size) return null;
    const given = pathname.split('/');
    let best: { row: Mounted; rank: string } | undefined;
    for (const row of this.mounted) {
      if (row.route.method !== method || row.segments.length !== given.length) continue;
      if (!row.segments.every((part, i) => (part[0] === ':' ? given[i] !== '' : part === given[i])))
        continue;
      const rank = row.segments.map((part) => (part[0] === ':' ? '1' : '0')).join('');
      if (!best || rank < best.rank) best = { row, rank };
    }
    if (!best) return null;
    const params: Record<string, string> = {};
    try {
      best.row.segments.forEach((part, i) => {
        if (part[0] === ':') params[part.slice(1)] = decodeURIComponent(given[i]!);
      });
    } catch {
      return null;
    }
    return { route: best.row.route, params };
  }
}

import { RouteError, type HostRoute } from '@keeco/contracts/host-route';
import type { CallSource, KernelInstallation, KernelPort } from '@keeco/harness/kernel';
import { KernelRefusal } from '@keeco/harness/kernel';
import type { KernelErrorCode, Routes } from '@keeco/kernel-api';
import { pluginOf, type KernelAdmission } from './kernel-admission.js';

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
const shape = ({ method, path }: Pick<ServedRoute, 'method' | 'path'>) =>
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

/** The `routes` capability of a host composition. */
export class KernelRoutes implements KernelPort<'routes'> {
  private readonly mounted = new Set<Mounted>();
  private target: KernelRouteTarget | undefined;
  constructor(private readonly admission: () => KernelAdmission | undefined = () => undefined) {}

  connect(target: KernelRouteTarget): void {
    if (this.target) throw new Error('kernel routes are already connected');
    for (const entry of this.mounted) entry.withdraw = target.add(entry.route);
    this.target = target;
  }

  open(installation: KernelInstallation): Routes {
    const { entry, calls } = installation;
    return {
      mount: (routes) =>
        entry.effect(() => {
          const added: Mounted[] = [];
          const release = () => {
            for (const row of added.splice(0)) {
              this.mounted.delete(row);
              row.withdraw();
            }
          };
          try {
            for (const definition of routes) {
              if (!definition.path.startsWith('/api/v1/'))
                throw new Error(`route ${definition.path} is outside /api/v1/`);
              const permission = definition.capability;
              if (permission !== undefined && !this.admission())
                throw new KernelRefusal(
                  'unavailable',
                  `${definition.operation}: this host cannot check a route's capability`
                );
              for (const other of this.mounted)
                if (
                  other.route.operation === definition.operation ||
                  shape(other.route) === shape(definition)
                )
                  throw new Error(
                    `route ${definition.method} ${definition.path} is already mounted`
                  );
              const route: ServedRoute = {
                ...definition,
                handler: async (source, input) => {
                  try {
                    const handle = (served: CallSource) =>
                      calls.run(served, (call) => definition.handler(call, input));
                    if (permission === undefined) return await handle(source);
                    const admission = this.admission();
                    if (!admission)
                      throw new KernelRefusal('unavailable', 'This host cannot check permissions.');
                    const served = { ...source, permission };
                    return await admission.admit(
                      { plugin: pluginOf(installation), source: served },
                      () => handle(served)
                    );
                  } catch (error) {
                    if (!(error instanceof KernelRefusal)) throw error;
                    const [status, message] = refusals[error.code];
                    throw new RouteError(status, error.code, message);
                  }
                }
              };
              const row = {
                route,
                segments: route.path.split('/'),
                withdraw: this.target?.add(route) ?? (() => {})
              };
              added.push(row);
              this.mounted.add(row);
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

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import {
  availableParallelism,
  cpus,
  freemem,
  hostname,
  loadavg,
  release,
  totalmem,
  uptime as hostUptime
} from 'node:os';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseMonitor } from '@keeco/storage';

/** Real-time service catalog and metric sampling for the operations console.
 * Every value comes from a live source (os/process/SQL/Docker); unavailable
 * sources are reported as such and never replaced with synthetic data. The
 * in-memory series buffer is a monitoring cache with an explicit coverage
 * window — it is not an execution ledger and survives nothing. */

const execute = promisify(execFile);

const SAMPLE_INTERVAL_MS = 15_000;
const RETENTION_MS = 6 * 60 * 60 * 1000;
const MAX_POINTS = 1600;
const CATALOG_TTL_MS = 10_000;

export type ServiceStatus = 'ok' | 'unknown' | 'error';

export interface MetricDefinition {
  key: string;
  title: string;
  unit: '%' | 'MB' | 'count' | 'qps' | 'b/s' | 'duration';
  group: 'main' | 'more';
}

export interface HostMeta {
  kind: 'host';
  hostname: string;
  os: string;
  kernel: string;
  cpuCount: number;
  memTotal: number;
  uptime: number;
  deployedServices?: string[];
}

export interface ProcessMeta {
  kind: 'process';
  pid: number;
  startedAt: string;
  rss: number;
  cmdline: string;
}

export interface ContainerMeta {
  kind: 'container';
  containerName: string;
  image: string;
  state: string;
  status: string;
  created: string;
  restartCount: number;
  ports: Array<{ ip?: string; privatePort: number; publicPort?: number; type: string }>;
  dbVersion?: string;
  dbStartedAt?: string;
}

export interface DatabaseMeta {
  kind: 'database';
  version: string | null;
  startedAt: string | null;
}

export type ServiceMeta =
  HostMeta | ProcessMeta | ContainerMeta | DatabaseMeta | { kind: 'unknown' };

export interface OpsService {
  id: string;
  name: string;
  type: string;
  status: ServiceStatus;
  statusReason?: string;
  lastSampleAt?: string | null;
  meta: ServiceMeta | null;
  metrics: MetricDefinition[];
}

interface Series {
  points: Array<[number, number]>;
}

interface ServiceCollectionState {
  status: ServiceStatus;
  reason?: string;
  at: number;
}

interface DockerContainerRow {
  ID: string;
  Names: string;
  Image: string;
  State: string;
  Status: string;
  CreatedAt: string;
  Labels: string;
  Ports: string;
}

interface DockerStatsRow {
  Name: string;
  CPUPerc: string;
  MemUsage: string;
  MemPerc: string;
}

interface DockerInspection {
  restartCount: number;
  created: string;
  startedAt: string | null;
}

const NODE_METRICS_BASE: MetricDefinition[] = [
  { key: 'cpu', title: 'CPU 使用率', unit: '%', group: 'main' },
  { key: 'mem', title: '内存使用率', unit: '%', group: 'main' },
  { key: 'disk', title: '磁盘使用率', unit: '%', group: 'main' },
  { key: 'load1', title: '系统负载（1 分钟）', unit: 'count', group: 'more' },
  { key: 'net', title: '网络吞吐（收+发）', unit: 'b/s', group: 'more' },
  { key: 'uptime', title: '开机时长', unit: 'duration', group: 'more' }
];

// /proc-backed metrics only exist on Linux hosts; on other platforms they are
// omitted from the catalog instead of being shown as permanently empty cards.
const NODE_METRICS_LINUX: MetricDefinition[] = [
  { key: 'ctx', title: '上下文切换', unit: 'qps', group: 'more' },
  { key: 'intr', title: '中断速率', unit: 'qps', group: 'more' },
  { key: 'tcp', title: 'TCP 连接数', unit: 'count', group: 'more' },
  { key: 'fds', title: '文件描述符使用率', unit: '%', group: 'more' },
  { key: 'memactive', title: '活跃内存', unit: 'MB', group: 'more' },
  { key: 'memcache', title: '页缓存', unit: 'MB', group: 'more' },
  { key: 'tcpalloc', title: 'TCP 套接字分配', unit: 'count', group: 'more' },
  { key: 'diskbusy', title: '磁盘 IO 繁忙率', unit: '%', group: 'more' }
];

const API_METRICS: MetricDefinition[] = [
  { key: 'cpu', title: '进程 CPU 使用率', unit: '%', group: 'main' },
  { key: 'rss', title: '内存 RSS', unit: 'MB', group: 'main' },
  { key: 'heap', title: '堆内存', unit: 'MB', group: 'main' },
  { key: 'uptime', title: '进程运行时长', unit: 'duration', group: 'more' }
];

const CONTAINER_METRICS: MetricDefinition[] = [
  { key: 'cpu', title: 'CPU 使用率', unit: '%', group: 'main' },
  { key: 'mem', title: '内存使用', unit: 'MB', group: 'main' },
  { key: 'uptime', title: '运行时长', unit: 'duration', group: 'more' },
  { key: 'restarts', title: '重启次数', unit: 'count', group: 'more' }
];

function label(composeService: string, image: string): string {
  if (composeService) return composeService;
  const base = image.split('/').pop() ?? image;
  return base.split(':')[0] || base || 'container';
}

function parseLabels(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of raw.split(',')) {
    const index = pair.indexOf('=');
    if (index > 0) out[pair.slice(0, index)] = pair.slice(index + 1);
  }
  return out;
}

/** Human size "12.4MiB" / "1.02GB" → bytes; null when unparseable. */
function parseSize(value: string): number | null {
  const match = /^([\d.]+)\s*([kKmMgGtT])i?B?$/i.exec(value.trim());
  if (!match) return null;
  const size = Number(match[1]);
  const unit = match[2];
  if (!Number.isFinite(size) || unit === undefined) return null;
  const factor = { k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 }[unit.toLowerCase()];
  if (factor === undefined) return null;
  return size * factor;
}

function parsePorts(raw: string): ContainerMeta['ports'] {
  const ports: ContainerMeta['ports'] = [];
  for (const part of raw.split(', ')) {
    if (!part) continue;
    // Forms: "0.0.0.0:5432->5432/tcp", "5432/tcp", "::1:5432->5432/tcp"
    const mapping = /^(?:([^\s:]+|\[[^\]]+\])):(\d+)->(\d+)\/(\w+)$/.exec(part);
    if (mapping && mapping[1] !== undefined) {
      ports.push({
        ip: mapping[1],
        publicPort: Number(mapping[2]),
        privatePort: Number(mapping[3]),
        type: mapping[4] ?? 'tcp'
      });
      continue;
    }
    const exposed = /^(\d+)\/(\w+)$/.exec(part);
    if (exposed) {
      ports.push({ privatePort: Number(exposed[1]), type: exposed[2] ?? 'tcp' });
    }
  }
  return ports;
}

async function runDocker(args: string[]): Promise<string> {
  const result = await execute('docker', args, {
    timeout: 8_000,
    killSignal: 'SIGKILL',
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true
  });
  return result.stdout;
}

export interface ServiceMonitorOptions {
  database: DatabaseMonitor;
}

export function createServiceMonitorStore({ database }: ServiceMonitorOptions) {
  const isLinux = process.platform === 'linux';
  const series = new Map<string, Map<string, Series>>();
  const collection = new Map<string, ServiceCollectionState>();
  let catalog: { at: number; services: OpsService[] } | null = null;
  let dockerAvailable = true;
  let dockerReason: string | null = null;
  let since: number | null = null;
  let lastSampleAt: number | null = null;
  let started = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let firstRound: Promise<void> | null = null;

  // Deltas for rate metrics
  let prevCpu: { idle: number; total: number } | null = null;
  let prevNet: { bytes: number; at: number } | null = null;
  let prevCtx: { count: number; at: number } | null = null;
  let prevIntr: { count: number; at: number } | null = null;
  let prevProcCpu: { usage: number; at: number } | null = null;
  const procStartedAt = Date.now() - process.uptime() * 1000;

  const append = (serviceId: string, key: string, at: number, value: number) => {
    let perService = series.get(serviceId);
    if (!perService) {
      perService = new Map();
      series.set(serviceId, perService);
    }
    let entry = perService.get(key);
    if (!entry) {
      entry = { points: [] };
      perService.set(key, entry);
    }
    const points = entry.points;
    const last = points[points.length - 1];
    if (last && last[0] === at) points[points.length - 1] = [at, value];
    else points.push([at, value]);
    const cutoff = at - RETENTION_MS / 1000;
    while (points.length > MAX_POINTS || (points[0] && points[0][0] < cutoff)) points.shift();
  };

  const mark = (serviceId: string, status: ServiceStatus, reason?: string) => {
    collection.set(serviceId, {
      status,
      ...(reason === undefined ? {} : { reason }),
      at: Math.floor(Date.now() / 1000)
    });
  };

  // ---- live sources -------------------------------------------------------

  const readHost = async (): Promise<Record<string, number>> => {
    const values: Record<string, number> = {};
    const times = cpus().reduce(
      (acc, cpu) => ({
        idle: acc.idle + cpu.times.idle,
        total:
          acc.total +
          cpu.times.user +
          cpu.times.nice +
          cpu.times.sys +
          cpu.times.idle +
          cpu.times.irq
      }),
      { idle: 0, total: 0 }
    );
    if (prevCpu) {
      const idle = times.idle - prevCpu.idle;
      const total = times.total - prevCpu.total;
      if (total > 0) values['cpu'] = Math.max(0, Math.min(100, (1 - idle / total) * 100));
    }
    prevCpu = times;
    const totalMem = totalmem();
    if (totalMem > 0) values['mem'] = ((totalMem - freemem()) / totalMem) * 100;
    values['load1'] = loadavg()[0] ?? 0;
    values['uptime'] = hostUptime();
    try {
      const df = await execute('df', ['-k', '/'], { timeout: 3_000, windowsHide: true });
      const columns = df.stdout.trim().split('\n').pop()!.split(/\s+/);
      const totalKb = Number(columns[1]);
      const usedKb = Number(columns[2]);
      if (totalKb > 0) values['disk'] = (usedKb / totalKb) * 100;
    } catch {
      // df unavailable on this host: metric stays absent, never synthesized
    }
    try {
      let bytes: number | null = null;
      if (isLinux) {
        const netDev = await readFile('/proc/net/dev', 'utf8');
        bytes = 0;
        for (const line of netDev.split('\n').slice(2)) {
          const [name, rest] = line.split(':');
          if (!rest || (name ?? '').trim() === 'lo') continue;
          const fields = rest.trim().split(/\s+/);
          const received = Number(fields[0]);
          const sent = Number(fields[8]);
          if (Number.isFinite(received) && Number.isFinite(sent)) bytes += received + sent;
        }
      } else if (process.platform === 'darwin') {
        const netstat = await execute('netstat', ['-ib'], { timeout: 3_000, windowsHide: true });
        bytes = 0;
        for (const line of netstat.stdout.trim().split('\n').slice(1)) {
          const fields = line.trim().split(/\s+/);
          const name = fields[0] ?? '';
          if (name.startsWith('lo') || name.startsWith('awdl')) continue;
          const received = Number(fields[6]);
          const sent = Number(fields[9]);
          if (Number.isFinite(received) && Number.isFinite(sent)) bytes += received + sent;
        }
      }
      const now = Date.now();
      if (bytes !== null) {
        if (prevNet) {
          const seconds = (now - prevNet.at) / 1000;
          const delta = bytes - prevNet.bytes;
          if (seconds > 0 && delta >= 0) values['net'] = delta / seconds;
        }
        prevNet = { bytes, at: now };
      }
    } catch {
      // network counters unavailable: metric stays absent
    }
    if (isLinux) {
      try {
        const stat = await readFile('/proc/stat', 'utf8');
        const byName = new Map(
          stat
            .split('\n')
            .filter((line) => line.includes(' '))
            .map((line) => {
              const [name, ...rest] = line.trim().split(/\s+/);
              return [name, rest.map(Number)] as const;
            })
        );
        const now = Date.now();
        const ctxt = byName.get('ctxt')?.[0];
        if (ctxt !== undefined) {
          if (prevCtx) {
            const seconds = (now - prevCtx.at) / 1000;
            const delta = ctxt - prevCtx.count;
            if (seconds > 0 && delta >= 0) values['ctx'] = delta / seconds;
          }
          prevCtx = { count: ctxt, at: now };
        }
        const intr = byName.get('intr')?.[0];
        if (intr !== undefined) {
          if (prevIntr) {
            const seconds = (now - prevIntr.at) / 1000;
            const delta = intr - prevIntr.count;
            if (seconds > 0 && delta >= 0) values['intr'] = delta / seconds;
          }
          prevIntr = { count: intr, at: now };
        }
        const memInfo = await readFile('/proc/meminfo', 'utf8');
        const mem = new Map(
          memInfo
            .split('\n')
            .filter(Boolean)
            .map((line) => {
              const [name, value] = line.split(':');
              return [(name ?? '').trim(), Number((value ?? '').split(/\s+/)[0]) * 1024] as const;
            })
        );
        const active = mem.get('Active');
        if (active !== undefined) values['memactive'] = active / 1048576;
        const cached = mem.get('Cached');
        if (cached !== undefined) values['memcache'] = cached / 1048576;
        const sockstat = await readFile('/proc/net/sockstat', 'utf8');
        const tcpLine = sockstat.split('\n').find((line) => line.startsWith('Tcp:'));
        if (tcpLine) {
          const established = Number(/estab=(\d+)/.exec(tcpLine)?.[1]);
          if (Number.isFinite(established)) values['tcp'] = established;
          const alloc = Number(/alloc=(\d+)/.exec(tcpLine)?.[1]);
          if (Number.isFinite(alloc)) values['tcpalloc'] = alloc;
        }
        const fileNr = await readFile('/proc/sys/fs/file-nr', 'utf8');
        const [allocated, , maximum] = fileNr.trim().split(/\s+/).map(Number);
        if ((maximum ?? 0) > 0) values['fds'] = ((allocated ?? 0) / maximum!) * 100;
        const diskstats = await readFile('/proc/diskstats', 'utf8');
        let busy = 0;
        for (const line of diskstats.split('\n')) {
          const fields = line.trim().split(/\s+/);
          const name = fields[2] ?? '';
          if (!/^(sd|vd|xv|nvme|hd)/.test(name)) continue;
          busy += Number(fields[12]) / 1000;
        }
        values['diskbusy'] = busy * 100;
      } catch {
        // /proc reads failed this round: linux-only metrics stay absent
      }
    }
    return values;
  };

  const readProcess = (): Record<string, number> => {
    const values: Record<string, number> = {};
    const usage = process.cpuUsage();
    const now = Date.now();
    if (prevProcCpu) {
      const seconds = (now - prevProcCpu.at) / 1000;
      const delta = (usage.user + usage.system - prevProcCpu.usage) / 1_000_000;
      if (seconds > 0) values['cpu'] = Math.max(0, (delta / seconds) * 100);
    }
    prevProcCpu = { usage: usage.user + usage.system, at: now };
    values['rss'] = process.memoryUsage().rss / 1048576;
    values['heap'] = process.memoryUsage().heapUsed / 1048576;
    values['uptime'] = process.uptime();
    return values;
  };

  const listDockerContainers = async (): Promise<DockerContainerRow[]> => {
    const output = await runDocker(['ps', '-a', '--format', '{{json .}}']);
    return output
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as DockerContainerRow);
  };

  const readDockerStats = async (): Promise<Map<string, DockerStatsRow>> => {
    const output = await runDocker(['stats', '--no-stream', '--format', '{{json .}}']);
    const rows = new Map<string, DockerStatsRow>();
    for (const line of output.trim().split('\n').filter(Boolean)) {
      const row = JSON.parse(line) as DockerStatsRow;
      if (row.Name) rows.set(row.Name, row);
    }
    return rows;
  };

  const inspectDocker = async (ids: string[]): Promise<Map<string, DockerInspection>> => {
    const out = new Map<string, DockerInspection>();
    if (ids.length === 0) return out;
    const output = await runDocker(['inspect', ...ids, '--format', '{{json .}}']);
    const lines = output.trim().split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const info = JSON.parse(line) as {
          Id?: string;
          RestartCount?: number;
          Created?: string;
          State?: { StartedAt?: string };
        };
        if (!info.Id) continue;
        out.set(info.Id, {
          restartCount: info.RestartCount ?? 0,
          created: info.Created ?? '',
          startedAt: info.State?.StartedAt ?? null
        });
      } catch {
        // skip unparseable inspection rows
      }
    }
    return out;
  };

  // ---- catalog ------------------------------------------------------------

  const buildCatalog = async (): Promise<OpsService[]> => {
    const services: OpsService[] = [];
    services.push({
      id: 'node',
      name: 'node',
      type: 'node',
      status: 'ok',
      meta: {
        kind: 'host',
        hostname: hostname(),
        os: `${process.platform === 'darwin' ? 'macOS' : process.platform}`,
        kernel: release(),
        cpuCount: availableParallelism(),
        memTotal: totalmem(),
        uptime: hostUptime()
      },
      metrics: isLinux ? [...NODE_METRICS_BASE, ...NODE_METRICS_LINUX] : NODE_METRICS_BASE
    });
    services.push({
      id: 'api',
      name: 'api',
      type: 'api',
      status: 'ok',
      meta: {
        kind: 'process',
        pid: process.pid,
        startedAt: new Date(procStartedAt).toISOString(),
        rss: process.memoryUsage().rss,
        cmdline: process.argv.join(' ')
      },
      metrics: API_METRICS
    });

    let dbVersion: string | null = null;
    let dbStartedAt: string | null = null;
    let dbOk = true;
    let dbReason: string | null = null;
    try {
      const metadata = await database.metadata();
      dbVersion = metadata.version;
      dbStartedAt = metadata.startedAt;
    } catch (cause) {
      dbOk = false;
      dbReason = cause instanceof Error ? cause.message : '数据库连接失败';
    }

    const containers = await listDockerContainers().then(
      (rows) => rows,
      (cause: unknown) => {
        dockerAvailable = false;
        dockerReason =
          cause instanceof Error &&
          'code' in cause &&
          (cause as { code?: string }).code === 'ENOENT'
            ? '当前宿主未安装 Docker。'
            : '无法连接 Docker，容器状态与容器指标不可用。';
        return [] as DockerContainerRow[];
      }
    );
    if (containers.length > 0 || dockerAvailable) {
      dockerAvailable = true;
      dockerReason = null;
    }
    const inspections = await inspectDocker(containers.map((row) => row.ID)).catch(() => {
      dockerAvailable = false;
      dockerReason = '无法读取容器详情，容器元数据不可用。';
      return new Map<string, { restartCount: number; created: string; startedAt: string | null }>();
    });

    const deployedServices: string[] = [];
    for (const row of containers) {
      const labels = parseLabels(row.Labels);
      const composeService = labels['com.docker.compose.service'] ?? '';
      if (composeService) deployedServices.push(composeService);
    }
    const hostMeta = services[0]!.meta as HostMeta;
    hostMeta.deployedServices = [...new Set(deployedServices)].sort();

    const findContainer = (composeService: string): DockerContainerRow | undefined =>
      containers.find((row) => {
        const labels = parseLabels(row.Labels);
        return labels['com.docker.compose.service'] === composeService;
      });

    // The application database, enriched with its container when visible
    const pgContainer = database.containerServices.map(findContainer).find(Boolean);
    const pgInspection = pgContainer ? inspections.get(pgContainer.ID) : undefined;
    services.push({
      id: database.id,
      name: database.id,
      type: database.id,
      status: dbOk ? 'ok' : 'error',
      ...(dbOk ? {} : { statusReason: dbReason ?? '数据库连接失败' }),
      meta: dbOk
        ? pgContainer
          ? {
              kind: 'container',
              containerName: pgContainer.Names.split('\n')[0] ?? '',
              image: pgContainer.Image,
              state: pgContainer.State,
              status: pgContainer.Status,
              created: pgInspection?.created ?? pgContainer.CreatedAt,
              restartCount: pgInspection?.restartCount ?? 0,
              ports: parsePorts(pgContainer.Ports),
              ...(dbVersion === null ? {} : { dbVersion }),
              ...(dbStartedAt === null ? {} : { dbStartedAt })
            }
          : {
              kind: 'database',
              version: dbVersion,
              startedAt: dbStartedAt
            }
        : { kind: 'unknown' },
      metrics: database.metrics
    });

    // Remaining compose containers become their own services (redis, edge, ...)
    for (const row of containers) {
      const labels = parseLabels(row.Labels);
      const composeService = labels['com.docker.compose.service'] ?? '';
      const id = composeService || row.ID;
      if (database.containerServices.includes(id) || id === 'api') continue;
      const inspection = inspections.get(row.ID);
      services.push({
        id: `container:${id}`,
        name: label(composeService, row.Image),
        type: composeService || 'container',
        status: inspection ? 'ok' : 'unknown',
        ...(inspection ? {} : { statusReason: '未获取到容器详情' }),
        meta: {
          kind: 'container',
          containerName: row.Names.split('\n')[0] ?? '',
          image: row.Image,
          state: row.State,
          status: row.Status,
          created: inspection?.created ?? row.CreatedAt,
          restartCount: inspection?.restartCount ?? 0,
          ports: parsePorts(row.Ports)
        },
        metrics: CONTAINER_METRICS
      });
    }

    return services;
  };

  const getCatalog = async (): Promise<OpsService[]> => {
    if (catalog && Date.now() - catalog.at < CATALOG_TTL_MS) return catalog.services;
    const services = await buildCatalog();
    catalog = { at: Date.now(), services };
    return services;
  };

  // ---- sampling -----------------------------------------------------------

  const sampleOnce = async () => {
    const at = Math.floor(Date.now() / 1000);
    since ??= at;
    const services = await getCatalog().catch(() => [] as OpsService[]);
    try {
      const values = await readHost();
      for (const [key, value] of Object.entries(values)) {
        if (Number.isFinite(value)) append('node', key, at, value);
      }
      mark('node', 'ok');
    } catch (cause) {
      mark('node', 'error', cause instanceof Error ? cause.message : '宿主指标采集失败');
    }
    try {
      for (const [key, value] of Object.entries(readProcess())) {
        if (Number.isFinite(value)) append('api', key, at, value);
      }
      mark('api', 'ok');
    } catch (cause) {
      mark('api', 'error', cause instanceof Error ? cause.message : '进程指标采集失败');
    }
    try {
      const values = await database.sample();
      for (const [key, value] of Object.entries(values)) {
        if (Number.isFinite(value)) append(database.id, key, at, value);
      }
      mark(database.id, 'ok');
    } catch (cause) {
      mark(database.id, 'error', cause instanceof Error ? cause.message : '数据库指标采集失败');
    }
    const containerServices = services.filter((service) => service.id.startsWith('container:'));
    if (containerServices.length > 0) {
      try {
        const stats = await readDockerStats();
        for (const service of containerServices) {
          const meta = service.meta as ContainerMeta | null;
          const row = meta ? stats.get(meta.containerName) : undefined;
          if (!row || !meta) {
            mark(service.id, 'unknown', '未获取到容器资源统计');
            continue;
          }
          const cpu = Number.parseFloat(row.CPUPerc);
          if (Number.isFinite(cpu)) append(service.id, 'cpu', at, cpu);
          const mem = parseSize(row.MemUsage.split('/')[0] ?? '');
          if (mem !== null) append(service.id, 'mem', at, mem / 1048576);
          const startedAt = meta.created ? Date.parse(meta.created) : NaN;
          if (Number.isFinite(startedAt)) append(service.id, 'uptime', at, at - startedAt / 1000);
          append(service.id, 'restarts', at, meta.restartCount);
          mark(service.id, 'ok');
        }
      } catch {
        for (const service of containerServices) {
          mark(service.id, 'error', '容器指标采集失败');
        }
      }
    }
    lastSampleAt = at;
  };

  const ensureSampling = () => {
    if (started) return;
    started = true;
    timer = setInterval(() => {
      void sampleOnce().catch(() => undefined);
    }, SAMPLE_INTERVAL_MS);
    timer.unref?.();
    firstRound = sampleOnce().catch(() => undefined);
  };

  const snapshot = (serviceId: string, from: number, to: number, maxPoints = 720) => {
    const perService = series.get(serviceId);
    const out: Record<string, Array<[number, number]>> = {};
    if (!perService) return out;
    for (const [key, entry] of perService) {
      const points = entry.points.filter((point) => point[0] >= from && point[0] <= to);
      if (points.length <= maxPoints) {
        out[key] = points;
        continue;
      }
      const bucket = (points.length - 1) / maxPoints;
      const reduced: Array<[number, number]> = [];
      for (let index = 0; index < maxPoints; index += 1) {
        const start = Math.floor(index * bucket);
        const end = Math.min(points.length, Math.floor((index + 1) * bucket) + 1);
        let sum = 0;
        let count = 0;
        for (let cursor = start; cursor < end; cursor += 1) {
          sum += points[cursor]![1];
          count += 1;
        }
        if (count > 0) reduced.push([points[start]![0], sum / count]);
      }
      out[key] = reduced;
    }
    return out;
  };

  const statusOf = (serviceId: string): ServiceCollectionState => {
    const state = collection.get(serviceId);
    if (state) return state;
    const known = series.has(serviceId);
    return { status: known ? 'ok' : 'unknown', at: 0 };
  };

  const mergeStatuses = (services: OpsService[]): OpsService[] =>
    services.map((service): OpsService => {
      const state = statusOf(service.id);
      // The database service catalog state (connection failure) wins over sampling state.
      if (service.id === database.id && service.status === 'error') return service;
      return {
        ...service,
        lastSampleAt: state.at ? new Date(state.at * 1000).toISOString() : null,
        status: state.status,
        ...(state.reason === undefined ? {} : { statusReason: state.reason })
      };
    });

  return {
    ensureSampling,
    close() {
      if (timer) clearInterval(timer);
    },
    async services(): Promise<OpsService[]> {
      ensureSampling();
      await firstRound;
      return mergeStatuses(await getCatalog());
    },
    async metrics(serviceId: string, from: number, to: number) {
      ensureSampling();
      await firstRound;
      const state = statusOf(serviceId);
      return {
        service: serviceId,
        from,
        to,
        status: state.status,
        ...(state.reason === undefined ? {} : { statusReason: state.reason }),
        since: since === null ? null : new Date(since * 1000).toISOString(),
        lastSampleAt: lastSampleAt === null ? null : new Date(lastSampleAt * 1000).toISOString(),
        series: snapshot(serviceId, from, to)
      };
    },
    monitoring() {
      return {
        available: started,
        intervalMs: SAMPLE_INTERVAL_MS,
        reason: started ? null : '监控采集尚未启动。',
        since: since === null ? null : new Date(since * 1000).toISOString(),
        lastSampleAt: lastSampleAt === null ? null : new Date(lastSampleAt * 1000).toISOString()
      };
    },
    docker() {
      return { available: dockerAvailable, reason: dockerReason };
    }
  };
}

export type ServiceMonitorStore = ReturnType<typeof createServiceMonitorStore>;

export interface ServiceMonitorRouteOptions {
  database: DatabaseMonitor;
  authorize: (actor: { tenantId: string; userId: string }, permission: string) => Promise<boolean>;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
}

export function registerServiceMonitorRoutes(
  app: FastifyInstance,
  options: ServiceMonitorRouteOptions
): ServiceMonitorStore {
  const store = createServiceMonitorStore({ database: options.database });
  app.addHook('onClose', async () => store.close());
  const requirePermission = async (
    request: FastifyRequest,
    reply: FastifyReply,
    permission: string
  ) => {
    const actor = options.resolveActor(request);
    if (!actor) {
      await reply.code(401).send({
        error: { code: 'authentication_required', message: 'Authentication is required.' }
      });
      return false;
    }
    if (!(await options.authorize(actor, permission))) {
      await reply.code(403).send({
        error: { code: 'forbidden', message: 'Permission is required.' }
      });
      return false;
    }
    return true;
  };

  app.get('/api/center/v1/ops/service-monitor', async (request, reply) => {
    if (!(await requirePermission(request, reply, 'tenant.manage'))) return reply;
    const databaseReachable = await options.database.reachable();
    const services = await store.services();
    return reply.code(databaseReachable ? 200 : 503).send({
      scope: 'platform',
      generatedAt: new Date().toISOString(),
      node: { name: hostname() },
      monitoring: store.monitoring(),
      docker: store.docker(),
      services
    });
  });

  app.get('/api/center/v1/ops/metrics-range', async (request, reply) => {
    if (!(await requirePermission(request, reply, 'tenant.manage'))) return reply;
    const query = request.query as {
      service?: string;
      from?: string;
      to?: string;
      seconds?: string;
    };
    const serviceId = typeof query.service === 'string' ? query.service.trim() : '';
    if (!serviceId || serviceId.length > 128) {
      return reply.code(400).send({
        error: { code: 'invalid_request', message: 'A service id is required.' }
      });
    }
    const now = Math.floor(Date.now() / 1000);
    const to = Number.parseInt(query.to ?? '', 10);
    const from = Number.parseInt(query.from ?? '', 10);
    const seconds = Number.parseInt(query.seconds ?? '', 10);
    const end = Number.isFinite(to) ? to : now;
    const start = Number.isFinite(from)
      ? from
      : Number.isFinite(seconds)
        ? end - seconds
        : end - 21_600;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 172_800) {
      return reply.code(400).send({
        error: {
          code: 'invalid_request',
          message: 'A bounded time range no longer than 48 hours is required.'
        }
      });
    }
    return reply.send(await store.metrics(serviceId, start, end));
  });

  return store;
}

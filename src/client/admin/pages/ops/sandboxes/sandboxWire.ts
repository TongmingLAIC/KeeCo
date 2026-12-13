/**
 * The platform sandbox routes report the composed execution lane, not a sandbox fleet,
 * so their bodies differ from the fleet DTOs the shared hooks are typed with.
 */
export interface LaneSummary {
  id: string;
  kind: string;
  provider: string;
  status: string;
  capabilities: string[];
}

export interface LaneDetail extends LaneSummary {
  osIsolation?: boolean;
  networkPolicy?: string;
}

export interface LaneCheck {
  name: string;
  status: string;
  detail: string;
}

export interface LaneDiagnosis {
  id: string;
  checks: LaneCheck[];
}

type Row = Record<string, unknown>;

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
const record = (value: unknown): Row | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : null;

function laneSummary(value: unknown): LaneSummary | null {
  const row = record(value);
  const id = text(row?.sandboxId);
  if (!row || !id) return null;
  return {
    id,
    kind: text(row.kind),
    provider: text(row.provider),
    status: text(row.status),
    capabilities: strings(row.capabilities)
  };
}

/** Null when the body is not a lane listing. */
export function readLanes(body: unknown): LaneSummary[] | null {
  const rows = record(body)?.sandboxes;
  if (!Array.isArray(rows)) return null;
  return rows.flatMap((row) => laneSummary(row) ?? []);
}

export function readLaneDetail(body: unknown): LaneDetail | null {
  const summary = laneSummary(body);
  const row = record(body);
  if (!summary || !row) return null;
  return {
    ...summary,
    status: summary.status || 'active',
    osIsolation: typeof row.osIsolation === 'boolean' ? row.osIsolation : undefined,
    networkPolicy: text(row.networkPolicy) || undefined
  };
}

export function readLaneDiagnosis(body: unknown): LaneDiagnosis | null {
  const row = record(body);
  const id = text(row?.sandboxId);
  if (!row || !id || !Array.isArray(row.checks)) return null;
  return {
    id,
    checks: row.checks.flatMap((item) => {
      const check = record(item);
      const name = text(check?.name);
      return check && name
        ? [{ name, status: text(check.status), detail: text(check.detail) }]
        : [];
    })
  };
}

export const kindLabels: Record<string, string> = { 'execution-lane': '执行隔离通道' };
export const providerLabels: Record<string, string> = {
  'os-isolated-process': '系统级隔离进程',
  process: '普通进程（未验证系统级隔离）'
};
export const networkLabels: Record<string, string> = {
  denied: '禁止外网访问，仅保留本机工具通道'
};

export const checkLabels: Record<string, { title: string; ok: string; degraded: string }> = {
  'os-isolation': {
    title: '系统级隔离',
    ok: '已验证：不可信工具在单次调用的隔离环境中运行，禁止外网访问，并限制运行时长。',
    degraded: '未验证系统级隔离：不可信工具调用会被拒绝，要求隔离的工作流不会被接受。'
  },
  'network-policy': {
    title: '网络策略',
    ok: '除本机工具通道外禁止外网访问；声明需要外网的工具会被拒绝。',
    degraded: '网络策略未按预期生效。'
  },
  cleanup: {
    title: '调用后清理',
    ok: '每次不可信调用结束后终止进程并删除临时目录；取消和超时同样会等待清理完成。',
    degraded: '调用后清理未按预期完成。'
  }
};

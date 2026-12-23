// API contract ledger CLI: build/validate docs/migration/api-coverage.json.
//
//   node scripts/check-api-coverage.mjs            validate (exit 1 on errors)
//   node scripts/check-api-coverage.mjs --write    regenerate, preserving
//                                                  manual annotations per key
//   node scripts/check-api-coverage.mjs --json     machine-readable output
//   node scripts/check-api-coverage.mjs --digest "GET /api/…"
//                                                  print the current node
//                                                  locator + source digest of
//                                                  an entry (for acceptance
//                                                  evidence sourceDigest)
//   --root DIR / --ledger PATH override the defaults
//
// Seeds below are the ONLY status opinions this script injects; everything
// else comes from static discovery (implemented-unverified / pending-migration)
// or from the previous ledger's manual annotations. Seeds must cite a source
// and may NOT set explicitly-unsupported — retirement needs a reviewable
// unsupportedDecision {source, approvedBy, scope} recorded on the entry.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { format, resolveConfig } from 'prettier';
import {
  buildLedger,
  discoverFrontend,
  discoverNodeRoutes,
  discoverTestEvidence,
  mergeLedger,
  sha256,
  validateLedger
} from './lib/api-coverage.mjs';

const scriptRoot = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * Status seeds. `match` is a pure predicate over a fresh entry; each seed must
 * cite its source in reason/note. Counts derived from this ledger never close
 * the migration — see summarizeLedger's note.
 */
const STATUS_SEEDS = {
  statusPatterns: [
    {
      // docs/migration/collaboration-ws-protocol.md tracks the WS envelope
      // matrix. Historical source names are not evidence of a registered route.
      match: (entry) =>
        Boolean(entry.node) &&
        (entry.matchPath === '/api/self/v1/collaboration-channel' ||
          entry.matchPath === '/api/self/v1/collaboration-runtime-channel'),
      status: 'partial',
      reason: null,
      gaps: [
        'ws-acceptance-pending: 协议矩阵与验收口径见 docs/migration/collaboration-ws-protocol.md'
      ],
      note: 'Node 已注册 websocket 路由（apps/api/src/collaboration-ws.ts），行为验收未完成'
    }
  ],
  manualEntries: [
    {
      key: 'WS /api/self/v1/agent-session-channel',
      method: 'WS',
      path: '/api/self/v1/agent-session-channel',
      matchPath: '/api/self/v1/agent-session-channel',
      protocol: 'ws',
      surface: 'self',
      domain: 'agent-session-channel',
      frontendCallers: [],
      node: null,
      evidence: [],
      status: 'pending-migration',
      statusReason: null,
      gaps: [
        'legacy-disposition-required: 旧结论（api-inventory.md WS 清单第 5 条“前端无调用点、按遗留面处理”）仅为待核历史——“无前端调用点”与禁用公告都不是退役批准，需产品/架构给出可审阅处置决定后才能改状态'
      ],
      needsReview: ['legacy-disposition-required'],
      notes:
        '登记以防丢失；处置决定须记入 unsupportedDecision{source,approvedBy,scope} 后才允许 explicitly-unsupported',
      reviewOverrides: null,
      origin: 'docs/migration/api-inventory.md',
      note: '遗留 WS 面：无前端调用点，处置待人工决定'
    },
    {
      key: 'GET /platform-config.json',
      method: 'GET',
      path: '/platform-config.json',
      matchPath: '/platform-config.json',
      protocol: 'http',
      surface: 'other',
      domain: 'other',
      frontendCallers: [],
      node: null,
      evidence: [],
      status: 'pending-migration',
      statusReason: null,
      gaps: [
        'deployment-served: 由 Edge/部署层提供，vite 开发代理见 src/client/vite.config.ts:126'
      ],
      needsReview: ['deployment-served'],
      notes: '树内无浏览器调用点（部署注入）；不属于 apps/api，须由部署域验收',
      reviewOverrides: null,
      origin: 'src/client/vite.config.ts',
      note: '部署层端点，开发代理镜像'
    },
    {
      key: 'GET /docs',
      method: 'GET',
      path: '/docs',
      matchPath: '/docs',
      protocol: 'http',
      surface: 'other',
      domain: 'other',
      frontendCallers: [],
      node: null,
      evidence: [],
      status: 'pending-migration',
      statusReason: null,
      gaps: [
        'deployment-served: 文档站点挂载路径（vite 代理 src/client/vite.config.ts:125），由部署/文档域提供——部署归属不等于产品不支持，须由部署/文档域确认处置'
      ],
      needsReview: ['deployment-served'],
      notes: '登记以防丢失；非 apps/api 契约，处置归部署/文档域',
      reviewOverrides: null,
      origin: 'src/client/vite.config.ts',
      note: '文档站点挂载路径，非 API 契约'
    },
    {
      key: 'GET /healthz',
      method: 'GET',
      path: '/healthz',
      matchPath: '/healthz',
      protocol: 'http',
      surface: 'other',
      domain: 'other',
      frontendCallers: [],
      node: null,
      evidence: [],
      status: 'pending-migration',
      statusReason: null,
      gaps: [
        'non-caller-candidate: src/client/admin/pages/tenant/agents/components/SandboxManifestDeclarationTab.tsx:50 的 /healthz 是沙箱清单声明中的容器健康探针路径（数据字段，非浏览器请求）——非调用候选须与产品不支持区分，处置归沙箱/部署域'
      ],
      needsReview: ['non-caller-candidate'],
      notes:
        '登记以防丢失；静态托管另有 /healthz 健康检查期望（api-inventory §4），两者都待部署域确认',
      reviewOverrides: null,
      origin: 'src/client/admin/pages/tenant/agents/components/SandboxManifestDeclarationTab.tsx',
      note: '清单声明探针路径，非请求目标'
    }
  ]
};

async function main() {
  const args = process.argv.slice(2);
  const rootIndex = args.indexOf('--root');
  const root = rootIndex >= 0 && args[rootIndex + 1] ? resolve(args[rootIndex + 1]) : scriptRoot;
  const ledgerIndex = args.indexOf('--ledger');
  const ledgerPath =
    ledgerIndex >= 0 && args[ledgerIndex + 1]
      ? resolve(args[ledgerIndex + 1])
      : join(root, 'docs/migration/api-coverage.json');
  const doWrite = args.includes('--write');
  const asJson = args.includes('--json');
  const digestIndex = args.indexOf('--digest');

  let previous = null;
  try {
    previous = JSON.parse(await readFile(ledgerPath, 'utf8'));
  } catch {
    // first run: --write creates the ledger
  }

  const frontend = await discoverFrontend(root);
  const node = await discoverNodeRoutes(root);
  const evidenceIndex = await discoverTestEvidence(root);
  const fresh = buildLedger({ frontend, node, evidenceIndex, previous });

  if (digestIndex >= 0) {
    const key = args[digestIndex + 1];
    const entry = fresh.entries.find((candidate) => candidate.key === key);
    if (!key || !entry) {
      console.error(`No entry ${key ?? ''} in fresh discovery.`);
      process.exitCode = 1;
      return;
    }
    if (!entry.node?.locator) {
      console.error(`${key}: no node implementation discovered.`);
      process.exitCode = 1;
      return;
    }
    const [file] = entry.node.locator.split(':');
    console.log(
      `${key}\n  locator: ${entry.node.locator}\n  sourceDigest: ${sha256(await readFile(join(root, file), 'utf8'))}`
    );
    return;
  }

  if (doWrite) {
    const merged = mergeLedger({ fresh, previous, seeds: STATUS_SEEDS });
    const content = await format(JSON.stringify(merged, null, 2), {
      ...(await resolveConfig(ledgerPath)),
      parser: 'json'
    });
    await writeFile(ledgerPath, content, 'utf8');
  }

  const ledger = doWrite ? JSON.parse(await readFile(ledgerPath, 'utf8')) : previous;
  if (!ledger) {
    console.error(`No ledger at ${ledgerPath}. Run with --write first.`);
    process.exitCode = 1;
    return;
  }
  const { errors, warnings, summary } = await validateLedger({
    ledger,
    frontend,
    node,
    evidenceIndex,
    root
  });

  if (asJson) {
    console.log(
      JSON.stringify({ root, ledgerPath, wrote: doWrite, summary, errors, warnings }, null, 2)
    );
  } else {
    if (doWrite) console.log(`Ledger written: ${ledgerPath}`);
    console.log(
      `Ledger: ${summary.total} entries ` +
        `(${Object.entries(summary.byStatus)
          .filter(([, n]) => n > 0)
          .map(([s, n]) => `${n} ${s}`)
          .join(', ')}), ` +
        `${summary.nodeOnlyRoutes} node-only routes, ` +
        `${summary.unresolvedCallSites} unresolved call sites, ` +
        `${summary.needsReview} flagged for review`
    );
    console.log(summary.note);
    for (const warning of warnings) console.warn(`warning: ${warning}`);
    for (const error of errors) console.error(`error: ${error}`);
  }
  if (errors.length) {
    console.error(`${errors.length} ledger error(s).`);
    process.exitCode = 1;
  }
}

await main();

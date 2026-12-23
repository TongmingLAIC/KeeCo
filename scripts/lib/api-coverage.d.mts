export interface NormalizedPath {
  display: string;
  match: string;
  dynamic: boolean;
  query: string;
}

export interface FrontendCallSite extends NormalizedPath {
  file: string;
  line: number;
  group: string | null;
  anchor: string | null;
  kind: string;
  protocol: string;
  method: string;
  flags: string[];
}

export interface FrontendLiteral extends NormalizedPath {
  file: string;
  line: number;
  context: string;
}

export interface FrontendDiscovery {
  callSites: FrontendCallSite[];
  literals: FrontendLiteral[];
  unresolved: Array<{ file: string; line: number; group: string; kind: string }>;
}

export interface NodeRoute {
  file: string;
  line: number;
  method: string;
  match: string;
  display: string;
  websocket: boolean;
}

export interface NodeLiteralAnchor {
  file: string;
  line: number;
  kind: string;
  match: string;
  display: string;
}

export interface NodeDiscovery {
  routes: NodeRoute[];
  literalAnchors: NodeLiteralAnchor[];
}

export type EvidenceIndex = Map<string, Set<string>>;

export interface LedgerCaller {
  file: string;
  line: number;
  group: string | null;
  anchor?: string;
}

export interface LedgerEvidence {
  kind: string;
  ref: string;
  /** acceptance evidence only: the actually-run command */
  command?: string;
  /** acceptance evidence only: its observed result — a structured SUCCESS
   *  record ({outcome: 'pass', exitCode: 0}); failures never carry acceptance */
  result?: { outcome: string; exitCode?: number; detail?: string };
  /** acceptance evidence only: sha256 of the verified implementation file */
  sourceDigest?: string;
  businessEffect?: { kind: string; assertion: string; statusCodes: number[] };
}

export interface UnsupportedDecision {
  /** canonical in-repo evidence path, optionally `path:line` or `path#anchor` */
  source: string;
  approvedBy: string;
  scope: string;
}

export interface LedgerEntry {
  key: string;
  method: string;
  path: string;
  matchPath: string;
  protocol: string;
  surface: string;
  domain: string;
  queryTemplate: string | null;
  frontendCallers: LedgerCaller[];
  node: { locator: string; route: string } | null;
  evidence: LedgerEvidence[];
  status: string;
  statusReason: string | null;
  gaps: string[];
  needsReview: string[];
  notes: string | null;
  reviewOverrides: { resolvedFlags: string[] } | null;
  unsupportedDecision: UnsupportedDecision | null;
  /** manual entries only, required when accepted (strict enum): what backs the
   *  entry — "node-route" (an actually discovered apps/api route registration:
   *  method+path+locator), "node-anchor" (WS/upgrade path anchor — never
   *  sufficient for HTTP), or "deployment" (in-repo deployment implementation
   *  evidence outside apps/api) */
  implementationKind?: 'node-route' | 'node-anchor' | 'deployment';
}

export interface ManualEntry extends LedgerEntry {
  origin: string;
  note: string;
}

export interface NodeOnlyRoute {
  method: string;
  path: string;
  matchPath: string;
  locator: string;
}

export interface FreshLedger {
  entries: LedgerEntry[];
  nodeOnlyRoutes: NodeOnlyRoute[];
  review: {
    unresolvedCallSites: Array<{ file: string; line: number; group: string; kind: string }>;
  };
}

export interface Ledger extends FreshLedger {
  ledgerVersion: number;
  updatedAt: string;
  source: Record<string, unknown>;
  manualEntries: ManualEntry[];
  pendingDisposition: Array<{ key: string }>;
}

export interface LedgerSummary {
  total: number;
  manual: number;
  nodeOnlyRoutes: number;
  byStatus: Record<string, number>;
  needsReview: number;
  dynamicPaths: number;
  unresolvedCallSites: number;
  note: string;
}

export interface ValidationResult {
  errors: string[];
  warnings: string[];
  summary: LedgerSummary | null;
}

export interface SeedPattern {
  match: (entry: LedgerEntry) => boolean;
  status: string;
  reason?: string | undefined;
  gaps?: string[] | undefined;
  note?: string | undefined;
}

export interface LedgerSeeds {
  statusPatterns: SeedPattern[];
  manualEntries: ManualEntry[];
}

export declare const LEDGER_VERSION: number;
export declare const LEDGER_STATUSES: string[];
/** strictly enumerated, required on every entry — a missing or unknown
 *  protocol never enters a non-HTTP evidence branch */
export declare const LEDGER_PROTOCOLS: string[];

export declare function discoverFrontend(root: string): Promise<FrontendDiscovery>;
export declare function discoverNodeRoutes(root: string): Promise<NodeDiscovery>;
export declare function discoverTestEvidence(root: string): Promise<EvidenceIndex>;
export declare function buildLedger(input: {
  previous?: Ledger | null;
  frontend: FrontendDiscovery;
  node: NodeDiscovery;
  evidenceIndex: EvidenceIndex;
}): FreshLedger;
export declare function mergeLedger(input: {
  fresh: FreshLedger;
  previous?: Ledger | null;
  seeds?: LedgerSeeds;
}): Ledger;
export declare function validateLedger(input: {
  ledger: Ledger | null;
  frontend: FrontendDiscovery;
  node: NodeDiscovery;
  evidenceIndex: EvidenceIndex;
  root: string;
}): Promise<ValidationResult>;
export declare function summarizeLedger(ledger: Ledger): LedgerSummary;
export declare function paramAwareEqual(a: string, b: string): boolean;
export declare function sha256(text: string): string;

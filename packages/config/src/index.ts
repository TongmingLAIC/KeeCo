import { readFile, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { downloadPublisherSchema } from '@keeco/contracts/download-publisher';
import { defaultEnterpriseNameSchema } from './default-enterprise.js';
import { evaluationKeys } from './evaluation-keys.generated.js';
import { PlatformPluginConfiguration } from './plugin-configuration.js';
import { calendarProductAppsSchema, mailProductAppsSchema } from './desktop-product-apps.js';
export {
  calendarProductAppsSchema,
  mailProductAppsSchema,
  resolveCalendarProductApps,
  resolveMailProductApps
} from './desktop-product-apps.js';
export {
  platformPluginConfiguration,
  platformPluginSettings,
  isPlatformPluginSettingsKey,
  PlatformPluginConfiguration
} from './plugin-configuration.js';

const communityOrigin = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
});
const host = z.enum(['127.0.0.1', '::1', '0.0.0.0']);
const port = z.number().int().min(1).max(65535);

const modelProviderBaseUrl = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = URL.parse(value);
  return !!url && !url.username && !url.password && !url.search && !url.hash;
}, 'Expected an HTTP(S) provider base without credentials, query or fragment');
const privateModelProvider = z
  .strictObject({
    tenantId: z.uuid(),
    providerId: z.uuid(),
    baseUrl: modelProviderBaseUrl,
    addresses: z
      .array(z.union([z.ipv4(), z.ipv6()]))
      .min(1)
      .max(64)
      .optional()
  })
  .refine(
    (value) => {
      const hostname = URL.parse(value.baseUrl)?.hostname.replace(/^\[|\]$/g, '');
      return value.addresses !== undefined || (hostname !== undefined && isIP(hostname) !== 0);
    },
    { path: ['addresses'], message: 'List the private IP addresses allowed for this hostname' }
  );

// Trusted desktop launch metadata only. Native runtimes retain credential/model ownership.
const nativeAcpPath = z
  .string()
  .min(1)
  .max(4096)
  .refine(isAbsolute, 'absolute runtime path required');
const nativeAcpConnectionSchema = z.strictObject({
  provider: z.enum(['deepseek-harness', 'openclaw', 'hermes-agent', 'cursor']),
  executable: nativeAcpPath,
  entrypoint: nativeAcpPath,
  resourceRoot: nativeAcpPath,
  home: nativeAcpPath,
  workspaceRoot: nativeAcpPath,
  nativeConfiguration: z.literal(true),
  nativeAcp: z.strictObject({
    args: z.array(z.string().max(4096)).max(16),
    runtimeExecutable: nativeAcpPath.optional(),
    execEntrypoints: z.array(nativeAcpPath).max(8).optional(),
    readRoots: z.array(nativeAcpPath).max(16),
    stateRoots: z.array(nativeAcpPath).max(8),
    environment: z
      .strictObject({
        DSH_HOME: nativeAcpPath.optional(),
        HERMES_HOME: nativeAcpPath.optional(),
        OPENCLAW_STATE_DIR: nativeAcpPath.optional(),
        OPENCLAW_CONFIG_PATH: nativeAcpPath.optional()
      })
      .optional()
  }),
  writable: z.boolean().default(true),
  timeoutMs: z.number().int().min(1000).max(600_000).default(180_000),
  egressHosts: z.array(z.string()).max(0).default([])
});

/** Startup-only overlays for trusted Cordis rows. Code replacement and new
 * rows require a separately verified publication, never a YAML specifier. */
const compositionPatchSchema = z.strictObject({
  id: z.string().min(1).max(200),
  disabled: z.boolean().nullable().optional(),
  config: z.json().optional(),
  isolate: z.record(z.string().min(1), z.union([z.literal(true), z.string().min(1)])).optional()
});

import { agentContextSettingsSchema } from './context-schema.js';
export { agentContextSettingsSchema } from './context-schema.js';

/**
 * S3-compatible object storage connection (RustFS self-hosted path-style /
 * Alibaba Cloud OSS virtual-hosted). Credentials are operator secrets and
 * belong in gitignored local YAML only; they are never logged. `defaultPrefix`
 * scopes each consumer to its own key namespace inside the bucket.
 */
const s3Connection = (defaultPrefix: string) =>
  z.strictObject({
    /** RustFS: http://127.0.0.1:9000 (path-style). OSS:
     *  https://oss-<region>.aliyuncs.com or …-internal… (virtual-hosted). */
    endpoint: z
      .string()
      .url()
      .refine((v) => /^https?:\/\//.test(v)),
    /** RustFS accepts any region (default us-east-1); OSS requires the
     *  bucket region, e.g. cn-hangzhou. */
    region: z.string().min(1).max(64).default('us-east-1'),
    bucket: z
      .string()
      .regex(/^[a-z0-9][a-z0-9.-]{1,61}$/)
      .max(63),
    /** Logical key prefix inside the bucket. */
    prefix: z
      .string()
      .regex(/^[a-z0-9][a-z0-9/-]{0,254}$/)
      .default(defaultPrefix),
    /** true for RustFS/MinIO (bucket in path); false for OSS (bucket in
     *  hostname, virtual-hosted addressing). */
    forcePathStyle: z.boolean().default(true),
    /** Operator secret; gitignored local YAML only. */
    accessKeyId: z.string().min(1).max(128),
    /** Operator secret; gitignored local YAML only. */
    secretAccessKey: z.string().min(1).max(128),
    timeoutMs: z.number().int().min(1_000).max(120_000).default(30_000)
  });

/** Knowledge-base retrieval engine (P16). Shared with the builtin knowledge
 *  plugin so the module validates the same shape the host config declares.
 *  null at the call site = the knowledge surface is degraded: every
 *  engine-dependent call answers knowledge_engine_unavailable while repository
 *  reads keep working. 'embedded' indexes into PostgreSQL; 'ragflow' delegates
 *  to an external RAGFlow deployment; 'fake' is a deterministic in-memory
 *  engine for local flow testing. */
export const knowledgeConfigSchema = z
  .strictObject({
    engine: z.enum(['embedded', 'ragflow', 'fake']).default('embedded'),
    /** RAGFlow connection settings; required when engine is 'ragflow'. The
     *  API key is infrastructure configuration and belongs in gitignored
     *  local YAML only. */
    ragflow: z
      .strictObject({
        baseUrl: z
          .string()
          .url()
          .refine((v) => /^https?:\/\//.test(v)),
        apiKey: z.string().default(''),
        timeoutMs: z.number().int().min(1_000).max(120_000).default(30_000)
      })
      .nullable()
      .default(null)
  })
  .refine((value) => value.engine !== 'ragflow' || value.ragflow !== null, {
    message: 'knowledge.ragflow is required when knowledge.engine is ragflow'
  });

const evaluationFields = Object.fromEntries(
  evaluationKeys.map((key) => [key, z.unknown().optional()])
) as Record<(typeof evaluationKeys)[number], z.ZodOptional<z.ZodUnknown>>;
export const configSchema = z.strictObject({
  /** One business storage engine for the complete application. */
  storage: z.strictObject({ engine: z.enum(['sqlite', 'postgresql']) }).optional(),
  /** Operator-owned fixed scanner installation. Missing configuration is explicitly unavailable. */
  appStoreScanner: z
    .strictObject({
      toolDirectory: z.string().min(1).max(4096).refine(isAbsolute),
      tempDirectory: z.string().min(1).max(4096).refine(isAbsolute)
    })
    .optional(),
  /** Operator-owned STUN service advertised only to authenticated peer clients. */
  peerRelay: z
    .strictObject({
      stunServers: z
        .array(z.string().regex(/^stun:[a-zA-Z0-9.-]+:[0-9]{1,5}$/))
        .max(2)
        .default([]),
      /** Operator-owned TURN relay advertised on the v4 subprotocol only.
       * Shared-secret authentication: username and credential are both required. */
      iceServers: z
        .array(
          z
            .strictObject({
              url: z.string().regex(/^turn:[a-zA-Z0-9.-]+:[0-9]{1,5}$/),
              username: z.string().min(1).max(128).optional(),
              credential: z.string().min(1).max(128).optional()
            })
            .refine(
              (server) => (server.username === undefined) === (server.credential === undefined),
              'TURN entries need both username and credential'
            )
        )
        .max(2)
        .default([])
    })
    .optional(),
  /** Product-owned public desktop OAuth metadata. No secrets or arbitrary endpoints. */
  calendarConnections: calendarProductAppsSchema.optional(),
  mailConnections: mailProductAppsSchema.optional(),
  /** Benchmark-specific deployment settings are validated by their Cordis plugin. */
  evaluation: z.strictObject(evaluationFields).optional(),
  /** Deployment environment for role behavior that must differ in production
   * (e.g. online plugin-configuration persistence). Services read this from
   * YAML — never from NODE_ENV. */
  environment: z.enum(['development', 'production']).optional(),
  /** Persistent encrypted online Cordis settings, shared by all service roles.
   * Only deployment configuration can set this path. */
  pluginConfigurationFile: z.string().refine(isAbsolute).optional(),
  consolePlugins: z
    .union([
      z.strictObject({ builtin: z.boolean() }),
      z.strictObject({
        directory: z.string().refine(isAbsolute),
        publicKey: z.string().refine(isAbsolute),
        operators: z.array(z.string().trim().min(1).max(200)).max(256).default([])
      })
    ])
    .optional(),
  modelGateway: z
    .strictObject({
      contextBudget: z
        .strictObject({
          providerCountingBaseUrls: z.array(modelProviderBaseUrl).max(128).default([]),
          reservedOutputTokens: z.number().int().nonnegative().optional(),
          countingTimeoutMs: z.number().int().min(1).max(60_000).default(5000)
        })
        .prefault({}),
      privateProviders: z.array(privateModelProvider).optional()
    })
    .optional(),
  downloadPublisher: downloadPublisherSchema.optional(),
  server: z
    .strictObject({
      host: host.default('127.0.0.1'),
      port: port.default(4310),
      /** Web application allowed to advertise this publisher when releases use a separate CDN. */
      downloadWebOrigin: downloadPublisherSchema.shape.origin.optional(),
      a2aPublicOrigin: communityOrigin
        .refine((value) => new URL(value).protocol === 'https:')
        .optional(),
      trustedProxyAddresses: z
        .array(z.string().refine((value) => isIP(value) !== 0, 'Expected a proxy IP address'))
        .max(32)
        .default(['127.0.0.1', '::1'])
    })
    .prefault({}),
  persistentMountLimits: z
    .array(
      z.strictObject({
        directory: z.string().min(1),
        maxBytes: z.number().int().positive(),
        maxInodes: z.number().int().positive()
      })
    )
    .max(16)
    .default([]),
  logging: z
    .strictObject({ level: z.enum(['silent', 'error', 'warn', 'info', 'debug']).default('info') })
    .prefault({}),
  monitor: z
    .strictObject({ capacity: z.number().int().min(10).max(10000).default(300) })
    .prefault({}),
  /** Ordered startup profiles. Changes require restart; live publication has
   * its own fenced owner lifecycle and artifact verification. */
  composition: z
    .strictObject({
      api: z.array(compositionPatchSchema).max(128).default([]),
      worker: z.array(compositionPatchSchema).max(128).default([]),
      office: z.array(compositionPatchSchema).max(128).default([])
    })
    .prefault({}),
  runtime: z
    .strictObject({
      context: agentContextSettingsSchema.prefault({}),
      authority: z.string().min(1).max(200).default('keeco-local'),
      workerId: z.string().min(1).max(200).default('gateway-local'),
      /** Trial runs use one API process for management and execution. */
      deploymentMode: z.enum(['standard', 'single-process-trial']).default('standard'),
      leaseTtlMs: z.number().int().min(1_000).max(3_600_000).default(120_000),
      /**
       * O05 bounded dispatch concurrency: how many claimed attempts one
       * process executes at once. The lease is the cross-process fence; this
       * is the per-process capacity knob.
       */
      maxConcurrentAttempts: z.number().int().min(1).max(256).default(4),
      /**
       * T8 debug reserved capacity: session-debug attempts one process
       * executes at once, in addition to reserved normal capacity. null uses
       * the safe default of one debug slot; full debug slots make the
       * dispatcher skip queued debug runs without failing them.
       */
      maxConcurrentDebugAttempts: z
        .number()
        .int()
        .min(1)
        .max(256)
        .nullish()
        .transform((value) => value ?? 1),
      /**
       * T8 调试配额: live session-debug runs ONE USER may hold per scope.
       * A fresh debug admission past the cap is refused with a friendly
       * 调试并发已达上限 message; settled turns free their slot immediately.
       * null uses the safe default of two concurrent debug runs.
       */
      maxConcurrentDebugRuns: z
        .number()
        .int()
        .min(1)
        .max(64)
        .nullish()
        .transform((value) => value ?? 2),
      /**
       * O05 lease renewal cadence for in-flight attempts; null derives
       * leaseTtlMs/3 (floor 500ms) so two renewals always land before expiry.
       */
      leaseRenewIntervalMs: z.number().int().min(100).max(600_000).nullable().default(null),
      /** Local-trusted scope until real authentication arrives with S2. */
      tenantId: z.string().min(1).max(128).default('local'),
      workspaceId: z.string().min(1).max(128).default('default')
    })
    .prefault({}),
  /** Redis infrastructure for throttles/limits (P08); null = disabled.
   *  Consumers: login security and gateway quotas. Sessions, queues and
   *  business authority stay in PostgreSQL — never in Redis. */
  redis: z
    .strictObject({
      /** host:port (IPv6 in brackets, e.g. "[::1]:6379"). */
      address: z.string().trim().min(1),
      password: z.string().default(''),
      database: z.number().int().min(0).default(0),
      tls: z.boolean().default(false),
      connectTimeoutMs: z.number().int().min(100).max(60_000).default(5_000),
      /** Every key lives under `<keyPrefix>:<tenant>:…`; never points at an
       *  instance shared with another system unprefixed. */
      keyPrefix: z
        .string()
        .regex(/^[a-z][a-z0-9-]{0,31}$/)
        .default('keeco')
    })
    .nullable()
    .default(null),
  database: z
    .strictObject({
      connectionString: z
        .string()
        .url()
        .refine((v) => /^postgres(ql)?:\/\//.test(v)),
      /** PostgreSQL schema holding every table we manage. Keeps KeeCo
       *  isolated when the database is shared with an existing system. */
      schema: z
        .string()
        .regex(/^[a-z_][a-z0-9_]{0,62}$/)
        .default('keeco'),
      maxConnections: z.number().int().min(1).max(50).default(5)
    })
    .nullable()
    .default(null),
  /** Tool execution outside the gateway process; null = disabled. A bare
   *  child process is a process boundary, NOT a sandbox: only tools marked
   *  trust: 'trusted' run in it. Untrusted tools require isolation: 'os'
   *  (macOS Seatbelt today) and are refused elsewhere. */
  sandbox: z
    .strictObject({
      /** Absolute paths: tools are loaded from disk, never from the network. */
      tools: z
        .array(
          z.strictObject({
            id: z.string().min(1).max(200),
            entry: z.string().min(1).max(1024),
            description: z.string().max(2000).optional(),
            timeoutMs: z.number().int().min(500).max(600_000).optional(),
            /** Registered capability version; dispatches at another version fail. */
            version: z
              .string()
              .regex(/^[0-9]+\.[0-9]+\.[0-9]+$/)
              .max(40)
              .default('1.0.0'),
            /** 'untrusted' (default) needs OS isolation; 'trusted' is for
             *  first-party code the operator vouches for. */
            trust: z.enum(['trusted', 'untrusted']).default('untrusted')
          })
        )
        .min(1),
      timeoutMs: z.number().int().min(500).max(600_000).default(30_000),
      /** 'process' runs only trusted-marked tools; 'os' additionally sandboxes
       *  untrusted tools on platforms with a verified adapter (macOS). */
      isolation: z.enum(['process', 'os']).default('process'),
      readyTimeoutMs: z.number().int().min(500).max(60_000).default(10_000),
      maxOutputBytes: z.number().int().positive().optional(),
      /** Extra read-denied paths under OS isolation (config dir, key stores);
       *  container/database socket defaults always apply. Trailing * = prefix. */
      denyReadPaths: z.array(z.string().min(1).max(1_024)).max(64).default([])
    })
    .nullable()
    .default(null),
  /** Remote OpenSandbox Docker service. Credentials are operator-only; never
   * supplied by the agent or exposed to the browser. Mutually exclusive with sandbox. */
  opensandbox: z
    .strictObject({
      domain: z.string().trim().min(1).max(1024),
      apiKey: z.string().min(32).max(4096),
      protocol: z.enum(['http', 'https']).optional(),
      image: z.string().trim().min(1).max(512),
      timeoutSeconds: z.number().int().min(60).max(3600).default(900),
      commandTimeoutMs: z.number().int().min(1000).max(120_000).default(30_000),
      readyTimeoutSeconds: z.number().int().min(5).max(120).default(60),
      maxOutputBytes: z.number().int().min(1024).max(262_144).default(65_536),
      maxSandboxes: z.number().int().min(1).max(100).default(8)
    })
    .superRefine((value, ctx) => {
      const fail = (message: string) => {
        ctx.addIssue({ code: 'custom', path: ['domain'], message });
      };
      const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value.domain);
      let effectiveProtocol: 'http' | 'https' = value.protocol ?? 'http';
      if (schemeMatch) {
        const rawScheme = schemeMatch[1]!;
        if (rawScheme !== 'http' && rawScheme !== 'https') {
          fail(
            'opensandbox.domain must use lowercase http:// or https:// when a scheme is included'
          );
          return;
        }
        if (value.protocol !== undefined && rawScheme !== value.protocol) {
          fail('opensandbox.domain scheme must match opensandbox.protocol');
          return;
        }
        effectiveProtocol = rawScheme;
      }

      const rawWithoutScheme = schemeMatch
        ? value.domain.slice(schemeMatch[0].length)
        : value.domain;
      if (rawWithoutScheme.includes('://')) {
        fail('opensandbox.domain must not contain an unexpected scheme delimiter');
        return;
      }
      const authority = rawWithoutScheme.split('/')[0] ?? '';
      const validAuthorityColon = authority.startsWith('[')
        ? /^\[[^\]]+\](?::\d+)?$/.test(authority)
        : !authority.includes(':') || /^[^:]+:\d+$/.test(authority);
      if (
        rawWithoutScheme.startsWith('/') ||
        !authority ||
        !validAuthorityColon ||
        authority.includes('@') ||
        authority.includes('*') ||
        /[\s?#\\]/.test(value.domain)
      ) {
        fail(
          'opensandbox.domain must be a valid endpoint without credentials, whitespace, queries, or fragments'
        );
        return;
      }

      const candidate = schemeMatch ? value.domain : `${effectiveProtocol}://${value.domain}`;
      try {
        const url = new URL(candidate);
        if (
          !url.hostname ||
          url.hostname.includes('*') ||
          url.username ||
          url.password ||
          url.search ||
          url.hash
        ) {
          fail(
            'opensandbox.domain must not contain credentials, wildcards, query strings, or fragments'
          );
        }
      } catch {
        fail('opensandbox.domain is not a valid HTTP(S) endpoint');
      }
    })
    .transform((value) => ({
      ...value,
      protocol:
        value.protocol ??
        (value.domain.startsWith('https://') ? ('https' as const) : ('http' as const))
    }))
    .nullable()
    .default(null),
  /** Artifact byte storage (P13); null = disabled. Requires the database for
   *  metadata; bytes stream behind the BlobStore port to exactly one backend:
   *  a confined local directory, or S3-compatible object storage (RustFS /
   *  Alibaba Cloud OSS) — attachments, office renders and every future
   *  consumer of the artifact plane follow the same choice. */
  artifacts: z
    .strictObject({
      limits: z
        .strictObject({
          maxObjectBytes: z
            .number()
            .int()
            .positive()
            .max(128 * 1024 * 1024)
            .default(128 * 1024 * 1024),
          maxStoredBytes: z
            .number()
            .int()
            .positive()
            .safe()
            .default(100 * 1024 ** 3),
          maxOwnerStoredBytes: z
            .number()
            .int()
            .positive()
            .safe()
            .default(10 * 1024 ** 3),
          maxUploads: z.number().int().min(1).max(128).default(32),
          maxOwnerUploads: z.number().int().min(1).max(32).default(4)
        })
        .prefault({}),
      /** Local root for harness packages; also stores blobs when s3 is absent. */
      directory: z.string().trim().min(1).max(1024).nullable().default(null),
      /** S3-compatible blob backend; takes precedence for all artifact bytes.
       *  partSizeBytes floors at 5 MiB, the provider minimum for non-final
       *  multipart parts. */
      s3: s3Connection('artifacts')
        .extend({
          partSizeBytes: z.number().int().min(5_242_880).max(67_108_864).default(8_388_608)
        })
        .nullable()
        .default(null)
    })
    .refine((value) => value.directory !== null || value.s3 !== null, {
      message: 'artifacts.directory or artifacts.s3 is required'
    })
    .nullable()
    .default(null),
  /** Personal-project execution workspaces (Phase 3): a LOCAL directory where
   *  project file trees materialize so controlled processes and Git can run
   *  against them. This is an explicit operator opt-in — artifacts storage may
   *  be S3-backed, so workspaces deliberately have their own key. null or
   *  absent = the project process/git tools fail closed (project.workspaces
   *  answers "not configured") while database file tools keep working. */
  projects: z
    .strictObject({
      /** Absolute or cwd-relative root; each project materializes under
       *  <workspacesDirectory>/<tenantId>/<projectId>/. */
      workspacesDirectory: z.string().trim().min(1).max(1024),
      /** Preinstalled container image; execution never falls back to host processes. */
      sandboxImage: z.string().trim().min(1).max(512).default('keeco-project-runtime:local'),
      /** Per-command wall-clock ceiling for project.process.run. */
      commandTimeoutMs: z.number().int().min(1_000).max(600_000).default(180_000),
      /** Captured stdout/stderr per stream before honest head+tail truncation. */
      commandOutputBytes: z.number().int().min(4_096).max(1_048_576).default(65_536)
    })
    .nullable()
    .default(null),
  /** Browser-use capability (plugin-system WP07): an explicit operator opt-in
   *  that mounts the PlaywrightProvider in this process. null or absent = the
   *  interaction stack stays composed but provider-less — executor/view answers
   *  refuse with provider_missing instead of pretending (same fail-closed
   *  posture as projects). Composing also requires the database + artifacts +
   *  identity planes, because media admission and authority resolve through
   *  them; configuring the section without those stays provider-less. */
  browserUse: z
    .strictObject({
      /** Root for per-resource Chromium profiles and download staging. */
      launchRoot: z.string().trim().min(1).max(1024),
      headless: z.boolean().default(true),
      viewport: z
        .strictObject({
          width: z.number().int().min(320).max(3840),
          height: z.number().int().min(240).max(2160)
        })
        .nullable()
        .default(null),
      /** Optional local entry pages keyed by the installed plugin's ID. */
      pluginStartUrls: z
        .record(
          z.uuidv7(),
          z
            .url({ protocol: /^https?$/ })
            .max(2048)
            .refine((value) => {
              const url = new URL(value);
              return !url.username && !url.password && !url.search && !url.hash.includes('?');
            })
        )
        .optional(),
      /** Explicit dev-service ports the egress policy may admit on loopback
       *  (§10.1). Hosts are loopback literals; the egress policy re-checks. */
      devServices: z
        .array(
          z.strictObject({
            host: z.enum(['127.0.0.1', 'localhost', '::1']),
            port: z.number().int().min(1).max(65535),
            label: z.string().trim().min(1).max(128)
          })
        )
        .max(16)
        .default([]),
      /** Agent lease TTL for browser resources (WP03 lease semantics). */
      leaseTtlMs: z.number().int().min(10_000).max(3_600_000).default(300_000),
      /** Browser close grace before context destruction. */
      closeTimeoutMs: z.number().int().min(1_000).max(60_000).default(5_000),
      /**
       * Periodic recovery sweep interval (WP12 step 5): lease expiry + undetermined
       * operation reconciliation + orphan resource reap. 0 disables the sweep
       * (boot pass included). The sweep runs only when this browserUse section
       * is configured — it owns the resources the sweep reaps.
       */
      recoverySweepIntervalMs: z.number().int().min(0).max(3_600_000).default(60_000),
      /**
       * Grace after a resource's last control-plane activity (lease end or
       * status transition) before an orphaned ready/active resource is reaped.
       * Default 10 min ≈ two default lease TTLs past any legitimate holder —
       * conservative engineering default, not a product TTL decision; the
       * retained-`unknown`-receipt question stays a separate product call.
       */
      orphanGraceMs: z.number().int().min(60_000).max(86_400_000).default(600_000),
      /**
       * WP13 step 5 delegation gate: whether long-task owner notifications
       * (takeover needed, resource quarantined) are sent at all. Composition-
       * level delegation only — a per-account preference plane is a separate
       * product decision, deliberately not encoded here.
       */
      ownerNotifications: z.boolean().default(true),
      /**
       * WP12 step 5 capacity limit: maximum interaction resources per node in
       * a provider-occupying status (provisioning/ready/active/draining/
       * quarantined) — launch and attach both count, quarantined rows too (a
       * leaked session must block new work, not buy capacity). The open
       * boundary refuses with `capacity_exceeded` beyond it. Default 8 is a
       * conservative engineering default for a local-driver node, not a
       * product capacity decision; the check is advisory under racing opens
       * until WP08 remote nodes bring per-node serialization.
       */
      maxLiveResourcesPerNode: z.number().int().min(1).max(64).default(8),
      /**
       * Host-registered CDP attach endpoints (§10.3, WP09): the ONLY attach
       * targets the driver will ever connect to. Models and clients quote the
       * ref, never a URL — an unregistered ref is an honest refusal. The
       * operator registering an endpoint vouches for that browser; attached
       * sessions are not egress-filtered (context-level routing would hijack
       * the user's own tabs in the shared context).
       */
      attachEndpoints: z
        .array(
          z.strictObject({
            ref: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
            url: z
              .string()
              .url()
              .max(2_048)
              .refine(
                (value) => /^https?:|^wss?:/.test(value),
                'attach endpoint must be an http(s)/ws(s) URL'
              )
          })
        )
        .max(16)
        .default([]),
      /** Node identity this process reports for resource ownership/dedupe. */
      nodeId: z.string().trim().min(1).max(128).default('local'),
      authorityDomain: z.string().trim().min(1).max(128).default('keeco-local')
    })
    .nullable()
    .default(null),
  /** Computer-use capability (WP08 minimal vertical): an explicit operator
   *  opt-in that mounts the CuaProvider (pinned cua-driver binary, CLI
   *  transport) in this process. null or absent = no computer provider is
   * composed and the computer.* tools answer provider_missing instead of
   *  pretending (fail-closed, same posture as browserUse). The binary must be
   *  the manifest-pinned, digest-verified installation from
   *  scripts/interaction/driver-manifest.json — the composition root verifies
   *  before composing. macOS TCC grants (Accessibility + Screen Recording for
   *  the driver binary) are a separate user action; a missing grant surfaces
   *  honestly through the provider's availabilityReason, never as a fake
   *  capability list. */
  computerUse: z
    .strictObject({
      /** Absolute path to the pinned cua-driver binary. */
      driverBinary: z.string().trim().min(1).max(1024),
      /** Private socket of the KeeComputerUse app-owned daemon. */
      driverSocket: z.string().trim().min(1).max(1024).nullable().default(null),
      /** Manifest-pinned driver version; must satisfy providerVersionSchema. */
      driverVersion: z
        .string()
        .regex(
          /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]{1,64})?(?:\+[0-9A-Za-z.-]{1,64})?$/
        ),
      /**
       * REQUIRED digest pin (§8): sha256 of the on-disk binary, lowercase hex.
       * The composition root hashes driverBinary at boot and refuses to
       * compose the whole computer family on any mismatch — a config that
       * enables computerUse without a pin fails closed (strict schema), the
       * same posture as the sandbox executable list. scripts/interaction/
       * driver-manifest.json records the provenance chain (upstream tarball
       * digest → extracted binary digest); THIS field is the runtime trust
       * anchor.
       */
      driverSha256: z.string().regex(/^[0-9a-f]{64}$/),
      /** Per-CLI-call wall budget (every driver call is a short-lived child). */
      driverTimeoutMs: z.number().int().min(1_000).max(600_000).default(60_000),
      /** Agent lease TTL for computer resources (WP03 lease semantics). */
      leaseTtlMs: z.number().int().min(10_000).max(3_600_000).default(300_000),
      /**
       * Capacity limit: maximum computer resources per node in a
       * provider-occupying status — quarantined rows count too (a leaked app
       * must block new work). Same vocabulary as browserUse.
       */
      maxLiveResourcesPerNode: z.number().int().min(1).max(64).default(8),
      /** Node identity this process reports for resource ownership/dedupe. */
      nodeId: z.string().trim().min(1).max(128).default('local'),
      authorityDomain: z.string().trim().min(1).max(128).default('keeco-local')
    })
    .nullable()
    .default(null),
  /** Remote interaction NODE process (WP10/WP11 remote-provider slice): the
   *  surface `npm run cli -- interaction-node pair|serve` consumes. This is
   *  the NODE machine's own declaration — which control plane to dial, where
   *  its credential and journal live, and how to launch local browsers. The
   *  process is deliberately database-free: pairing state, accounts and
   *  resources all stay control-plane side; the node's only durable truth is
   *  its FileNodeJournal. null or absent = the CLI commands refuse honestly
   *  (operator-declared surface, same posture as browserUse/computerUse). */
  interactionNode: z
    .strictObject({
      /** Control-plane origin (http/https) — WS and broker URLs derive from it. */
      apiOrigin: z
        .string()
        .trim()
        .url()
        .max(2048)
        .refine((value) => /^https?:\/\//.test(value), 'apiOrigin must be http(s)://'),
      /** Credential file written by `pair` (mode 0600) and read by `serve`. */
      credentialFile: z.string().trim().min(1).max(1024),
      /** FileNodeJournal JSONL path — the node's dedupe/crash-recovery truth. */
      journalFile: z.string().trim().min(1).max(1024),
      /** Root for per-resource Chromium profiles and download staging. */
      launchRoot: z.string().trim().min(1).max(1024),
      headless: z.boolean().default(true),
      viewport: z
        .strictObject({
          width: z.number().int().min(320).max(3840),
          height: z.number().int().min(240).max(2160)
        })
        .nullable()
        .default(null),
      /** Browser close grace before context destruction. */
      closeTimeoutMs: z.number().int().min(1_000).max(60_000).default(5_000),
      /** Reconnect backoff after a dropped link (grows to the max, resets on success). */
      reconnectInitialMs: z.number().int().min(250).max(60_000).default(1_000),
      reconnectMaxMs: z.number().int().min(1_000).max(600_000).default(30_000),
      /**
       * Periodic provider-capabilities re-push while connected (the cache
       * control-plane side carries a TTL; 0 = push only right after connect).
       */
      capabilitiesPushIntervalMs: z.number().int().min(0).max(3_600_000).default(60_000),
      /**
       * Loopback dev services THIS node's browser egress may admit (§10.1).
       * The control plane's own browserUse.devServices never travel to remote
       * nodes — a node is a separate machine and trust domain, so its operator
       * declares which loopback endpoints its own Chromium may reach. Absent =
       * every loopback navigation refuses with loopback_unmapped, exactly like
       * a control-plane launch without mappings.
       */
      devServices: z
        .array(
          z.strictObject({
            host: z.enum(['127.0.0.1', 'localhost', '::1']),
            port: z.number().int().min(1).max(65535),
            label: z.string().trim().min(1).max(128)
          })
        )
        .max(16)
        .default([])
    })
    .nullable()
    .default(null),
  knowledgeSubscription: z
    .strictObject({
      configuration: z.record(z.string().min(1).max(128), z.string().max(4096))
    })
    .optional(),
  /** knowledgeSubscription note: configuration.ffmpeg, configuration.ffprobe and the
   *  former networkHosts list are not configuration any more — FFmpeg and the extra
   *  CDN allowlist are set on the plugin page (or via knowledge.config.save) and
   *  persisted in the local database. configuration.modelTimeoutMs is fixed in code.
   *  Older files that still carry those keys are accepted; see
   *  stripRetiredKnowledgeSettings. */
  /** Installed-MCP serving (P25d, round-22 wiring): the standard package keys
   *  this process exposes to the model as plugin.<key> capabilities through
   *  the installed-MCP owner. Outbound MCP is operator-approved, so the served
   *  set is an operator declaration, never a package claim — every tool still
   *  requires a per-tenant approval row and per-call authorization. null or
   *  empty = no MCP executor registers and plugin.<key> capabilities stay
   *  undeclared (the binding authority refuses them, fail-closed). */
  mcp: z
    .strictObject({
      // Public connection targets declared by this deployment. Headers and tokens belong
      // to an actor's sealed MCP approval, never to the discovery response.
      discovery: z
        .array(
          z.strictObject({
            name: z.string().trim().min(1).max(100),
            url: z
              .string()
              .max(2048)
              .url()
              .refine((value) => {
                if (!URL.canParse(value)) return false;
                const target = new URL(value);
                const loopback =
                  target.hostname === 'localhost' ||
                  target.hostname === '[::1]' ||
                  (isIP(target.hostname) === 4 && target.hostname.startsWith('127.'));
                return (
                  /^https?:\/\//.test(value) &&
                  !target.username &&
                  !target.password &&
                  !/[?#]/.test(value) &&
                  (target.protocol === 'https:' || loopback)
                );
              }, 'Expected a public HTTPS endpoint or a loopback HTTP endpoint')
          })
        )
        .max(128)
        .refine(
          (entries) =>
            new Set(
              entries.map((entry) =>
                URL.canParse(entry.url) ? new URL(entry.url).href : entry.url
              )
            ).size === entries.length,
          'MCP discovery endpoints must be unique'
        )
        .optional(),
      servedPackages: z.array(z.string().trim().min(1).max(200)).max(64).default([]),
      /** Operator-approved stdio executables (B06/V89): a stdio MCP
       *  component's declared executableId must name one of these entries —
       *  the composition root spawns NOTHING else. Same trust posture as
       *  sandbox tools: an absolute entry path the operator vouches for,
       *  loaded from disk, never from the network or the package graph. */
      executables: z
        .array(
          z.strictObject({
            id: z.string().trim().min(1).max(200),
            entry: z.string().min(1).max(1024).refine(isAbsolute, 'absolute executable required'),
            args: z.array(z.string().min(1).max(1024)).max(64).default([])
          })
        )
        .max(64)
        .default([])
    })
    .nullable()
    .default(null),
  pluginCommunity: z
    .strictObject({
      origin: communityOrigin,
      publicOrigin: communityOrigin.optional(),
      publishOrigin: communityOrigin.optional(),
      identityKeyFile: z
        .string()
        .refine(isAbsolute, 'absolute signing key path required')
        .optional()
    })
    .optional(),
  modelHub: z
    .strictObject({
      origin: z
        .string()
        .url()
        .refine((value) => /^https?:\/\//.test(value)),
      publicUrl: z
        .string()
        .url()
        .refine((value) => /^https?:\/\//.test(value)),
      cacheFile: z.string().min(1),
      timeoutMs: z.number().int().min(100).max(30_000).default(3_000),
      freshMs: z.number().int().min(1000).max(3_600_000).default(60_000),
      maxStaleMs: z.number().int().min(60_000).max(604_800_000).default(86_400_000)
    })
    .nullable()
    .default(null),
  /** Skill Hub source adapters (community / linkee.ac.cn): read-side
   *  origins, timeouts and download caps only. API keys never live in YAML —
   *  they are sealed in the credential store and resolve through the
   *  credential port at request time. null or an empty source list = the hub
   *  routes answer "source not configured" instead of pretending an empty
   *  catalog is a live one. */
  skillHub: z
    .strictObject({
      sources: z
        .array(
          z.strictObject({
            key: z
              .string()
              .trim()
              .regex(/^[a-z][a-z0-9-]{0,23}$/),
            origin: z.string().trim().url().max(2048),
            publishOrigin: z.string().trim().url().max(2048).optional(),
            timeoutMs: z.number().int().min(1_000).max(120_000).default(15_000),
            searchRows: z.number().int().min(1).max(1_000).default(24),
            searchCacheMs: z.number().int().min(0).max(3_600_000).default(300_000),
            detailCacheMs: z.number().int().min(0).max(3_600_000).default(60_000),
            maxPackageBytes: z.number().int().min(1_024).max(16_777_216).default(16_777_216)
          })
        )
        .max(16)
        .default([])
    })
    .nullable()
    .default(null),
  /**
   * ACP stdio serving and OS-isolated peer spawning (P25c / P07-L).
   * null = CLI `acp serve`/`acp connect` refuse (the surface is operator-
   * declared, never implied by a local process). Isolation terms are
   * validated here so bootstrap can call `createOsIsolatedAgentHost`
   * without catching and downgrading: memoryBytes is not a field (macOS
   * cannot prove RLIMIT_AS); `open` network is not a field; credential
   * names are an allowlist whose values live in gitignored YAML.
   */
  acp: z
    .strictObject({
      serve: z
        .strictObject({
          /** Published agent identity reported on initialize. */
          agentInfo: z
            .strictObject({
              name: z.string().min(1).max(200).default('keeco'),
              title: z.string().min(1).max(200).optional(),
              version: z.string().min(1).max(40).default('0.1.0')
            })
            .prefault({}),
          /** Run-declared agent key (idempotency / publication pin). */
          agentKey: z.string().min(1).max(200).default('keeco-local'),
          /** Tools submitted with every ACP turn; empty = model-only. */
          tools: z.array(z.string().min(1).max(120)).max(64).default([]),
          /**
           * Operator-declared acting subject. A stdio process is not a
           * principal; this block is the host admission the CLI mints from.
           */
          subject: z.strictObject({
            kind: z.enum(['user', 'service']),
            id: z.string().min(1).max(200)
          }),
          admissionTtlMs: z.number().int().min(1_000).max(3_600_000).default(60_000)
        })
        .optional(),
      /**
       * Factory config for `createOsIsolatedAgentHost`. Required to spawn
       * untrusted ACP peers. Composition fails on unsupported platforms
       * rather than silently running without isolation.
       */
      isolation: z
        .strictObject({
          workspaceRoot: z
            .string()
            .min(1)
            .max(1024)
            .refine((value) => isAbsolute(value), 'acp.isolation.workspaceRoot must be absolute'),
          extraReadRoots: z
            .array(
              z
                .string()
                .min(1)
                .max(1024)
                .refine(
                  (value) => isAbsolute(value),
                  'acp.isolation.extraReadRoots must be absolute'
                )
            )
            .max(16)
            .default([]),
          extraWriteRoots: z
            .array(
              z
                .string()
                .min(1)
                .max(1024)
                .refine(
                  (value) => isAbsolute(value),
                  'acp.isolation.extraWriteRoots must be absolute'
                )
            )
            .max(16)
            .default([]),
          /** Deny-all, or an exact egress allowlist (no wildcards, no `open`). */
          network: z
            .union([
              z.literal('none'),
              z.strictObject({
                egress: z
                  .array(
                    z.strictObject({
                      host: z.string().min(1).max(253),
                      port: port,
                      protocol: z.enum(['http', 'https'])
                    })
                  )
                  .min(1)
                  .max(64)
              })
            ])
            .default('none'),
          /** Names the injector may be asked for; values never appear here. */
          credentialRefs: z
            .array(z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/))
            .max(32)
            .default([]),
          /**
           * Named credential values for the isolated child. Keys must be a
           * subset of credentialRefs. Belongs in gitignored local YAML only.
           */
          credentials: z
            .record(z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/), z.string())
            .default({}),
          /** Registry env keys a peer may pass (e.g. NODE_USE_ENV_PROXY). */
          allowedEnvKeys: z.array(z.string().min(1).max(128)).max(32).default([]),
          denyReadPaths: z.array(z.string().min(1).max(1024)).max(64).default([]),
          /**
           * OS-enforced limits. memoryBytes is intentionally absent: macOS
           * cannot prove it and requesting it is refused at the host.
           */
          limits: z
            .strictObject({
              cpuSeconds: z.number().int().min(1).max(86_400).optional(),
              wallClockMs: z.number().int().min(100).max(3_600_000).optional(),
              maxProcesses: z.literal(1).optional()
            })
            .default({})
        })
        .refine((value) => {
          const declared = new Set(value.credentialRefs);
          const supplied = Object.keys(value.credentials);
          return (
            supplied.every((name) => declared.has(name)) &&
            value.credentialRefs.every((name) => {
              const secret = value.credentials[name];
              return typeof secret === 'string' && secret.length > 0;
            })
          );
        }, 'acp.isolation.credentials must supply a non-empty value for every credentialRef and no extras')
        .nullable()
        .default(null),
      /** Approved external ACP agents the client role may spawn. */
      peers: z
        .array(
          z.strictObject({
            peerId: z.string().min(1).max(200),
            name: z.string().min(1).max(200),
            command: z
              .string()
              .min(1)
              .max(1024)
              .refine((value) => isAbsolute(value), 'acp.peers.command must be an absolute path'),
            args: z.array(z.string().max(1024)).max(64).default([]),
            cwd: z
              .string()
              .min(1)
              .max(1024)
              .refine((value) => isAbsolute(value), 'acp.peers.cwd must be absolute')
              .optional(),
            env: z.record(z.string().min(1).max(128), z.string()).default({}),
            trust: z.enum(['first-party', 'untrusted']).default('untrusted')
          })
        )
        .max(32)
        .default([])
    })
    .nullable()
    .default(null),
  /** Document Host callback surface (P14): short-lived bearer tokens sealing
   *  one tool invocation for out-of-process editing plugins. Requires the
   *  database (document authority) and the artifact plane (attachment bytes);
   *  null = the /host/v1 surface stays unmounted. */
  document: z
    .strictObject({
      /** HMAC key for host tokens: standard base64 of ≥16 bytes. Operator
       *  secret; belongs in gitignored local YAML only. */
      hostTokenKey: z.base64().refine((value) => Buffer.from(value, 'base64').length >= 16, {
        message: 'document.hostTokenKey must decode to at least 16 bytes'
      }),
      /** Legacy bound: 0 < ttl ≤ 120s. */
      hostTokenTtlMs: z.number().int().min(1000).max(120_000).default(60_000)
    })
    .nullable()
    .default(null),
  /** Channel callback surface (P15): provider webhooks and the channel Host
   *  callback at /host/v1/channels. hostTokenKey seals the short-lived bearer
   *  capability for installed channel accounts; null = the Host callback
   *  surface stays unmounted (provider webhooks still answer 404
   *  channel_not_registered until a channel plugin registers an adapter). */
  channels: z
    .strictObject({
      /** HMAC key for channel host tokens: standard base64 of ≥16 bytes.
       *  Operator secret; belongs in gitignored local YAML only. */
      hostTokenKey: z.base64().refine((value) => Buffer.from(value, 'base64').length >= 16, {
        message: 'channels.hostTokenKey must decode to at least 16 bytes'
      }),
      /** Legacy bound: 0 < ttl ≤ 120s. */
      hostTokenTtlMs: z.number().int().min(1000).max(120_000).default(60_000),
      /** Legacy Messaging.StatusNoticeEnabled default true. */
      statusNoticeEnabled: z.boolean().default(true),
      /** Legacy RateLimit.ChannelInboundLimit/Window: 60 per minute. */
      inboundRateLimit: z.number().int().min(1).max(100_000).default(60),
      inboundRateWindowMs: z.number().int().min(1000).max(3_600_000).default(60_000)
    })
    .nullable()
    .default(null),
  /** Knowledge-base retrieval engine (P16). See knowledgeConfigSchema. */
  knowledge: knowledgeConfigSchema.nullable().default(null),
  /** Platform-level authorization posture for governed workflow capability
   *  nodes (legacy UCP/DAP enforcement mode). Process-level, not persisted;
   *  operators may flip it at runtime via POST /api/v1/workflows/authorization-mode. */
  workflowRuntime: z
    .strictObject({
      authorizationMode: z.enum(['observe', 'enforce']).default('observe')
    })
    .prefault({}),
  /** Session-cookie identity (S2). Requires the database; users and sessions
   *  live in PostgreSQL, never in YAML. */
  identity: z
    .strictObject({
      /** Deprecated compatibility input, ignored by composition roots for one release. */
      mode: z.enum(['managed', 'local-default']).default('managed'),
      localOrigin: z.url().optional(),
      cookieName: z
        .string()
        .regex(/^[A-Za-z0-9_-]{1,64}$/)
        .default('keeco_session'),
      /** Set true behind TLS termination; local http development keeps false. */
      cookieSecure: z.boolean().default(false),
      sessionTtlMs: z.number().int().min(60_000).max(2_592_000_000).default(28_800_000),
      rememberMeTtlMs: z.number().int().min(3_600_000).max(31_536_000_000).default(2_592_000_000),
      maxLoginAttempts: z.number().int().min(3).max(20).default(5),
      lockoutMs: z.number().int().min(60_000).max(86_400_000).default(900_000),
      /** Deprecated recovery input only. Current password verification does not
       * consume this value or upgrade legacy SHA hashes. Retain existing values
       * for a separately verified migration; never log or export them. */
      legacyPasswordPepper: z.string().min(1).optional(),
      /** L2 tenant custom roles (legacy 0279 template system) — expert mode,
       *  DEFAULT OFF (RBAC target design §3/阶段 2). When disabled, tenant
       *  custom-role define/assign refuse with custom_roles_disabled. */
      customRoles: z
        .strictObject({
          enabled: z.boolean().default(false)
        })
        .prefault({})
    })
    .prefault({}),
  /** Compatibility verifier for existing application/Coding keys. Never exported to clients. */
  gateway: z
    .strictObject({
      legacyKeyPepper: z
        .string()
        .refine((value) => Buffer.byteLength(value, 'utf8') >= 32, {
          message: 'Legacy gateway key pepper must contain at least 32 bytes'
        })
        .optional()
    })
    .prefault({}),
  /** OS-managed startup credential file for product GitHub/Gitee OAuth applications. */
  repositoryOAuthFile: z.string().max(1024).refine(isAbsolute).nullable().default(null),
  /** Optional host DNS servers for GitHub/Gitee API requests on split-DNS networks. */
  repositoryDnsServers: z
    .array(z.union([z.ipv4(), z.ipv6()]))
    .max(8)
    .optional(),
  /** Provider-credential sealing for the database model catalog (P03).
   *  null disables the catalog surface and database model resolution.
   *  The master key seals provider credentials at rest (AES-256-GCM, legacy
   *  Go format compatible). Production obtains keys from an OS-managed
   *  credential through the startup-only credentialsFile reference. */
  secrets: z
    .strictObject({
      /** Standard base64 of exactly 32 bytes (generateMasterKey()). Required
       *  unless allowDevFallback is explicitly enabled. */
      masterKey: z.base64().length(44).optional(),
      /** Retired master keys kept decryptable inside a rotation window. */
      previousMasterKeys: z.array(z.base64().length(44)).default([]),
      /** Legacy fixed-seed development key. Local development only — never
       *  enable against real data; real deployments set masterKey. */
      allowDevFallback: z.boolean().default(false)
    })
    .refine((value) => value.masterKey !== undefined || value.allowDevFallback, {
      message: 'secrets.masterKey is required unless allowDevFallback is enabled'
    })
    .nullable()
    .default(null),
  /** Trace rolling storage (追踪板块). Hot rows live in PostgreSQL for
   *  hotRetentionDays; the archiver moves older traces as gzipped JSON to
   *  S3-compatible object storage (RustFS or Alibaba Cloud OSS) and the
   *  query path falls back there. archive: null keeps everything in
   *  PostgreSQL (archiving disabled). Credentials are infrastructure
   *  configuration and belong in gitignored local YAML only; never logged. */
  traces: z
    .strictObject({
      /** Days a completed trace stays in the hot table before archival. */
      hotRetentionDays: z.number().int().min(1).max(180).default(7),
      /** Minutes between rolling archive passes inside the API process. */
      archiveIntervalMinutes: z.number().int().min(5).max(1_440).default(60),
      archive: s3Connection('traces').nullable().default(null)
    })
    .prefault({}),
  /** Web-tool transport: standard proxy routing; DNS overrides apply only to direct requests. */
  websearch: z
    .strictObject({
      defaultProvider: z.enum(['duckduckgo', 'bing']).default('duckduckgo'),
      proxyMode: z.enum(['auto', 'direct', 'proxy']).default('auto'),
      proxyUrl: z
        .string()
        .url()
        .refine((value) => {
          const url = URL.parse(value);
          return (
            !!url &&
            ['http:', 'https:'].includes(url.protocol) &&
            !url.hash &&
            !url.search &&
            (url.pathname === '/' || url.pathname === '')
          );
        }, 'Expected an HTTP(S) proxy origin')
        .optional(),
      noProxy: z.string().default(''),
      dnsServers: z
        .array(z.union([z.ipv4(), z.ipv6()]))
        .max(8)
        .default([])
    })
    .superRefine((value, ctx) => {
      if (value.proxyMode === 'proxy' && !value.proxyUrl)
        ctx.addIssue({
          code: 'custom',
          path: ['proxyUrl'],
          message: 'proxy mode requires proxyUrl'
        });
      if (value.proxyMode === 'direct' && value.proxyUrl)
        ctx.addIssue({
          code: 'custom',
          path: ['proxyUrl'],
          message: 'direct mode must omit proxyUrl'
        });
    })
    .prefault({}),
  /** Development conveniences; never set in production deployments. */
  dev: z
    .strictObject({
      /** Single-port development: proxy the client dev server through the
       * gateway. Non-service paths (and WebSocket upgrades) forward to this
       * upstream instead of the built client bundle. */
      ui: z
        .strictObject({
          /** Explicit loopback aliases for local development (for example Nginx). */
          additionalOrigins: z
            .array(
              z
                .string()
                .url()
                .refine((value) => {
                  const url = new URL(value);
                  return (
                    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
                    url.protocol === 'http:' &&
                    url.origin === value
                  );
                }, 'Development aliases must be exact loopback HTTP origins')
            )
            .default([]),
          upstream: z
            .string()
            .refine(
              (v) => /^http:\/\/[^\s]+$/.test(v) && !v.endsWith('/'),
              'dev.ui.upstream must be an http:// URL without a trailing slash'
            )
        })
        .nullable()
        .default(null)
    })
    .prefault({}),
  /** Development-only model override for catalog-less environments. The
   *  production model authority is the database catalog (model-gateway);
   *  when a database and secrets are configured this block is ignored. */
  models: z
    .strictObject({
      default: z.strictObject({
        /** Legacy gateway protocol identifiers, so old provider records transfer. */
        protocol: z.enum(['openai.chat', 'anthropic.messages']),
        baseUrl: z
          .string()
          .url()
          .refine((v) => /^https?:\/\//.test(v)),
        model: z.string().min(1).max(200),
        apiKey: z.string().min(1),
        timeoutMs: z.number().int().min(1_000).max(600_000).default(120_000),
        maxTokens: z.number().int().positive().optional()
      })
    })
    .nullable()
    .default(null),
  /** Personal local runtime data root (edge-cloud T02/T03; interfaces.md §1).
   *  Absent/null = this config does not describe a personal-local entry — the
   *  host entry (not this schema) supplies ~/.keeco or an Electron private
   *  directory explicitly. Must be absolute: a relative value could silently
   *  land the authority database inside a working directory. */
  personal: z
    .strictObject({
      codingSandbox: z.enum(['auto', 'native', 'docker']).optional(),
      defaultEnterpriseOrigin: downloadPublisherSchema.shape.origin.max(2048).optional(),
      defaultEnterpriseName: defaultEnterpriseNameSchema.optional(),
      dataRoot: z
        .string()
        .trim()
        .min(1)
        .max(1024)
        .refine(isAbsolute, 'personal.dataRoot must be an absolute path'),
      /**
       * Default project workspace root (feat/project-default-workspace).
       * When set, every auto-created project workspace is placed directly
       * inside this directory and the drive ladder never runs — the user's
       * own decision always wins. Must be absolute for the same reason as
       * dataRoot above.
       */
      workspaceRoot: z
        .string()
        .trim()
        .min(1)
        .max(1024)
        .refine(isAbsolute, 'personal.workspaceRoot must be an absolute path')
        .optional(),
      /**
       * L1 threshold (D: preference) for the workspace root ladder, in bytes.
       * Defaults to 8 GiB (@keeco/storage WORKSPACE_MIN_FREE_DEFAULT_BYTES);
       * values below the 1 GiB floor are clamped by resolveWorkspaceMinFreeBytes,
       * never admitted silently.
       */
      workspacePolicy: z
        .strictObject({
          minFreeBytes: z.number().int().positive().optional()
        })
        .optional(),
      /**
       * A2 admission for the product entry (A05 Finding F channel, 2026-10-18):
       * `true` opts this host into the run ledger + delegation + initiator
       * compositions (local-entry's main() reads it; the argv stays frozen).
       * Absent keeps A1 — programmatic callers keep the explicit
       * startPersonalLocal option as their own authority and never read this.
       */
      admissionRuns: z.boolean().optional(),
      /**
       * Disk headroom policy (feat/disk-policy): the personal-local preflight
       * derives its minimum free-space requirement from the dataRoot's own
       * occupancy — clamp(2 × dataRootBytes, floor, ceiling). Both bounds are
       * optional; defaults live in @keeco/storage (1 GiB floor, 32 GiB
       * ceiling). A floor above the ceiling is a configuration error and is
       * rejected here, never clamped silently.
       */
      diskPolicy: z
        .strictObject({
          minFreeFloorBytes: z.number().int().positive().optional(),
          minFreeCeilingBytes: z.number().int().positive().optional()
        })
        .refine(
          (policy) =>
            policy.minFreeFloorBytes === undefined ||
            policy.minFreeCeilingBytes === undefined ||
            policy.minFreeFloorBytes <= policy.minFreeCeilingBytes,
          'personal.diskPolicy.minFreeFloorBytes must not exceed minFreeCeilingBytes'
        )
        .optional(),
      /** Optional user profile for native Codex skill discovery (equivalent to CODEX_HOME). */
      codexSkillProfile: nativeAcpPath.optional(),
      /** Desktop-only official runtime connection. A dedicated profile is
       * authenticated by the external runtime; KeeCo never copies credentials. */
      externalAgents: z
        .strictObject({
          codex: z
            .strictObject({
              executable: z.string().min(1).refine(isAbsolute, 'absolute executable required'),
              home: z.string().min(1).refine(isAbsolute, 'absolute dedicated profile required'),
              workspaceRoot: z
                .string()
                .min(1)
                .refine(isAbsolute, 'absolute workspace root required'),
              model: z.string().min(1).max(256).optional(),
              writable: z.boolean().default(false),
              timeoutMs: z.number().int().min(1000).max(600_000).default(180_000)
            })
            .nullable()
            .optional(),
          claudeCode: z
            .strictObject({
              executable: z.string().min(1).refine(isAbsolute, 'absolute executable required'),
              home: z.string().min(1).refine(isAbsolute, 'absolute dedicated profile required'),
              workspaceRoot: z
                .string()
                .min(1)
                .refine(isAbsolute, 'absolute workspace root required'),
              model: z.string().min(1).max(256).optional(),
              writable: z.boolean().default(false),
              timeoutMs: z.number().int().min(1000).max(600_000).default(180_000)
            })
            .nullable()
            .optional(),
          zcode: z.null().optional(),
          workbuddy: z.null().optional(),
          cursor: nativeAcpConnectionSchema
            .refine((c) => c.provider === 'cursor')
            .nullable()
            .optional(),
          'deepseek-harness': nativeAcpConnectionSchema
            .refine((c) => c.provider === 'deepseek-harness')
            .nullable()
            .optional(),
          openclaw: nativeAcpConnectionSchema
            .refine((c) => c.provider === 'openclaw')
            .nullable()
            .optional(),
          'hermes-agent': nativeAcpConnectionSchema
            .refine((c) => c.provider === 'hermes-agent')
            .nullable()
            .optional(),
          opencode: z
            .strictObject({
              executable: z.string().min(1).refine(isAbsolute, 'absolute executable required'),
              home: z.string().min(1).refine(isAbsolute, 'absolute dedicated profile required'),
              workspaceRoot: z
                .string()
                .min(1)
                .refine(isAbsolute, 'absolute workspace root required'),
              model: z.string().min(1).max(256).optional(),
              writable: z.boolean().default(false),
              egressHosts: z
                .array(
                  z
                    .string()
                    .url()
                    .refine((origin) => {
                      const url = URL.parse(origin);
                      return (
                        !!url &&
                        ['http:', 'https:'].includes(url.protocol) &&
                        !url.username &&
                        !url.password &&
                        url.pathname === '/' &&
                        !url.search &&
                        !url.hash
                      );
                    }, 'HTTP(S) origins required')
                )
                .max(16)
                .default([]),
              timeoutMs: z.number().int().min(1000).max(600_000).default(180_000)
            })
            .nullable()
            .optional()
        })
        .optional(),
      /**
       * Outbound delegation cloud origin (A04 request 13 second half,
       * 2026-10-18): the base this host's delegation initiator dials for
       * `cloud:<tenantId>` target scopes. An ORIGIN only — scheme://host
       * [:port]; no path, query, or credentials — pure infrastructure
       * placement (which cloud this host belongs to), never a business
       * credential (those live in the identity pairing domain). Absent ⇒
       * cloud scopes stay honestly unrouted: orders hold durably in the
       * outbox and R01 reconcile retries once an origin is configured.
       */
      cloudOrigin: z
        .string()
        .trim()
        .max(2048)
        .refine((value) => {
          // URL.parse never throws — malformed input is reported as null.
          const parsed = URL.parse(value);
          if (parsed === null) return false;
          return (
            (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
            (parsed.pathname === '/' || parsed.pathname === '') &&
            parsed.search === '' &&
            parsed.username === '' &&
            parsed.password === ''
          );
        }, 'personal.cloudOrigin must be an http(s) origin (scheme://host[:port]; no path, query, or credentials)')
        .optional(),
      /**
       * Outbound HTTP(S) proxy for public model-provider calls on a headless
       * personal host (CLI/container) that has no desktop proxy channel. The
       * desktop host delegates routing to the OS through the private control
       * channel and ignores this; only a host without that channel uses it.
       * An ORIGIN only — scheme://host[:port]; no path, query, or credentials.
       * Absent ⇒ direct routing (the historical fail-closed behavior).
       */
      proxy: z
        .strictObject({
          url: z
            .string()
            .trim()
            .max(2048)
            .refine((value) => {
              const parsed = URL.parse(value);
              return (
                parsed !== null &&
                ['http:', 'https:'].includes(parsed.protocol) &&
                (parsed.pathname === '/' || parsed.pathname === '') &&
                parsed.search === '' &&
                parsed.hash === '' &&
                parsed.username === '' &&
                parsed.password === ''
              );
            }, 'personal.proxy.url must be an http(s) origin (scheme://host[:port]; no path, query, or credentials)'),
          /** Comma/space separated suffix rules; `*` bypasses the proxy for all. */
          noProxy: z.string().trim().max(4096).default('')
        })
        .optional()
    })
    .refine((value) => !value.defaultEnterpriseName || !!value.defaultEnterpriseOrigin, {
      path: ['defaultEnterpriseName'],
      message: 'personal.defaultEnterpriseName requires personal.defaultEnterpriseOrigin'
    })
    .nullable()
    .default(null)
});
export type AppConfig = z.infer<typeof configSchema>;
export type DatabaseConfig = NonNullable<AppConfig['database']>;

/** Value-free notices for compatibility inputs that have no runtime effect. */
export function configurationDeprecations(config: AppConfig): string[] {
  const warnings: string[] = [];
  if (config.identity.mode === 'local-default')
    warnings.push('identity.mode is deprecated. The trusted host selects the identity mode.');
  if (config.identity.legacyPasswordPepper !== undefined)
    warnings.push(
      'identity.legacyPasswordPepper is retained for recovery only and is not used by current password verification; migrate historical credentials explicitly.'
    );
  return warnings;
}

export function configPath(args: string[]): string {
  const flag = args.indexOf('--config');
  if (flag >= 0 && (!args[flag + 1] || args[flag + 1]?.startsWith('--'))) {
    throw new Error('--config requires a YAML file path');
  }
  return resolve(flag >= 0 ? args[flag + 1]! : 'config/local.yaml');
}

// The digest of the shipped pre-Bundle knowledge-subscription adapter. Migration never reads or executes it.
const retiredKnowledgeAdapterDigest =
  '4b4225d216e74def979b2c412abb7190e26a9de698a7a7219242bb9e93287631';
const configObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function omitRetiredKeeConfig(value: unknown): unknown {
  if (!configObject(value)) return value;
  if (
    !Object.hasOwn(value, 'companionWorkerAuthority') &&
    !Object.hasOwn(value, 'notificationPush')
  )
    return value;
  const next = { ...value };
  delete next.companionWorkerAuthority;
  delete next.notificationPush;
  return next;
}

function upgradeRetiredHostAdapters(value: unknown): unknown {
  if (!configObject(value) || !configObject(value.mcp) || !Array.isArray(value.mcp.executables))
    return value;
  const executables = [];
  let settings = value.knowledgeSubscription as
    { configuration: Record<string, string> } | undefined;
  for (const program of value.mcp.executables) {
    if (!configObject(program) || !Object.hasOwn(program, 'hostAdapter')) {
      executables.push(program);
      continue;
    }
    // Remove the whole retired program. Keeping its stdio entry would leave a second execution path.
    const adapter = program.hostAdapter;
    if (
      program.id !== 'knowledge-subscription' ||
      !configObject(adapter) ||
      adapter.resources !== 'host' ||
      adapter.sha256 !== retiredKnowledgeAdapterDigest ||
      typeof adapter.entry !== 'string' ||
      !isAbsolute(adapter.entry) ||
      !adapter.entry.endsWith('/engine/host-adapter.mjs') ||
      !Array.isArray(program.args) ||
      program.args.length !== 1 ||
      typeof program.args[0] !== 'string' ||
      // Separator-normalized: legacy configs may carry posix-style paths on Windows.
      program.args[0].replaceAll('\\', '/') !==
        join(dirname(adapter.entry), 'server.mjs').replaceAll('\\', '/') ||
      !configObject(adapter.configuration)
    )
      continue;
    if (value.knowledgeSubscription !== undefined) continue; // Explicit Bundle settings take precedence.
    if (settings !== undefined)
      throw Error('Ambiguous knowledge-subscription registrations in mcp.executables');
    const capabilities = adapter.capabilities;
    const required = [
      'model.chat',
      'network.request',
      'artifacts.write',
      'progress.report',
      'artifacts.deliver'
    ];
    if (adapter.configuration.ffmpeg)
      required.push(
        'artifacts.context',
        'artifacts.read',
        'speech.synthesize',
        'video.render',
        'ids.allocate',
        'network.request'
      );
    // A customized, restricted legacy grant cannot imply the full set of Bundle host operations.
    if (
      !Array.isArray(capabilities) ||
      required.some((operation) => !capabilities.includes(operation))
    )
      continue;
    settings = { configuration: adapter.configuration as Record<string, string> };
  }
  return {
    ...value,
    mcp: { ...value.mcp, executables },
    ...(settings === undefined ? {} : { knowledgeSubscription: settings })
  };
}

/** ffmpeg, ffprobe and the CDN allowlist moved from config.yaml to the plugin page
 *  (persisted locally), and modelTimeoutMs is fixed in code. Older files may still
 *  carry them; drop the retired keys so a strict schema keeps accepting the file
 *  instead of failing the whole startup. */
function stripRetiredKnowledgeSettings(value: unknown): unknown {
  if (!configObject(value)) return value;
  const settings = value.knowledgeSubscription;
  if (!configObject(settings)) return value;
  const { networkHosts: _retiredHosts, ...rest } = settings;
  if (!configObject(rest.configuration)) return { ...value, knowledgeSubscription: rest };
  const configuration = { ...rest.configuration };
  // Page-owned: a stale file value must never resurrect a path the user cleared on the page.
  delete configuration.ffmpeg;
  delete configuration.ffprobe;
  // Fixed in code: a file value must never override the built-in timeout.
  delete configuration.modelTimeoutMs;
  return { ...value, knowledgeSubscription: { ...rest, configuration } };
}

export async function loadConfig(filename: string): Promise<AppConfig> {
  let content: string;
  try {
    content = await readFile(filename, 'utf8');
  } catch {
    throw new Error('Configuration unavailable. Run npm run setup or supply --config <file>.');
  }
  let data: unknown;
  try {
    data = parse(content, { maxAliasCount: 20 });
  } catch {
    throw new Error('Invalid YAML configuration. Check syntax; values are not logged.');
  }
  // Only the trusted operator's config can name this file. Production uses
  // systemd LoadCredentialEncrypted and a read-only credential mount; key
  // bytes never belong to the release YAML or source snapshot.
  if (data && typeof data === 'object' && !Array.isArray(data) && 'credentialsFile' in data) {
    const raw = data as Record<string, unknown>;
    const filename = raw.credentialsFile;
    if (typeof filename !== 'string' || !isAbsolute(filename))
      throw new Error('Invalid configuration fields: credentialsFile');
    try {
      const info = await stat(filename);
      if (!info.isFile() || info.size > 16384 || (info.mode & 0o077) !== 0)
        throw new Error('permissions');
      const credentials = z
        .strictObject({
          masterKey: z.base64().length(44),
          previousMasterKeys: z.array(z.base64().length(44)).default([]),
          legacyKeyPepper: z.string().min(32).optional(),
          legacyPasswordPepper: z.string().min(1).optional()
        })
        .parse(JSON.parse(await readFile(filename, 'utf8')));
      const existing = raw.secrets as Record<string, unknown> | null | undefined;
      const gateway = raw.gateway as Record<string, unknown> | undefined;
      const identity = raw.identity as Record<string, unknown> | undefined;
      if (existing?.masterKey || gateway?.legacyKeyPepper || identity?.legacyPasswordPepper)
        throw new Error('ambiguous key sources');
      raw.secrets = {
        ...existing,
        masterKey: credentials.masterKey,
        previousMasterKeys: credentials.previousMasterKeys,
        allowDevFallback: false
      };
      raw.gateway = {
        ...gateway,
        ...(credentials.legacyKeyPepper ? { legacyKeyPepper: credentials.legacyKeyPepper } : {})
      };
      raw.identity = {
        ...identity,
        ...(credentials.legacyPasswordPepper
          ? { legacyPasswordPepper: credentials.legacyPasswordPepper }
          : {})
      };
      delete raw.credentialsFile;
    } catch {
      throw new Error('Runtime credentials unavailable or invalid; values are not logged.');
    }
  }
  const result = configSchema.safeParse(
    stripRetiredKnowledgeSettings(upgradeRetiredHostAdapters(omitRetiredKeeConfig(data)))
  );
  if (!result.success) {
    const fields = result.error.issues.map((i) => i.path.join('.') || 'root').join(', ');
    throw new Error(`Invalid configuration fields: ${fields}`);
  }
  return new PlatformPluginConfiguration(
    result.data.pluginConfigurationFile ?? `${filename}.plugins.enc`,
    result.data
  ).load();
}

export function apiOrigin(config: AppConfig): string {
  const hostname = config.server.host === '0.0.0.0' ? '127.0.0.1' : config.server.host;
  return `http://${hostname === '::1' ? '[::1]' : hostname}:${config.server.port}`;
}

export {
  selectApplicationStorage,
  type ApplicationStorageConfiguration
} from './application-storage.js';

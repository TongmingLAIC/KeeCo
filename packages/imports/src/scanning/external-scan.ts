import { normalizeInstructions, normalizeSecrets } from './external-scan-results.js';
import { chmod, copyFile, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  externalInventoryDigest,
  snapshotInventory,
  validateInventory
} from './external-scan-inventory.js';
import { runScanProcess } from './external-scan-process.js';
import {
  digest,
  EXTERNAL_SCAN_POLICY,
  GITLEAKS_CONFIG,
  INSTRUCTION_RULES,
  RULES_DIGEST,
  SCAN_LIMITS,
  ScanFailure,
  scanEngineIdentity,
  scanEnginePins
} from './external-scan-policy.js';
import type { ExternalScanResult, ScanFile, ScanRequest } from './external-scan-policy.js';

export interface ExternalScannerSettings {
  /** Trusted host installation, not a package-provided path or executable. */
  toolDirectory: string;
  tempDirectory?: string;
  /** Host may only tighten ceilings. */
  invocationMs?: number;
  scanMs?: number;
}
const incomplete = (reason: string): never => {
  throw new ScanFailure('failed', reason);
};

/** Scanner-only evidence. A result is NOT a publication ticket or a source/signature assertion.
 * The next trusted intake must persist and bind host-issued scans; never accept reports from HTTP callers.
 * One active scan per instance, one native child at a time (below the two-child ceiling).
 */
export class ExternalContentScanner {
  private readonly settings: Readonly<ExternalScannerSettings>;
  private active: Promise<ExternalScanResult> | undefined;
  private controller: AbortController | undefined;
  private disposed = false;
  constructor(settings: ExternalScannerSettings) {
    if (
      !isAbsolute(settings.toolDirectory) ||
      (settings.tempDirectory !== undefined && !isAbsolute(settings.tempDirectory))
    )
      throw new Error('扫描器宿主路径必须是绝对路径。');
    for (const [value, ceiling] of [
      [settings.invocationMs, SCAN_LIMITS.invocationMs],
      [settings.scanMs, SCAN_LIMITS.scanMs]
    ]) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0 || value > ceiling!))
        throw new Error('扫描器宿主限制无效。');
    }
    this.settings = Object.freeze({ ...settings });
  }
  scan(request: ScanRequest, signal?: AbortSignal): Promise<ExternalScanResult> {
    const result: ExternalScanResult = {
      status: 'failed',
      reason: 'incomplete',
      completedAt: '',
      inventoryDigest: null,
      contentDigest: null,
      policy: EXTERNAL_SCAN_POLICY,
      rulesDigest: RULES_DIGEST,
      sourceEvidenceDigest: null,
      engines: [],
      findings: [],
      checks: {
        inventory: { status: 'not-run', files: [] },
        secrets: { status: 'not-run', files: [] },
        instructions: { status: 'not-run', files: [] },
        dependencies: { status: 'not-run', files: [] },
        source: { status: 'external-required', files: [] }
      }
    };
    let files: ScanFile[];
    try {
      if (this.disposed || this.active)
        throw new ScanFailure('unavailable', this.disposed ? 'scanner-disposed' : 'scanner-busy');
      // No await before copying every byte and binding the trusted intake's expected inventory.
      files = snapshotInventory(request.files);
      result.inventoryDigest = externalInventoryDigest(files);
      result.contentDigest = digest(
        Buffer.concat(
          [...files]
            .sort((a, b) => a.path.localeCompare(b.path))
            .map((file) => Buffer.from(file.content))
        )
      );
      if (result.inventoryDigest !== request.expectedInventoryDigest)
        incomplete('inventory-mismatch');
      if (
        request.sourceEvidenceDigest !== null &&
        !/^[a-f0-9]{64}$/.test(request.sourceEvidenceDigest)
      )
        throw new ScanFailure('unsupported', 'invalid-source-binding');
      result.sourceEvidenceDigest = request.sourceEvidenceDigest;
      validateInventory(files);
      result.checks.inventory = { status: 'complete', files: files.map((file) => file.path) };
      result.checks.dependencies = {
        status: 'not-applicable',
        files: files.map((file) => file.path)
      };
    } catch (error) {
      return Promise.resolve(this.finish(result, error));
    }
    const controller = new AbortController();
    this.controller = controller;
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) controller.abort();
    let deadline = false;
    const timer = setTimeout(() => {
      deadline = true;
      controller.abort();
    }, this.settings.scanMs ?? SCAN_LIMITS.scanMs);
    const active = this.execute(files, result, controller.signal)
      .catch((error) =>
        this.finish(result, deadline ? new ScanFailure('timeout', 'scan-timeout') : error)
      )
      .finally(() => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        this.active = undefined;
        this.controller = undefined;
      });
    this.active = active;
    return active;
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    this.controller?.abort();
    await this.active;
  }
  private finish(result: ExternalScanResult, error?: unknown): ExternalScanResult {
    if (error) {
      result.status = error instanceof ScanFailure ? error.status : 'failed';
      result.reason = error instanceof ScanFailure ? error.reason : 'scanner-error';
    }
    result.completedAt = new Date().toISOString();
    return result;
  }
  private async checkPins(root: string, pins: Readonly<Record<string, string>>): Promise<void> {
    for (const [path, expected] of Object.entries(pins)) {
      const filename = join(root, path);
      let handle;
      try {
        handle = await open(
          filename,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          throw new ScanFailure('unavailable', 'engine-unavailable');
        return incomplete('engine-integrity');
      }
      try {
        const info = await handle.stat();
        const maximum = 256 * 1024 * 1024;
        if (!info.isFile() || info.size > maximum) incomplete('engine-integrity');
        const hash = createHash('sha256');
        const buffer = Buffer.alloc(64 * 1024);
        let total = 0;
        for (;;) {
          const { bytesRead } = await handle.read(buffer);
          if (!bytesRead) break;
          total += bytesRead;
          if (total > maximum) incomplete('engine-integrity');
          hash.update(buffer.subarray(0, bytesRead));
        }
        if (total !== info.size || hash.digest('hex') !== expected) incomplete('engine-integrity');
      } finally {
        await handle.close();
      }
    }
  }
  private async execute(
    files: ScanFile[],
    result: ExternalScanResult,
    signal: AbortSignal
  ): Promise<ExternalScanResult> {
    const pins = scanEnginePins();
    if (!pins) throw new ScanFailure('unavailable', 'unsupported-engine-platform');
    let stage: string | undefined;
    try {
      await this.checkPins(this.settings.toolDirectory, pins);
      if (signal.aborted) throw new ScanFailure('cancelled', 'scan-cancelled');
      stage = await mkdtemp(join(this.settings.tempDirectory ?? tmpdir(), 'keeco-external-scan-'));
      await chmod(stage, 0o700);
      const engineRoot = join(stage, 'engines');
      await mkdir(join(engineRoot, 'libs'), { recursive: true, mode: 0o700 });
      for (const path of Object.keys(pins)) {
        await copyFile(join(this.settings.toolDirectory, path), join(engineRoot, path));
        await chmod(join(engineRoot, path), 0o500);
      }
      await this.checkPins(engineRoot, pins);
      const run = (executable: string, args: string[], stdin?: Uint8Array) =>
        runScanProcess({
          executable: join(engineRoot, executable),
          args,
          cwd: stage!,
          signal,
          ...(stdin === undefined ? {} : { stdin }),
          ...(this.settings.invocationMs === undefined
            ? {}
            : { timeoutMs: this.settings.invocationMs })
        });
      const gversion = await run('gitleaks', ['version']);
      const sversion = await run('semgrep-core', ['-version']);
      if (
        gversion.code !== 0 ||
        gversion.stdout.trim() !== '8.30.1' ||
        sversion.code !== 0 ||
        sversion.stdout.trim() !== 'semgrep-core version: 1.183.0 (08c107344d)'
      )
        incomplete('engine-version');
      result.engines = scanEngineIdentity(pins);
      const rules = join(stage, 'rules.json');
      const config = join(stage, 'gitleaks.toml');
      await writeFile(rules, INSTRUCTION_RULES, { mode: 0o400 });
      await writeFile(config, GITLEAKS_CONFIG, { mode: 0o400 });
      const ignore = join(stage, 'empty-ignore');
      await writeFile(ignore, '', { mode: 0o400 });
      const sourceRoot = join(stage, 'source');
      await mkdir(sourceRoot, { mode: 0o700 });
      const mapped = new Map<string, ScanFile>();
      // Neutral physical names avoid platform case/ignore/extension behavior; logical names stay in inventory evidence.
      for (const [index, file] of files.entries()) {
        const path = join(sourceRoot, `${index}.txt`);
        await writeFile(path, file.content, { mode: 0o400 });
        mapped.set(path, file);
      }
      const targets = join(stage, 'targets.json');
      const targetBytes = JSON.stringify([
        'Targets',
        [...mapped.keys()].map((path) => [
          'CodeTarget',
          {
            path: { fpath: path, ppath: `/${path.slice(path.lastIndexOf('/') + 1)}` },
            analyzer: 'spacegrep',
            products: ['sast']
          }
        ])
      ]);
      await writeFile(targets, targetBytes, { mode: 0o400 });
      const semantic = await run('semgrep-core', [
        '-json_nodots',
        '-j',
        '1',
        '-strict',
        '-disable_rule_paths',
        '-no_filter_irrelevant_rules',
        '-no_filter_irrelevant_patterns',
        '-timeout',
        '5',
        '-max_memory',
        '256',
        '-max_match_per_file',
        '201',
        '-rules',
        rules,
        '-targets',
        targets
      ]);
      normalizeInstructions(semantic, mapped, result);
      for (const file of files) {
        const secrets = await run(
          'gitleaks',
          [
            'stdin',
            '--config',
            config,
            '--gitleaks-ignore-path',
            ignore,
            '--ignore-gitleaks-allow',
            '--no-banner',
            '--no-color',
            '--redact=100',
            '--max-decode-depth',
            '0',
            '--max-archive-depth',
            '0',
            '--timeout',
            '25',
            '--report-format',
            'json',
            '--report-path',
            '-',
            '--log-level',
            'info'
          ],
          file.content
        );
        normalizeSecrets(secrets, file, result);
      }
      result.checks.secrets.status = 'complete';
      await this.checkPins(engineRoot, pins);
      await this.checkPins(this.settings.toolDirectory, pins);
      if (
        digest(await readFile(rules)) !== digest(INSTRUCTION_RULES) ||
        digest(await readFile(config)) !== digest(GITLEAKS_CONFIG) ||
        digest(await readFile(targets)) !== digest(targetBytes) ||
        (await readFile(ignore)).length
      )
        incomplete('rules-integrity');
      for (const [path, file] of mapped)
        if (digest(await readFile(path)) !== digest(file.content)) incomplete('inventory-mismatch');
      if (signal.aborted) throw new ScanFailure('cancelled', 'scan-cancelled');
      result.status = result.findings.length ? 'failed' : 'passed';
      result.reason = result.findings.length ? 'blocking-findings' : 'passed-current-checks';
      return this.finish(result);
    } finally {
      if (stage) await rm(stage, { recursive: true, force: true });
    }
  }
}

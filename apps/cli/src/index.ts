import { resolve } from 'node:path';
import { apiOrigin, configPath, loadConfig } from '@keeco/config';
import { systemStatusSchema, monitorSnapshotSchema } from '@keeco/contracts';
import {
  createPool,
  migrate,
  acquireRuntimeAdmission,
  assertTrialEntrypoint,
  assertReleaseSchema,
  RuntimeAdmissionError,
  postgresEngine
} from '@keeco/storage';
import { PgRunStore } from '@keeco/agent-runtime';
import {
  IdentityService,
  AccountIdentityService,
  LoginThrottle,
  SqlIdentityStore
} from '@keeco/identity';
import { generateMasterKey } from '@keeco/secrets';
import { runsCommand } from './runs.js';
import { usersCommand } from './users.js';
import { migrateIdentityCommand } from './migrate-identity.js';
import { restoreLegacyPasswordsCommand } from './restore-legacy-passwords.js';
import { acpCommand } from './acp-command.js';
import { workerCommand } from './worker.js';
import { interactionNodeCommand } from './interaction-node.js';

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.length === 0) {
    console.log(
      'KeeCo CLI\n  doctor [--config file]\n  monitor [--config file]\n  db migrate [--through NNNN | --allow-runtime-identity-rename] [--config file]  (safe prefix, or the explicit 0154 identity-rename cutover)\n  db migrate-identity [--apply] [--source-schema public] [--config file]  (legacy users → identity; dry-run by default)\n  db restore-legacy-passwords [--apply] [--source-schema public] [--config file]  (repair forced-reset hashes from legacy users; dry-run by default)\n  runs list|show|events [--config file]  (ledger observation; runs --help)\n  users list|create|reset-password [--config file]  (identity bootstrap; users --help)\n  worker [--once | --publication sha256:...] [--trusted-local] [--config file]  (independent execution worker; SIGINT/SIGTERM drains)\n  acp serve|connect [--config file]  (ACP stdio agent / isolated peer; acp --help)\n  interaction-node pair|serve|status [--config file]  (remote interaction node process; interaction-node --help)\n  secrets generate-key  (print a fresh base64 master key for the secrets.masterKey setting)'
    );
    return;
  }
  // Key bootstrap must work before any configuration exists.
  if (args[0] === 'secrets' && args[1] === 'generate-key') {
    console.log(generateMasterKey());
    return;
  }
  const config = await loadConfig(configPath(args));
  if (args[0] === 'users') {
    if (!config.database) throw new Error('Configure database in YAML before managing users');
    const pool = createPool(config.database, () => console.error('Database connection lost'));
    try {
      const identity = new IdentityService({
        store: new SqlIdentityStore(postgresEngine(pool, { detached: true })),
        tenantId: config.runtime.tenantId
      });
      const accounts = new AccountIdentityService(pool, {
        sessionTtlMs: config.identity.sessionTtlMs,
        rememberMeTtlMs: config.identity.rememberMeTtlMs,
        throttle: new LoginThrottle({
          maxAttempts: config.identity.maxLoginAttempts,
          lockoutMs: config.identity.lockoutMs
        })
      });
      await usersCommand(args.slice(1), identity, accounts);
      accounts.close();
      await accounts.drain();
    } finally {
      await pool.end();
    }
    return;
  }
  if (args[0] === 'runs') {
    if (!config.database) throw new Error('Configure database in YAML before inspecting runs');
    const pool = createPool(config.database, () => console.error('Database connection lost'));
    try {
      await runsCommand(args.slice(1), new PgRunStore(pool), {
        tenantId: config.runtime.tenantId,
        workspaceId: config.runtime.workspaceId
      });
    } finally {
      await pool.end();
    }
    return;
  }
  if (args[0] === 'db' && args[1] === 'migrate') {
    if (!config.database) throw new Error('Configure database in YAML before migrating');
    const throughIndex = args.indexOf('--through');
    if (throughIndex !== args.lastIndexOf('--through'))
      throw new Error('Specify --through only once');
    const throughVersion = throughIndex < 0 ? undefined : args[throughIndex + 1];
    if (throughIndex >= 0 && (!throughVersion || throughVersion.startsWith('--')))
      throw new Error('--through requires a migration version');
    // P09/0154: the runtime identity renames are a cutover migration (stopped
    // writers + verified backup + new build). The flag is the operator's
    // explicit acknowledgment of that order, mirroring the UUID v7 gate.
    const renameIndex = args.indexOf('--allow-runtime-identity-rename');
    if (renameIndex !== args.lastIndexOf('--allow-runtime-identity-rename'))
      throw new Error('Specify --allow-runtime-identity-rename only once');
    if (renameIndex >= 0 && throughVersion)
      throw new Error('--allow-runtime-identity-rename applies the full head, not a prefix');
    const admission = await acquireRuntimeAdmission(config.database, true, () => process.exit(1));
    const pool = createPool(config.database, () => console.error('Database connection lost'));
    try {
      console.log(
        JSON.stringify(
          {
            applied: await migrate(pool, resolve('migrations'), config.database.schema, {
              ...(throughVersion ? { throughVersion } : {}),
              ...(renameIndex >= 0 ? { allowRuntimeIdentityRename: true } : {})
            })
          },
          null,
          2
        )
      );
    } finally {
      await pool.end();
      await admission.release();
    }
    return;
  }
  if (args[0] === 'db' && args[1] === 'migrate-identity') {
    if (!config.database) throw new Error('Configure database in YAML before migrating identity');
    const pool = createPool(config.database, () => console.error('Database connection lost'));
    try {
      await migrateIdentityCommand(args.slice(2), pool, config.runtime.tenantId);
    } finally {
      await pool.end();
    }
    return;
  }
  if (args[0] === 'db' && args[1] === 'restore-legacy-passwords') {
    if (!config.database) throw new Error('Configure database in YAML before restoring passwords');
    const pool = createPool(config.database, () => console.error('Database connection lost'));
    try {
      await restoreLegacyPasswordsCommand(args.slice(2), pool);
    } finally {
      await pool.end();
    }
    return;
  }
  if (args[0] === 'acp') {
    assertTrialEntrypoint(config, 'acp');
    const admission = config.database
      ? await acquireRuntimeAdmission(
          config.database,
          false,
          () => process.exit(1),
          config.runtime.authority
        )
      : null;
    try {
      if (config.database) await assertReleaseSchema(config.database);
      await acpCommand(args.slice(1), config);
    } finally {
      await admission?.release();
    }
    return;
  }
  if (args[0] === 'interaction-node') {
    // The node process is deliberately database-free (journal + credential
    // file + local browsers only) — no runtime admission, no schema check.
    await interactionNodeCommand(args.slice(1), config);
    return;
  }
  if (args[0] === 'worker') {
    assertTrialEntrypoint(config, 'worker');
    const admission = config.database
      ? await acquireRuntimeAdmission(
          config.database,
          false,
          () => process.exit(1),
          config.runtime.authority
        )
      : null;
    try {
      if (config.database) await assertReleaseSchema(config.database);
      await workerCommand(args.slice(1), config);
    } finally {
      await admission?.release();
    }
    return;
  }
  if (args[0] !== 'doctor' && args[0] !== 'monitor') throw new Error('Unknown command; use --help');
  const response = await fetch(
    `${apiOrigin(config)}/api/v1/${args[0] === 'doctor' ? 'system' : 'monitor/events'}`,
    { signal: AbortSignal.timeout(5000) }
  );
  if (!response.ok) throw new Error(`API returned HTTP ${response.status}`);
  const data: unknown = await response.json();
  if (args[0] === 'doctor') {
    const status = systemStatusSchema.parse(data);
    console.log(JSON.stringify(status, null, 2));
    if (!status.ready) process.exitCode = 1;
  } else console.log(JSON.stringify(monitorSnapshotSchema.parse(data), null, 2));
}

main().catch((error: unknown) => {
  if (error instanceof RuntimeAdmissionError) console.error(error.code);
  console.error(
    'Command failed. Check command, YAML configuration and service availability. No credential values are logged.'
  );
  process.exitCode = 1;
});

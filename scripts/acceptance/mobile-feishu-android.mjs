import { execFile } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { preflight, startGateway } from './mobile-feishu-android-gateway.mjs';

// --mode preflight checks only the model catalog, without a device or inference call.
// With a separately installed QA pair, run this script with --serial ID --package PACKAGE.
// Default is fixture/both. Real modes require --mode authorize|read|live and --case calendar|tasks|both.
// Model configuration uses the gateway's stdin JSON or KEECO_ACCEPTANCE_MODEL_* only.
const runner = 'androidx.test.runner.AndroidJUnitRunner';
const test = 'ac.cn.tlaic.keeco.trusted.FeishuConversationInstrumentedTest#acceptance';
const localAdb = fileURLToPath(
  new URL('../../.local/android-device-execution/toolchain/sdk/platform-tools/adb', import.meta.url)
);
const booleanFields = new Set([
  'hostReady',
  'application',
  'consent',
  'connected',
  'databasePresent',
  'scopeMatched',
  'grantDenied',
  'grantExpired',
  'grantRetry',
  'grantFailed',
  'grantUnavailable',
  'eventMore',
  'taskMore',
  'emptyCalendarList',
  'providerSaved',
  'modelReady',
  'calendarVerified',
  'tasksVerified'
]);
const numberFields = new Set([
  'calendarCount',
  'pollCount',
  'modelCalls',
  'modelResponses',
  'modelFailureStatus',
  'calendarReads',
  'eventReads',
  'taskReads',
  'relayErrors',
  'eventReceiptCount',
  'taskReceiptCount'
]);

function options(args) {
  const { values } = parseArgs({
    args,
    options: {
      serial: { type: 'string' },
      package: { type: 'string' },
      mode: { type: 'string', default: 'fixture' },
      case: { type: 'string' }
    }
  });
  const { mode, serial, package: app } = values;
  if (mode === 'preflight' && Object.keys(values).length === 1) return { mode };
  const access = values.case ?? (mode === 'fixture' ? 'both' : null);
  if (
    !serial ||
    !/^[A-Za-z0-9._:-]{1,128}$/u.test(serial) ||
    !app ||
    !/^ac\.cn\.tlaic\.keeco\.acceptance\.feishuqa[a-z0-9]+$/u.test(app) ||
    !['fixture', 'authorize', 'read', 'live'].includes(mode) ||
    !['calendar', 'tasks', 'both'].includes(access)
  )
    throw Error();
  return { mode, serial, app, access };
}

function adbCommand(serial, execute) {
  const binary = process.env.KEECO_ACCEPTANCE_ADB || (existsSync(localAdb) ? localAdb : 'adb');
  // The subprocess may start a persistent adb server. Never pass it model credentials.
  const env = {};
  for (const name of [
    'PATH',
    'HOME',
    'TMPDIR',
    'TEMP',
    'SystemRoot',
    'USERPROFILE',
    'ADB_VENDOR_KEYS'
  ]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return async (args, signal, timeout = 12_000) => {
    const { stdout } = await execute(binary, ['-s', serial, ...args], {
      env,
      signal,
      timeout,
      maxBuffer: 512 * 1024,
      encoding: 'utf8'
    });
    return stdout.trim();
  };
}

function evidence(text) {
  const output = {};
  for (const line of text.split(/\r?\n/u)) {
    const match = /^INSTRUMENTATION_STATUS: (\w+)=(true|false|\d{1,9})$/u.exec(line.trim());
    if (!match) continue;
    const [, key, value] = match;
    if (booleanFields.has(key) && (value === 'true' || value === 'false'))
      output[key] = value === 'true';
    if (numberFields.has(key) && /^\d+$/u.test(value)) output[key] = Number(value);
  }
  return output;
}

export async function runAndroidFeishu(args, execute = promisify(execFile)) {
  const report = { ok: false };
  let gateway, adb, mapped, active, app;
  const cancel = new AbortController();
  const interrupt = () => cancel.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  let failure = 'isolated_package_serial_and_mode_required';
  try {
    const target = options(args);
    if (target.mode === 'preflight') {
      failure = 'model_gateway_configuration_required';
      return await preflight(cancel.signal);
    }
    app = target.app;
    const { mode, serial, access } = target;
    const instrumentation = app + '.test/' + runner;
    adb = adbCommand(serial, execute);
    const check = (...cmd) => adb(cmd, cancel.signal);
    failure = 'device_unavailable';
    if ((await check('get-state')) !== 'device') throw Error();
    failure = 'isolated_instrumentation_not_installed';
    const installed = await check('shell', 'pm', 'list', 'instrumentation', app);
    if (
      !installed
        .split(/\r?\n/u)
        .includes('instrumentation:' + instrumentation + ' (target=' + app + ')')
    )
      throw Error();
    const command = [
      'shell',
      'am',
      'instrument',
      '-w',
      '-r',
      '-e',
      'class',
      test,
      '-e',
      'feishuMode',
      mode,
      '-e',
      'feishuCase',
      access
    ];
    if (mode === 'authorize') {
      failure = 'feishu_app_link_unavailable';
      const handler = await check(
        'shell',
        'cmd',
        'package',
        'resolve-activity',
        '--brief',
        '-a',
        'android.intent.action.VIEW',
        '-d',
        'https://applink.feishu.cn/client/web_url/open',
        '-p',
        'com.ss.android.lark'
      );
      if (!handler.split(/\r?\n/u).some((line) => line.trim().startsWith('com.ss.android.lark/')))
        throw Error();
      command.push('-e', 'feishuAuthorizeConfirmed', '1');
    } else if (mode === 'read') {
      command.push('-e', 'feishuReadConfirmed', '1');
    } else {
      failure = 'model_gateway_configuration_required';
      gateway = await startGateway();
      failure = 'reverse_unavailable';
      const devicePort = randomInt(32768, 61000);
      // Complete the short mapping command even on SIGINT so cleanup knows which port we own.
      cancel.signal.throwIfAborted();
      await adb(['reverse', '--no-rebind', 'tcp:' + devicePort, 'tcp:' + gateway.port]);
      mapped = 'tcp:' + devicePort;
      command.push('-e', 'feishuPort', String(devicePort));
      if (mode === 'live') command.push('-e', 'feishuReadConfirmed', '1');
    }
    failure = 'instrumentation_interrupted';
    cancel.signal.throwIfAborted();
    active = true;
    const output = await adb([...command, instrumentation], cancel.signal, 720_000);
    active = false;
    Object.assign(report, evidence(output));
    failure = 'native_acceptance_failed';
    if (
      !/OK \(1 test\)/u.test(output) ||
      !/INSTRUMENTATION_CODE: -1\s*$/u.test(output) ||
      !report.hostReady ||
      !report.connected
    )
      throw Error();
    if (mode === 'read') {
      failure = 'read_evidence_incomplete';
      const calendar = report.calendarVerified && report.eventReceiptCount >= 0;
      const tasks = report.tasksVerified && report.taskReceiptCount >= 0;
      if (
        !report.scopeMatched ||
        (access !== 'tasks' && !calendar) ||
        (access !== 'calendar' && !tasks)
      )
        throw Error();
    } else if (mode !== 'authorize') {
      failure = 'conversation_evidence_incomplete';
      if (
        !report.modelReady ||
        !gateway.stats.modelAccepted ||
        gateway.stats.modelFailure ||
        (access !== 'tasks' && !report.calendarVerified) ||
        (access !== 'calendar' && !report.tasksVerified)
      )
        throw Error();
    }
    report.ok = true;
  } catch (error) {
    // Preserve completed reads if the instrumentation process exits unsuccessfully.
    if (active && typeof error?.stdout === 'string') Object.assign(report, evidence(error.stdout));
    report.reason = gateway?.stats.modelFailure ?? failure;
  } finally {
    gateway?.close();
    if (gateway) Object.assign(report, gateway.stats);
    if (active) {
      try {
        await adb(['shell', 'am', 'force-stop', app]);
      } catch {
        report.cleanupFailed = true;
      }
    }
    if (mapped) {
      try {
        const current = await adb(['reverse', '--list']);
        const owned = current.split(/\r?\n/u).some((line) => {
          const [source, destination] = line.trim().split(/\s+/u).slice(-2);
          return source === mapped && destination === 'tcp:' + gateway.port;
        });
        if (owned) await adb(['reverse', '--remove', mapped]);
      } catch {
        report.cleanupFailed = true;
      }
    }
    if (report.cleanupFailed) {
      report.ok = false;
      report.reason ??= 'cleanup_failed';
    }
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runAndroidFeishu(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result) + '\n');
  if (!result.ok) process.exitCode = 1;
}

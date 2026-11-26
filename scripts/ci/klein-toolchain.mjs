// Prepares the MCPWorkflow checkout pinned by the Klein lock for the gated Klein tests.
// Without KLEIN_UPSTREAM_TOKEN nothing is cloned and those tests keep their default skip.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { root } from './common.mjs';

export function kleinLock(directory = root) {
  const lock = JSON.parse(
    readFileSync(
      join(directory, 'packages/plugins/src/modules/klein/compiler/upstream.lock.json'),
      'utf8'
    )
  );
  assert(/^[a-f0-9]{40}$/.test(lock.commit), 'Klein lock must pin a full commit');
  assert(
    /^https:\/\/[^/]+\/[^/]+\/[^/]+$/.test(lock.repository),
    'Klein lock must name an HTTPS repository'
  );
  return lock;
}

/** Returns 'skipped' without a token, otherwise 'ready' once the checkout is usable. */
export function ensureToolchain({ directory, lock, token, run = execFileSync }) {
  if (!token) return 'skipped';
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  // The credential travels as a header, so it never reaches the remote URL. A failed command
  // is reported from its own output only, because its error also carries the command line.
  const header = `http.https://github.com/.extraheader=AUTHORIZATION: basic ${Buffer.from(
    `x-access-token:${token}`
  ).toString('base64')}`;
  const call = (file, args, cwd) => {
    const shown = [];
    for (const arg of args.slice(1))
      if (arg !== '-c' && !arg.includes('extraheader')) shown.push(arg);
    let outcome;
    try {
      outcome = {
        output: run(file, args, {
          cwd,
          env,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe']
        })
      };
    } catch (error) {
      outcome = { failure: String(error.stderr ?? '').trim() || `exit status ${error.status}` };
    }
    if (outcome.failure !== undefined)
      throw new Error(`${file} ${shown.join(' ')} failed: ${outcome.failure}`);
    return outcome.output.trim();
  };
  const git = (args, cwd) => call('git', ['-c', header, ...args], cwd);
  if (!existsSync(join(directory, '.git'))) {
    // A partial checkout from an interrupted run is replaced, never resumed.
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(dirname(directory), { recursive: true });
    git(
      ['clone', '--quiet', '--no-checkout', `${lock.repository}.git`, directory],
      dirname(directory)
    );
  }
  git(['checkout', '--quiet', '--detach', lock.commit], directory);
  assert.equal(
    git(['rev-parse', 'HEAD'], directory),
    lock.commit,
    'Klein lock commit is unavailable'
  );
  assert.equal(
    git(['status', '--porcelain', '--untracked-files=normal'], directory),
    '',
    'The MCPWorkflow checkout must be clean'
  );
  for (const part of [directory, join(directory, 'compiler/analyzer')])
    if (!existsSync(join(part, 'node_modules/.package-lock.json')))
      call('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], part);
  return 'ready';
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const lock = kleinLock();
  const directory = join(resolve(root, '.local/klein-workflow'), lock.commit);
  const state = ensureToolchain({
    directory,
    lock,
    token: process.env.KLEIN_UPSTREAM_TOKEN
  });
  if (state === 'skipped')
    console.log(
      '::notice title=Klein toolchain skipped::KLEIN_UPSTREAM_TOKEN is not set; the gated Klein tests stay skipped.'
    );
  else if (process.env.GITHUB_ENV)
    appendFileSync(process.env.GITHUB_ENV, `KLEIN_WORKFLOW_ROOT=${directory}\n`);
}

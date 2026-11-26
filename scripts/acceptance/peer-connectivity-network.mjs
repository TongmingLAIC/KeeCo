import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir, networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { build } from 'esbuild';
import { PeerWebRtc } from '../../packages/connections/dist/peer-webrtc.js';
import { resolvePeerStun } from '../../packages/connections/dist/peer-ice-policy.js';
import {
  generatePeerCertificate,
  peerTlsRequest,
  readPeerCertificate
} from '../../packages/connections/dist/peer-tls.js';
import { newEntityId } from '@keeco/ids';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(
    'node scripts/acceptance/peer-connectivity-network.mjs --ssh HOST --remote-address IPv4 --interface NAME --stun stun:HOST:PORT [--output DIRECTORY]\nRuns real public ICE + pinned TLS between this host and an authorized SSH host. Copies a temporary bundled worker; no business database, model, credential or firewall changes. STUN must be explicitly authorized. Reports transport evidence only; cloud onboarding and product acceptance are separate tests.'
  );
  process.exit(0);
}
const arg = (name) => args[args.indexOf(name) + 1];
const sshHost = args.includes('--ssh') ? arg('--ssh') : '';
const remoteAddress = args.includes('--remote-address') ? arg('--remote-address') : '';
const interfaceName = args.includes('--interface') ? arg('--interface') : '';
const stun = args.includes('--stun') ? arg('--stun') : '';
if (
  !/^[a-zA-Z0-9_.-]+$/.test(sshHost) ||
  !/^\d+\.\d+\.\d+\.\d+$/.test(remoteAddress) ||
  !/^stun:[a-zA-Z0-9.-]+:\d{1,5}$/.test(stun) ||
  !interfaceName
)
  throw Error(
    'Explicit SSH host, remote address, local interface and STUN service required; see --help'
  );
const address = networkInterfaces()[interfaceName]?.find(
  (a) => a.family === 'IPv4' && !a.internal
)?.address;
if (!address) throw Error('Approved interface is unavailable');
const output = resolve(args.includes('--output') ? arg('--output') : '.local/peer-public-network');
const root = await mkdtemp(join(tmpdir(), 'keeco-peer-public-'));
const remoteFile = `/tmp/keeco-peer-network-${randomBytes(8).toString('hex')}.mjs`;
const report = {
  passed: false,
  cleaned: false,
  localInterface: interfaceName,
  remoteHost: sshHost,
  remoteInterfaceAddress: remoteAddress,
  stunService: stun,
  localNode: process.version,
  iceLibrary: 'werift@0.25.2',
  scope: 'public-ice-and-tls-transport',
  path: null,
  startedAt: new Date().toISOString(),
  errors: []
};
let child, rtc;
const run = (command, arguments_, input) =>
  new Promise((done, fail) => {
    const process = spawn(command, arguments_, { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    process.stderr.on('data', (b) => {
      stderr = (stderr + b).slice(-2000);
    });
    process.once('error', fail);
    process.once('close', (code) =>
      code === 0 ? done() : fail(Error(`${command} exited ${code}: ${stderr}`))
    );
    process.stdin.end(input);
  });
const sshArgs = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', sshHost];
try {
  const bundle = join(root, 'worker.mjs');
  await build({
    entryPoints: ['scripts/acceptance/peer-network-worker.mjs'],
    outfile: bundle,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    bundle: true,
    banner: {
      js: "import {createRequire as __createRequire} from 'node:module';const require=__createRequire(import.meta.url);"
    },
    logLevel: 'silent'
  });
  await run('ssh', [...sshArgs, `umask 077; cat > ${remoteFile}`], await readFile(bundle));
  child = spawn('ssh', [...sshArgs, `node ${remoteFile} ${remoteAddress} ${stun}`], {
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const messages = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = '';
  child.stderr.on('data', (b) => {
    stderr = (stderr + b).slice(-1000);
  });
  const next = async () => {
    let timer;
    try {
      const result = await Promise.race([
        messages.next(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error('remote_worker_timeout')), 15000);
        })
      ]);
      if (result.done) throw Error('remote_worker_closed: ' + stderr);
      return JSON.parse(result.value);
    } finally {
      clearTimeout(timer);
    }
  };
  const remote = await next();
  readPeerCertificate(remote.certificate);
  const local = await generatePeerCertificate(newEntityId());
  rtc = new PeerWebRtc(() => address);
  const socket = await rtc.connect(
    async (sdp) => {
      child.stdin.write(JSON.stringify({ sdp, fingerprint: local.fingerprint }) + '\n');
      return (await next()).sdp;
    },
    { address, publicOnly: true, stun: await resolvePeerStun(stun) }
  );
  try {
    const challenge = randomBytes(32).toString('base64url');
    const result = await peerTlsRequest({
      endpoint: 'https://127.0.0.1:1',
      socket,
      certificate: local.certificate,
      privateKey: local.privateKey,
      peerCertificate: remote.certificate,
      path: '/v1/hello',
      body: { challenge }
    });
    if (result.challenge !== challenge || result.checked !== true) throw Error('peer_proof_failed');
    report.passed = true;
    report.path = 'webrtc-direct';
  } finally {
    socket.destroy();
  }
} catch (error) {
  report.errors.push(error.message);
  process.exitCode = 1;
} finally {
  if (child) {
    child.stdin.end();
    await new Promise((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const timeout = setTimeout(() => {
        child.kill('SIGTERM');
        resolve();
      }, 5000);
      child.once('close', () => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }
  await rtc?.close();
  try {
    await run('ssh', [...sshArgs, `rm -f ${remoteFile}`]);
    await rm(root, { recursive: true, force: true });
    report.cleaned = true;
  } catch (error) {
    report.errors.push('cleanup: ' + error.message);
    process.exitCode = 1;
  }
  report.finishedAt = new Date().toISOString();
  await mkdir(output, { recursive: true });
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}

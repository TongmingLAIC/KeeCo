import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { nativeDesktopProfile } from '@keeco/agent-runtime';
import { seatbeltConfineProfile } from '../packages/agent-runtime/src/execution/sandbox-policy.js';

it.skipIf(process.platform !== 'darwin').each(['parent', 'child', 'same'])(
  'refuses a native writable state root overlapping the authorized project: %s',
  async (relationship) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-native-overlap-')));
    try {
      for (const name of ['profile', 'project', 'project/state', 'sockets'])
        await mkdir(join(root, name));
      await expect(
        nativeDesktopProfile({
          directory: join(root, 'profile'),
          project: join(root, 'project'),
          executable: process.execPath,
          runtimeExecutable: process.execPath,
          readRoots: [dirname(process.execPath)],
          stateRoots: [
            relationship === 'parent'
              ? root
              : join(root, relationship === 'child' ? 'project/state' : 'project')
          ],
          socketRoot: join(root, 'sockets')
        })
      ).rejects.toThrow('overlaps_project');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.skipIf(process.platform !== 'darwin')(
  'native runtime cannot write the project or fork tools; host state remains writable',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-native-profile-')));
    try {
      for (const name of ['profile', 'project', 'state', 'sockets']) await mkdir(join(root, name));
      await writeFile(join(root, 'project', 'existing.ts'), 'original');
      const launcher = await nativeDesktopProfile({
        directory: join(root, 'profile'),
        project: join(root, 'project'),
        executable: process.execPath,
        runtimeExecutable: process.execPath,
        readRoots: [dirname(process.execPath)],
        stateRoots: [join(root, 'state')],
        socketRoot: join(root, 'sockets')
      });
      const script = `
      const fs = require('fs'), cp = require('child_process');
      const project = ${JSON.stringify(join(root, 'project', 'existing.ts'))};
      let denied = false; try { fs.writeFileSync(project, 'unsafe'); } catch { denied = true; }
      let forkDenied = false; try { cp.execFileSync('/bin/echo', ['unsafe']); } catch { forkDenied = true; }
      fs.writeFileSync(${JSON.stringify(join(root, 'state', 'cache'))}, 'native cache');
      console.log(JSON.stringify({denied, forkDenied, content:fs.readFileSync(project, 'utf8')}));
    `;
      const result = JSON.parse(
        execFileSync(launcher.command, [...launcher.args, '-e', script], { encoding: 'utf8' })
      );
      expect(result).toEqual({ denied: true, forkDenied: true, content: 'original' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.skipIf(process.platform !== 'darwin')(
  'allowlisted native children inherit project write denial and cannot execute a shell',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-native-child-')));
    try {
      for (const name of ['profile', 'project', 'state', 'sockets']) await mkdir(join(root, name));
      const target = join(root, 'project', 'existing.ts');
      await writeFile(target, 'original');
      const launcher = await nativeDesktopProfile({
        directory: join(root, 'profile'),
        project: join(root, 'project'),
        executable: process.execPath,
        runtimeExecutable: process.execPath,
        allowRuntimeChildren: true,
        readRoots: [dirname(process.execPath)],
        stateRoots: [join(root, 'state')],
        socketRoot: join(root, 'sockets')
      });
      const child = `const fs = require('fs'); let denied = false; try { fs.writeFileSync(${JSON.stringify(target)}, 'unsafe'); } catch { denied = true; } console.log(JSON.stringify({denied, content: fs.readFileSync(${JSON.stringify(target)}, 'utf8')}));`;
      const parent = `const cp = require('child_process'); const child = JSON.parse(cp.execFileSync(process.execPath, ['-e', ${JSON.stringify(child)}], {encoding:'utf8'})); let shellDenied=false; try { cp.execFileSync('/bin/sh', ['-c', 'true']); } catch { shellDenied=true; } console.log(JSON.stringify({child, shellDenied}));`;
      expect(
        JSON.parse(
          execFileSync(launcher.command, [...launcher.args, '-e', parent], { encoding: 'utf8' })
        )
      ).toEqual({ child: { denied: true, content: 'original' }, shellDenied: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.skipIf(process.platform !== 'darwin')(
  'KeeCo model mode permits owned relay ports and denies another loopback service',
  async () => {
    const { createServer } = await import('node:http');
    const { promisify } = await import('node:util');
    const { execFile } = await import('node:child_process');
    const servers = [
      createServer((_q, r) => r.end('owned')),
      createServer((_q, r) => r.end('foreign'))
    ];
    const ports: number[] = [];
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-native-egress-')));
    try {
      for (const server of servers) {
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        ports.push((server.address() as { port: number }).port);
      }
      for (const name of ['profile', 'project']) await mkdir(join(root, name));
      const launcher = await nativeDesktopProfile({
        directory: join(root, 'profile'),
        project: join(root, 'project'),
        executable: process.execPath,
        runtimeExecutable: process.execPath,
        readRoots: [dirname(process.execPath)],
        stateRoots: [],
        socketRoot: join(root, 'profile'),
        outboundPorts: [ports[0]!]
      });
      const script = `(async()=>{const results=[];for(const p of ${JSON.stringify(ports)}){try{results.push(await fetch('http://127.0.0.1:'+p,{signal:AbortSignal.timeout(1500)}).then(r=>r.text()))}catch{results.push('denied')}}console.log(JSON.stringify(results))})()`;
      const { stdout } = await promisify(execFile)(
        launcher.command,
        [...launcher.args, '-e', script],
        { env: {}, timeout: 5000 }
      );
      expect(JSON.parse(stdout)).toEqual(['owned', 'denied']);
    } finally {
      for (const server of servers) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.skipIf(process.platform !== 'darwin')(
  'omits empty denyRead rules and keeps read-root indices aligned when "/" is passed',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-native-root-align-')));
    try {
      for (const name of ['profile', 'project', 'allowed', 'forbidden', 'sockets'])
        await mkdir(join(root, name));
      await writeFile(join(root, 'allowed', 'ok.txt'), 'allowed-data');
      await writeFile(join(root, 'forbidden', 'secret.txt'), 'forbidden-data');
      const launcher = await nativeDesktopProfile({
        directory: join(root, 'profile'),
        project: join(root, 'project'),
        executable: process.execPath,
        runtimeExecutable: process.execPath,
        readRoots: ['/', join(root, 'allowed'), dirname(process.execPath)],
        stateRoots: [],
        socketRoot: join(root, 'sockets')
      });
      const sb = await readFile(join(root, 'profile', 'native-desktop.sb'), 'utf8');
      expect(sb).not.toMatch(/\(\s*deny\s+file-read\*\s*\)/);
      const script = `
        const fs = require('fs');
        const allowed = fs.readFileSync(${JSON.stringify(join(root, 'allowed', 'ok.txt'))}, 'utf8');
        let forbiddenDenied = false;
        try {
          fs.readFileSync(${JSON.stringify(join(root, 'forbidden', 'secret.txt'))}, 'utf8');
        } catch {
          forbiddenDenied = true;
        }
        console.log(JSON.stringify({ allowed, forbiddenDenied }));
      `;
      const result = JSON.parse(
        execFileSync(launcher.command, [...launcher.args, '-e', script], { encoding: 'utf8' })
      );
      expect(result).toEqual({ allowed: 'allowed-data', forbiddenDenied: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.skipIf(process.platform !== 'darwin')(
  'rejects "/" as a writable stateRoot via project overlap validation',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-native-root-write-')));
    try {
      for (const name of ['profile', 'project', 'sockets']) await mkdir(join(root, name));
      await expect(
        nativeDesktopProfile({
          directory: join(root, 'profile'),
          project: join(root, 'project'),
          executable: process.execPath,
          runtimeExecutable: process.execPath,
          readRoots: [dirname(process.execPath)],
          stateRoots: ['/'],
          socketRoot: join(root, 'sockets')
        })
      ).rejects.toThrow('external_agent_native_profile_overlaps_project');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it('omits empty denyRead and aligns filtered "/" root indices in Seatbelt profiles', () => {
  const profile = seatbeltConfineProfile({
    execParams: ['BIN'],
    denyRead: [],
    readRoots: ['/', '/opt/read-a', '/opt/read-b'],
    writeRoots: ['/', '/tmp/write-a', '/tmp/sockets'],
    privateSocketWriteRoot: 2
  });
  expect(profile).not.toMatch(/\(\s*deny\s+file-read\*\s*\)/);
  expect(profile).not.toContain('(deny file-read*');
  expect(profile).toContain('(subpath (param "R0"))');
  expect(profile).toContain('(subpath (param "R1"))');
  expect(profile).not.toContain('(subpath (param "R2"))');
  expect(profile).toContain('(subpath (param "W0"))');
  expect(profile).toContain('(subpath (param "W1"))');
  expect(profile).not.toContain('(subpath (param "W2"))');
  expect(profile).toContain('(allow network-bind (local unix-socket (subpath (param "W1"))))');
  expect(profile).toContain('(allow network-inbound (local unix-socket (subpath (param "W1"))))');
  expect(profile).toContain('(allow network-outbound (remote unix-socket (subpath (param "W1"))))');
  expect(() =>
    seatbeltConfineProfile({
      execParams: ['BIN'],
      denyRead: [],
      readRoots: ['/opt/read-a'],
      writeRoots: ['/', '/tmp/write-a'],
      privateSocketWriteRoot: 0
    })
  ).toThrow(/私有 socket 根目录不能是 \//);
});

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, open, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { projectSourceLimits } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { projectWorkspaceLabel } from './project-sandbox.js';
import { NPM_BOOTSTRAP } from './project-npm-bootstrap.js';
import { npmDependencyLimits, type NpmDependencySnapshot } from './project-npm-dependencies.js';

const execute = promisify(execFile);
// Same bounded source snapshot as LocalCodeFiles. The receiver repeats these
// checks and requires an end marker before it can execute the requested argv.
const validPath = (path: string) =>
  path.length > 0 &&
  !path.includes('\\') &&
  !path.includes('\0') &&
  path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

export async function* snapshotLines(
  directory: string,
  signal: AbortSignal,
  dependencies?: NpmDependencySnapshot
): AsyncGenerator<string> {
  let entries = 0,
    files = 0,
    bytes = 0;
  const walk = async function* (prefix: string): AsyncGenerator<string> {
    const children = await readdir(join(directory, prefix), { withFileTypes: true });
    for (const entry of children.sort((a, b) => a.name.localeCompare(b.name))) {
      signal.throwIfAborted();
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (!validPath(path) || ++entries > projectSourceLimits.entries)
        throw new Error('local_snapshot_path_invalid');
      const absolute = join(directory, path);
      const stat = await lstat(absolute);
      if (stat.isDirectory()) {
        yield JSON.stringify({ type: 'directory', path }) + '\n';
        yield* walk(path);
      } else if (stat.isFile()) {
        if (
          ++files > projectSourceLimits.files ||
          stat.size > projectSourceLimits.fileBytes ||
          (bytes += stat.size) > projectSourceLimits.totalBytes
        )
          throw new Error('local_snapshot_limit_exceeded');
        const file = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const opened = await file.stat();
          if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== stat.size)
            throw new Error('local_snapshot_changed');
          const data = await file.readFile({ signal });
          if (data.length !== stat.size) throw new Error('local_snapshot_changed');
          yield JSON.stringify({
            type: 'file',
            path,
            mode: stat.mode & 0o777,
            data: data.toString('base64')
          }) + '\n';
        } finally {
          await file.close();
        }
      } else throw new Error('local_snapshot_entry_unsupported');
    }
  };
  yield* walk('');
  if (dependencies) {
    yield JSON.stringify({
      type: 'npm-start',
      root: dependencies.root,
      packageDigest: dependencies.packageDigest,
      lockDigest: dependencies.lockDigest,
      archiveCount: dependencies.archives.length
    }) + '\n';
    for (const [index, archive] of dependencies.archives.entries()) {
      signal.throwIfAborted();
      yield JSON.stringify({
        type: 'npm-archive',
        index,
        integrity: archive.integrity,
        size: archive.bytes.length
      }) + '\n';
      for (
        let offset = 0;
        offset < archive.bytes.length;
        offset += npmDependencyLimits.chunkBytes
      ) {
        signal.throwIfAborted();
        yield JSON.stringify({
          type: 'npm-chunk',
          data: Buffer.from(
            archive.bytes.subarray(offset, offset + npmDependencyLimits.chunkBytes)
          ).toString('base64')
        }) + '\n';
      }
      yield '{"type":"npm-archive-end"}\n';
    }
  }
  signal.throwIfAborted();
  yield '{"type":"end"}\n';
}

// Static bootstrap, not a shell command assembled from user input. Only a
// complete snapshot is executable; stdin is closed before starting the child.
export const SNAPSHOT_BOOTSTRAP = String.raw`
const fs=require('node:fs/promises'), path=require('node:path');
const readline=require('node:readline'), {spawn}=require('node:child_process');
const workspace=process.env.KEECO_SNAPSHOT_ROOT || '/workspace';
const sourceStream=process.env.KEECO_SNAPSHOT_INPUT;
delete process.env.KEECO_SNAPSHOT_INPUT;
${NPM_BOOTSTRAP}
(async()=>{
 const expected=process.env.KEECO_EXPECTED_SOURCE_DIGEST;
 delete process.env.KEECO_EXPECTED_SOURCE_DIGEST;
 const directories=[], paths=[];
 let ended=false,entries=0,files=0,bytes=0;
 for await(const line of readline.createInterface({input:sourceStream ? require('node:fs').createReadStream(sourceStream) : process.stdin,crlfDelay:Infinity})) {
  if(ended || line.length>${Math.ceil(projectSourceLimits.fileBytes / 3) * 4 + 4096}) throw Error('快照流无效');
  const entry=JSON.parse(line);
  if(entry.type==='end'){ended=true;continue;}
  if(typeof entry.type==='string' && entry.type.startsWith('npm-')) {await receiveNpm(entry);continue;}
  if(npmState) throw Error('依赖快照之后不能再出现源码');
  if(++entries>${projectSourceLimits.entries} || typeof entry.path!=='string' || entry.path.includes(String.fromCharCode(92)) || entry.path.includes(String.fromCharCode(0)) ||
    !entry.path.split('/').every(part=>part && part!=='.' && part!=='..')) throw Error('快照路径无效');
  const target=path.join(workspace,entry.path);
  if(entry.type==='directory') {await fs.mkdir(target,{mode:0o700});directories.push(entry.path);}
  else if(entry.type==='file') {
   if(typeof entry.data!=='string' || !Number.isInteger(entry.mode) || entry.mode<0 || entry.mode>0o777) throw Error('快照文件无效');
   const data=Buffer.from(entry.data,'base64');
   if(++files>${projectSourceLimits.files} || data.length>${projectSourceLimits.fileBytes} || (bytes+=data.length)>${projectSourceLimits.totalBytes}) throw Error('快照超过大小限制');
   await fs.writeFile(target,data,{flag:'wx',mode:entry.mode});
   await fs.chmod(target,entry.mode);
   paths.push(entry.path);
  } else throw Error('快照条目无效');
 }
 if(!ended) throw Error('快照不完整');
 await prepareNpm();
 if(expected){
   const files=[];
   for(const name of directories) if(!(await fs.lstat(path.join(workspace,name))).isDirectory()) throw Error('源码目录无效');
   for(const name of paths){
     const file=path.join(workspace,name), stat=await fs.lstat(file);
     if(!stat.isFile()) throw Error('源码文件无效');
     files.push([name,digest(await fs.readFile(file)),stat.mode & 0o777]);
   }
   if(digest(Buffer.from(JSON.stringify(['code-tree-v2',directories,files])))!==expected) throw Error('物化源码摘要不匹配');
 }
 const cwd=process.argv[1];
 if(cwd && (!cwd.split('/').every(part=>part && part!=='.' && part!=='..') || cwd.includes(String.fromCharCode(92)))) throw Error('工作目录无效');
 const child=spawn(process.argv[2],process.argv.slice(3),{cwd:path.join(workspace,cwd),stdio:['ignore','inherit','inherit']});
 child.on('error',error=>{console.error(error.message);process.exitCode=127;});
 child.on('exit',(code,signal)=>{process.exitCode=code ?? (128+(require('node:os').constants.signals[signal]||1));});
})().catch(error=>{console.error(error.message);process.exitCode=125;});
`;

/** Send the approved snapshot through Docker stdin, without mounting any host path. */
export async function createLocalSnapshotSandbox(input: {
  directory: string;
  cwd: string;
  argv: string[];
  env: NodeJS.ProcessEnv;
  image: string;
  timeoutMs: number;
  signal: AbortSignal;
  dependencies?: NpmDependencySnapshot;
}): Promise<{
  argv: string[];
  transfer(input: Writable, signal: AbortSignal): Promise<void>;
  dispose(): Promise<void>;
}> {
  input.signal.throwIfAborted();
  if (input.cwd && !validPath(input.cwd)) throw new Error('invalid_project_command');
  const name = newEntityId();
  const args = [
    'create',
    '--name',
    name,
    '--label',
    projectWorkspaceLabel(input.directory),
    '--pull',
    'never',
    '--init',
    '--interactive',
    '--network',
    'none',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    '256',
    '--memory',
    input.dependencies ? '6g' : '1g',
    '--memory-swap',
    input.dependencies ? '6g' : '1g',
    '--cpus',
    '2',
    '--user',
    '1000:1000',
    '--tmpfs',
    input.dependencies
      ? '/tmp:rw,nosuid,nodev,size=2g,mode=1777'
      : '/tmp:rw,nosuid,nodev,size=256m,mode=1777',
    '--tmpfs',
    input.dependencies
      ? '/workspace:rw,exec,nosuid,nodev,size=4g,mode=0700,uid=1000,gid=1000'
      : '/workspace:rw,exec,nosuid,nodev,size=512m,mode=0700,uid=1000,gid=1000',
    '--workdir',
    '/workspace',
    '--entrypoint',
    '/usr/bin/timeout'
  ];
  for (const [key, value] of Object.entries(input.env))
    if (value !== undefined) args.push('--env', `${key}=${value}`);
  args.push(
    input.image,
    '--signal=KILL',
    `${Math.ceil(input.timeoutMs / 1000)}s`,
    'node',
    '-e',
    SNAPSHOT_BOOTSTRAP,
    '--',
    input.cwd,
    ...input.argv
  );
  const remove = () =>
    execute('docker', ['rm', '-f', name], { timeout: 30_000, maxBuffer: 65536 }).then(
      () => undefined
    );
  try {
    await execute('docker', args, { timeout: 30_000, maxBuffer: 65536, signal: input.signal });
  } catch (error) {
    await remove().catch(() => {});
    throw new Error('local_snapshot_runtime_unavailable: 请检查 Docker 和项目运行时镜像。', {
      cause: error
    });
  }
  let removal: Promise<void> | undefined;
  return {
    argv: ['docker', 'start', '--attach', '--interactive', name],
    transfer: (target, signal) =>
      pipeline(Readable.from(snapshotLines(input.directory, signal, input.dependencies)), target, {
        signal
      }),
    dispose: () => (removal ??= remove())
  };
}

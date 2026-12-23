#!/usr/bin/env node
import { Buffer } from 'node:buffer';
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import yaml from 'js-yaml';
import {
  consolePublisher,
  consoleReleaseKey,
  consoleScriptIntegrity,
  openConsoleReleases,
  verifyConsolePackage
} from '../apps/api/src/console-releases.ts';
import { consoleMenu, hasConsoleMenu } from './console-menu.mjs';

const repo = resolve(import.meta.dirname, '..');
const plugins = join(repo, 'packages/plugins');
const releases = join(plugins, 'releases/consoles');

const usage = `在仓库根目录执行 npm run console:plugins -- <命令>
  builtin                                                      构建 Web 镜像内置的两个控制台
  keygen --private-key FILE --public-key FILE                  首次生成 Ed25519 密钥
  pack KEY --private-key FILE --output FILE.keeco-console      构建并签名
  publish FILE.keeco-console --public-key FILE [--directory DIR]  验签后发布
  publish KEY --private-key FILE [--public-key FILE] [--directory DIR]  同机打包并发布
  verify --public-key FILE [--directory DIR]                   校验所有已发布版本

KEY 取 platform-console 或 tenant-console。默认目录为 packages/plugins/releases/consoles。
私钥仅留在仓库外的签名机。Web 服务只读取发布目录和公钥文件。
发布后由管理员在 Web 插件市场选择安装或升级。`;

class OperatorError extends Error {}

async function signingFile(privatePath, create = false) {
  const path = create
    ? join(await realpath(dirname(resolve(privatePath))), basename(privatePath))
    : await realpath(privatePath);
  const rel = relative(await realpath(repo), path);
  if (!rel.startsWith('..' + sep) && !isAbsolute(rel))
    throw new OperatorError('请把 --private-key 指向仓库外的安全目录，私钥只保留在签名机。');
  return path;
}

async function keygen(privatePath, publicPath) {
  const path = await signingFile(privatePath, true);
  const pair = generateKeyPairSync('ed25519');
  await writeFile(path, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), {
    mode: 0o600,
    flag: 'wx'
  });
  try {
    await writeFile(publicPath, pair.publicKey.export({ type: 'spki', format: 'pem' }), {
      flag: 'wx'
    });
  } catch (error) {
    await rm(path);
    throw error;
  }
}

export async function packConsoleRelease({
  key,
  privateKey,
  version,
  script,
  external,
  menu,
  installationId
}) {
  consoleReleaseKey.parse(key);
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519')
    throw Error('Expected an Ed25519 private key');
  const root = join(plugins, 'src/modules', key);
  const release = JSON.parse(await readFile(join(root, 'release.json'), 'utf8'));
  const { kind, metadata } = yaml.load(await readFile(join(root, 'keeco.yaml'), 'utf8'));
  if (kind !== 'Plugin' || metadata.name !== key || metadata.icon !== 'icon.svg')
    throw Error('Console manifest identity mismatch');
  const icon = await readFile(join(root, 'icon.svg'));
  const en = metadata.i18n.en;
  if (!script) {
    const { buildConsoleClient } = await import('./build-console-client.mjs');
    ({ script, external } = await buildConsoleClient(key));
  }
  const payload = {
    ...release,
    ...(installationId && { installationId }),
    version: version ?? release.version,
    key,
    name: { 'zh-CN': metadata.title, en: en.title },
    summary: { 'zh-CN': metadata.description, en: en.description },
    icon: 'data:image/svg+xml;base64,' + icon.toString('base64'),
    menu: menu ?? (await consoleMenu(key)),
    moduleId: '@keeco/plugins/' + key,
    format: 'keeco-client-v1',
    entry: 'client.js',
    external,
    scriptIntegrity: consoleScriptIntegrity(script)
  };
  const signature = sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('base64');
  const bytes = Buffer.concat([Buffer.from(JSON.stringify({ payload, signature }) + '\n'), script]);
  verifyConsolePackage(bytes, createPublicKey(privateKey));
  return bytes;
}

async function publish(bytes, publisher, directory) {
  const release = verifyConsolePackage(bytes, publisher);
  const root = join(directory, release.key);
  await mkdir(root, { recursive: true });
  const source = await lstat(root);
  if (!source.isDirectory()) throw Error('Invalid console source directory');
  const staging = await mkdtemp(join(root, '.publish-'));
  try {
    const file = release.digest.slice(7) + '.keeco-console';
    await writeFile(join(staging, file), bytes, { flag: 'wx' });
    await chmod(staging, source.mode & 0o755);
    // The complete nonempty version directory is published in one rename. Competing writers cannot replace it.
    await rename(staging, join(root, release.version));
  } finally {
    await rm(staging, { force: true, recursive: true });
  }
  return release;
}

export async function publishConsoleRelease(options) {
  return publish(
    await packConsoleRelease(options),
    createPublicKey(options.privateKey),
    options.directory ?? releases
  );
}

// Keep stdout as the existing key/version/digest stream for automation.
function report({ key, version, digest }) {
  console.log(key, version, digest);
}

const guide = (text) => process.stderr.write(text + '\n');
const quote = (path) => "'" + resolve(path).replaceAll("'", "'\\''") + "'";

function deploymentGuide(directory, publicKey, verified = false) {
  if (publicKey) {
    guide(`\n请核对 Web 服务配置。使用容器时，请改用容器内的只读挂载路径。

consolePlugins:
  directory: ${JSON.stringify(resolve(directory))}
  publicKey: ${JSON.stringify(resolve(publicKey))}
  # operators: []  # 沿用现有名单。安装平台管理需填入有 system_admin 角色的 accountId

首次配置或修改路径后重启 Web 服务。发布不会自动安装或升级插件。`);
  }
  if (verified) return;
  const key = publicKey ? quote(publicKey) : '"$CONSOLE_PUBLIC_KEY"';
  if (!publicKey)
    guide('将 CONSOLE_PUBLIC_KEY 设为配对公钥的文件路径，校验后可查看 Web 配置示例。');
  guide(`npm run console:plugins -- verify --public-key ${key} --directory ${quote(directory)}`);
}

function failure(error, action) {
  if (error instanceof OperatorError) return error.message;
  if (error.code?.startsWith('ERR_PARSE_ARGS')) return usage;
  if (action === 'keygen') {
    if (error.code === 'EEXIST')
      return '密钥文件已存在，未覆盖。请继续使用原密钥对，或为新密钥指定两个不同的空闲文件名。';
    return '无法写入密钥文件。请确认两个目标目录已创建且可写，并将私钥保存在仓库外。';
  }
  const invalid = /^Invalid console release: ((?:tenant|platform)-console\/[\w.+-]+)$/.exec(
    error.message
  );
  const cause = error.cause ?? error;
  const message = invalid ? `版本 ${invalid[1]} 校验失败。` : '';
  const problem = cause.message;
  if (action === 'pack' && cause.code === 'EEXIST')
    return '输出文件已存在。请用 --output 指定新的 .keeco-console 文件名。';
  if (action === 'publish' && cause.syscall === 'rename' && cause.dest && existsSync(cause.dest)) {
    const existing = basename(dirname(cause.dest)) + ' ' + basename(cause.dest);
    return (
      existing +
      ' 已发布，未覆盖原包。请先运行 verify 核对摘要。若内容有变化，请递增插件 release.json 的 version 后重新打包。'
    );
  }
  if (cause.code === 'ENOSPC') return '磁盘空间不足。请释放空间后重试，保留仍在使用的已发布版本。';
  if (
    ['ENOTDIR', 'EISDIR', 'EACCES', 'EPERM', 'EROFS', 'ENOENT', 'EEXIST'].includes(cause.code) ||
    problem === 'Invalid console source directory'
  )
    return (
      message +
      (action === 'pack'
        ? '请确认 --output 的父目录已创建且可写，插件源码与依赖完整。'
        : '请核对 --directory 的路径和权限。发布需要写入目录，校验需要读取目录及其版本文件。')
    );
  if (problem === 'Untrusted console package signature')
    return (
      message + '验签失败。请核对发布方的 Ed25519 公钥和原始签名包，勿用新密钥替换当前受信公钥。'
    );
  if (
    cause.name === 'ZodError' ||
    cause.name === 'YAMLException' ||
    (action === 'pack' && cause instanceof SyntaxError) ||
    problem === 'Console manifest identity mismatch'
  )
    return (
      message +
      '插件清单与当前宿主不兼容。请核对 keeco.yaml、release.json 中的版本与宿主接口，使用匹配的源码重新打包。'
    );
  if (
    action === 'verify' ||
    invalid ||
    /console (package|script|release)/i.test(problem) ||
    cause instanceof SyntaxError
  )
    return (
      message + '包内容或目录结构不完整。请从发布备份恢复原始签名包和版本目录，再运行 verify。'
    );
  return '无法构建控制台。请检查插件源码和项目依赖，运行 npm run console:plugins -- --help 查看用法。';
}

async function main() {
  const {
    values,
    positionals: [action, target, ...rest]
  } = parseArgs({
    allowPositionals: true,
    options: {
      'private-key': { type: 'string' },
      'public-key': { type: 'string' },
      directory: { type: 'string', default: releases },
      output: { type: 'string' },
      help: { type: 'boolean' }
    }
  });
  if (values.help) return console.log(usage);
  const privatePath = values['private-key'];
  const publicPath = values['public-key'];
  const { directory, output } = values;
  if (rest.length || !directory) throw new OperatorError(usage);
  if (action === 'builtin' && !target && !privatePath && !publicPath && !output) {
    const { newEntityId } = await import('@keeco/ids');
    const dest = join(repo, 'dist/console-plugins');
    await mkdir(dirname(dest), { recursive: true });
    const stage = await mkdtemp(dest + '-');
    // This key signs one image only. Neither the runtime nor the build cache receives it.
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    try {
      await writeFile(
        join(stage, 'publisher.pem'),
        publicKey.export({ type: 'spki', format: 'pem' })
      );
      for (const key of consoleReleaseKey.options) {
        if (!hasConsoleMenu(key)) {
          console.log('Skipping unavailable console plugin: ' + key);
          continue;
        }
        const release = await publishConsoleRelease({
          key,
          privateKey,
          directory: stage,
          installationId: newEntityId()
        });
        report(release);
      }
      await rm(dest, { recursive: true, force: true });
      await rename(stage, dest);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
    return;
  }
  if (action === 'keygen' && privatePath && publicPath && !target) {
    await keygen(privatePath, publicPath);
    guide(
      `已生成 Ed25519 密钥对。公钥文件为 ${resolve(publicPath)}。\n请妥善保管私钥，使用 pack 构建并签名，仅向部署方交付 .keeco-console 包和公钥。`
    );
    return;
  }
  const publisher = publicPath
    ? await consolePublisher(publicPath).catch(() => {
        throw new OperatorError(
          '无法读取 Ed25519 公钥。请将 --public-key 指向发布方提供的可读 PEM 公钥文件。'
        );
      })
    : null;
  if (action === 'verify' && publisher && !target) {
    const entries = await openConsoleReleases({ directory, publicKey: publicPath }, true).list();
    if (!entries.length)
      throw new OperatorError(
        `在 ${resolve(directory)} 未找到已发布版本。请确认 --directory 指向发布根目录，或先运行 publish。`
      );
    entries.forEach(report);
    guide(`已校验 ${entries.length} 个版本，签名及内容摘要均通过。每个插件按版本从新到旧排列。`);
    deploymentGuide(directory, publicPath, true);
    guide('请在 Web 插件市场打开插件详情，按部署或空间选择安装、升级。');
    return;
  }
  let release;
  if (action === 'publish' && publisher && target?.endsWith('.keeco-console')) {
    const bytes = await readFile(target).catch(() => {
      throw new OperatorError('无法读取待发布包。请检查 .keeco-console 文件的路径和读取权限。');
    });
    release = await publish(bytes, publisher, directory);
  } else if (
    privatePath &&
    consoleReleaseKey.safeParse(target).success &&
    ['pack', 'publish'].includes(action)
  ) {
    let privateKey;
    try {
      privateKey = createPrivateKey(await readFile(await signingFile(privatePath)));
      if (privateKey.asymmetricKeyType !== 'ed25519') throw Error();
    } catch (error) {
      if (error instanceof OperatorError) throw error;
      throw new OperatorError(
        '无法读取 Ed25519 私钥。请检查 --private-key 指向的 PEM 文件和读取权限，首次发布请先运行 keygen。'
      );
    }
    if (action === 'pack' && !output?.endsWith('.keeco-console')) throw new OperatorError(usage);
    const bytes = await packConsoleRelease({ key: target, privateKey });
    const signer = publisher ?? createPublicKey(privateKey);
    if (action === 'pack') {
      release = verifyConsolePackage(bytes, signer);
      await writeFile(output, bytes, { flag: 'wx' });
      report(release);
      guide(`已签名「${release.name['zh-CN']}」${release.version}，文件为 ${resolve(output)}。`);
      if (!publicPath) guide('将 CONSOLE_PUBLIC_KEY 设为部署方已核对的公钥文件路径。');
      guide(
        `npm run console:plugins -- publish ${quote(output)} --public-key ${publicPath ? quote(publicPath) : '"$CONSOLE_PUBLIC_KEY"'}`
      );
      return;
    }
    release = await publish(bytes, signer, directory);
  } else throw new OperatorError(usage);
  report(release);
  guide(
    `已发布「${release.name['zh-CN']}」${release.version} 至 ${resolve(directory, release.key, release.version)}。`
  );
  deploymentGuide(directory, publicPath);
}

if (import.meta.main)
  main().catch((error) => {
    guide('操作未完成。' + failure(error, process.argv[2]));
    process.exitCode = 1;
  });

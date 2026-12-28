import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  nodeCredentialClaimsSchema,
  type NodeCredentialClaims
} from '@keeco/interaction-contracts';
import { SecretsBox } from '@keeco/secrets';

export interface NodeCredential {
  claims: NodeCredentialClaims;
  secret: string;
}

const aadFor = (claims: NodeCredentialClaims) =>
  Buffer.from(JSON.stringify(['keeco-node-credential/1', claims]));

/** Atomic replacement: a failed migration/rotation leaves the previous file intact. */
export function writeNodeCredential(
  path: string,
  credential: NodeCredential,
  box: SecretsBox
): void {
  const claims = nodeCredentialClaimsSchema.parse(credential.claims);
  if (credential.secret.length < 32) throw new Error('节点凭据格式错误。');
  const aad = aadFor(claims);
  const ciphertext = box.encrypt(credential.secret, aad);
  if (box.decrypt(ciphertext, aad) !== credential.secret) throw new Error('凭据封存失败。');
  const temp = `${path}.${randomBytes(12).toString('hex')}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(temp, 'wx', 0o600);
    writeFileSync(fd, JSON.stringify({ version: 1, claims, ciphertext }) + '\n');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, path);
    const directory = openSync(dirname(path), 'r');
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temp);
    } catch {
      /* renamed or never created */
    }
  }
}

/** Legacy plaintext is migrated only after validation and a successful seal. */
export function readNodeCredential(path: string, box: SecretsBox): NodeCredential {
  const file = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const claims = nodeCredentialClaimsSchema.parse(file['claims']);
  if (file['version'] === 1 && typeof file['ciphertext'] === 'string') {
    const opened = box.decryptWithKeyInfo(file['ciphertext'], aadFor(claims));
    const credential = { claims, secret: opened.plaintext };
    if (credential.secret.length < 32) throw new Error('节点凭据格式错误。');
    if (opened.keyId !== box.activeKeyId) writeNodeCredential(path, credential, box);
    return credential;
  }
  if (
    file['version'] !== undefined ||
    typeof file['secret'] !== 'string' ||
    file['secret'].length < 32
  )
    throw new Error('节点凭据格式错误；原文件已保留。');
  const credential = { claims, secret: file['secret'] };
  writeNodeCredential(path, credential, box);
  return credential;
}

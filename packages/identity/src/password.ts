import { pbkdf2 as pbkdf2Callback, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const pbkdf2 = promisify(pbkdf2Callback);

/** Versioned adaptive password records. Historical weak member hashes are
 * retained only by the audited migration archive and never authenticate. */
const ALGORITHM = 'pbkdf2-sha256';
export const PASSWORD_ITERATIONS = 600_000;
const SALT_BYTES = 16;
const KEY_BYTES = 32;
const DIGEST = 'sha256';

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 256;

export function passwordPolicyError(password: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) return '密码长度不能少于 8 个字符';
  if (password.length > PASSWORD_MAX_LENGTH) return '密码过长';
  return null;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await pbkdf2(password, salt, PASSWORD_ITERATIONS, KEY_BYTES, DIGEST);
  return [
    '',
    ALGORITHM,
    String(PASSWORD_ITERATIONS),
    salt.toString('base64url'),
    key.toString('base64url')
  ].join('$');
}

/** Constant-time verification. Unknown formats never authenticate. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  return (await verifyPasswordDetailed(password, stored)) !== false;
}

export type PasswordVerification = 'pbkdf2' | 'pbkdf2-rehash' | false;

export function parsePasswordRecord(stored: string) {
  const parts = stored.split('$');
  if (parts.length !== 5 || parts[0] !== '' || parts[1] !== ALGORITHM) return null;
  const iterations = Number(parts[2]);
  if (!Number.isInteger(iterations) || iterations < 100_000 || iterations > 5_000_000) return null;
  const salt = Buffer.from(parts[3]!, 'base64url');
  const expected = Buffer.from(parts[4]!, 'base64url');
  // Historical imports accepted salts of 8 bytes and keys of 16 bytes.
  if (salt.length < 8 || expected.length < 16) return null;
  return { iterations, salt, expected };
}

export async function verifyPasswordDetailed(
  password: string,
  stored: string
): Promise<PasswordVerification> {
  const record = parsePasswordRecord(stored);
  if (!record) return false;
  const { iterations, salt, expected } = record;
  const actual = await pbkdf2(password, salt, iterations, expected.length, DIGEST);
  if (!timingSafeEqual(actual, expected)) return false;
  return iterations < PASSWORD_ITERATIONS ? 'pbkdf2-rehash' : 'pbkdf2';
}

/** New random session token. Only its SHA-256 hash is ever stored. */
export function newSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

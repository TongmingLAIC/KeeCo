import { mkdir, readFile, writeFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { credentialKey, type CredentialStore } from '@keeco/credentials';
import type { TencentCliDriver } from '../tencent-cli.js';

const id = z.string().uuidv7();
const openId = z
  .string()
  .regex(/^[A-Za-z0-9_]{1,200}$/)
  .refine((value) => value !== 'master.key');
const bundle = z
  .object({
    version: z.literal(3),
    ownerId: id,
    machineId: z.string().regex(/^[A-Za-z0-9]{48}$/),
    activeOpenId: openId,
    ciphertext: z.string().min(1).max(350000)
  })
  .strict();
type Actor = { ownerId: string; tenantId: string };
const revoked = z.strictObject({ version: z.literal(3), ownerId: id, revoked: z.literal(true) });
const unavailable = (message = '腾讯会议凭据暂不可用，请重新授权。') =>
  Object.assign(new Error(message), { statusCode: 409, calendarCliPublicMessage: message });

/** Credentials owns persistence. Official CLI sees only a short-lived encrypted profile.
 * Its OS-keychain master key is neither extracted nor replaced by KeeCo.
 */
export function createVaultTencentCliDriver(
  root: string,
  options: {
    store: Pick<CredentialStore, 'modifyRecord'>;
    actor: () => Promise<Actor | null>;
    processDriver: TencentCliDriver;
  }
): TencentCliDriver {
  const driver = options.processDriver;
  const owners = new Map<string, Actor>();
  const flights = new Map<string, Promise<unknown>>();
  async function exclusive<T>(profileId: string, work: () => Promise<T>): Promise<T> {
    const previous = flights.get(profileId);
    const next = (previous ?? Promise.resolve()).catch(() => {}).then(work);
    flights.set(profileId, next);
    try {
      return await next;
    } finally {
      if (flights.get(profileId) === next) flights.delete(profileId);
    }
  }
  const directory = (ownerId: string, profileId: string) =>
    join(root, 'owners', id.parse(ownerId), id.parse(profileId));
  const keyFor = (profileId: string) => credentialKey('tencent-cli-profile', id.parse(profileId));
  async function actorFor(ownerId: string) {
    const actor = await options.actor();
    if (!actor || actor.ownerId !== ownerId) throw unavailable();
    return actor;
  }
  async function readBounded(path: string, limit: number) {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limit) throw unavailable();
    return readFile(path);
  }
  async function capture(ownerId: string, dir: string) {
    const meta = z
      .object({ active_open_id: openId })
      .parse(
        JSON.parse((await readBounded(join(dir, 'auth', 'config.json'), 4096)).toString('utf8'))
      );
    const bytes = await readBounded(join(dir, 'data', `${meta.active_open_id}.enc`), 256000);
    if (bytes.length < 28) throw unavailable();
    return bundle.parse({
      version: 3,
      ownerId,
      machineId: (await readBounded(join(dir, 'auth', '.machine_id'), 128)).toString('utf8').trim(),
      activeOpenId: meta.active_open_id,
      ciphertext: bytes.toString('base64')
    });
  }
  async function use<T>(
    ownerId: string,
    profileId: string,
    login: boolean,
    action: () => Promise<T>
  ) {
    const actor = await actorFor(ownerId),
      dir = directory(ownerId, profileId);
    owners.set(profileId, actor);
    let result!: T,
      actionError: unknown,
      committed = false;
    try {
      await options.store.modifyRecord(actor.tenantId, keyFor(profileId), async (raw) => {
        await actorFor(ownerId);
        const saved = raw === undefined ? undefined : bundle.parse(raw);
        if ((saved && saved.ownerId !== ownerId) || (!login && !saved) || (login && saved))
          throw unavailable();
        // A leftover profile indicates an interrupted commit. Never replay stale refresh material.
        const exists = await lstat(dir).then(
          () => true,
          (error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return false;
            throw unavailable();
          }
        );
        if (exists) throw unavailable();
        await mkdir(join(dir, 'auth'), { recursive: true, mode: 0o700 });
        await mkdir(join(dir, 'data'), { recursive: true, mode: 0o700 });
        if (saved) {
          await writeFile(join(dir, 'auth', '.machine_id'), saved.machineId, {
            mode: 0o600,
            flag: 'wx'
          });
          await writeFile(
            join(dir, 'auth', 'config.json'),
            JSON.stringify({ active_open_id: saved.activeOpenId }),
            { mode: 0o600, flag: 'wx' }
          );
          await writeFile(
            join(dir, 'data', `${saved.activeOpenId}.enc`),
            Buffer.from(saved.ciphertext, 'base64'),
            { mode: 0o600, flag: 'wx' }
          );
        }
        try {
          result = await action();
        } catch (error) {
          actionError = error;
        }
        await actorFor(ownerId);
        // Persist CLI refreshes even if the subsequent read failed. No token payload is parsed.
        try {
          return await capture(ownerId, dir);
        } catch {
          if (!actionError)
            throw unavailable('腾讯会议已返回授权，但未能读取官方加密凭据，请重试。');
          throw actionError;
        }
      });
      committed = true;
    } catch (cause) {
      const classified = z
        .object({ calendarCliPublicMessage: z.string().max(200) })
        .safeParse(cause);
      if (classified.success) throw unavailable(classified.data.calendarCliPublicMessage);
      throw unavailable('腾讯会议凭据保存失败，请重新授权。');
    } finally {
      // On a failed vault write keep the encrypted profile for diagnosis/revocation;
      // subsequent use fails closed rather than replaying the previous refresh token.
      if (committed) await driver.remove(ownerId, profileId);
    }
    if (actionError) throw actionError;
    return result;
  }
  return {
    available: driver.available,
    login: (ownerId, profileId, signal, onUrl) =>
      exclusive(profileId, () =>
        use(ownerId, profileId, true, () => driver.login(ownerId, profileId, signal, onUrl))
      ),
    identity: (ownerId, profileId, signal) =>
      exclusive(profileId, () =>
        use(ownerId, profileId, false, () => driver.identity(ownerId, profileId, signal))
      ),
    read: (ownerId, profileId, from, to, signal) =>
      exclusive(profileId, () =>
        use(ownerId, profileId, false, () => driver.read(ownerId, profileId, from, to, signal))
      ),
    async remove(ownerId, profileId) {
      // A previously verified owner may finish cleanup after a local account switch.
      const actor = owners.get(profileId) ?? (await actorFor(ownerId));
      if (actor.ownerId !== ownerId) throw unavailable();
      await exclusive(profileId, async () => {
        await options.store.modifyRecord(actor.tenantId, keyFor(profileId), async (raw) => {
          if (raw !== undefined && z.object({ ownerId: id }).parse(raw).ownerId !== ownerId)
            throw unavailable();
          if (revoked.safeParse(raw).success) return undefined;
          await driver.remove(ownerId, profileId);
          // Erase secret material atomically; queued reads cannot resurrect it.
          return { version: 3, ownerId, revoked: true };
        });
        owners.delete(profileId);
      });
    }
  };
}

import { createHash } from 'node:crypto';
import { credentialKey, type CredentialStore } from '@keeco/credentials';
import { newEntityId } from '@keeco/ids';
import { z } from 'zod';
import { snapshot, type Snapshot } from './feishu-todo-merge.js';

export const fingerprint = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

const linkSchema = z.strictObject({
  id: z.uuidv7(),
  todoId: z.uuidv7(),
  guid: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  connectionId: z.uuidv7(),
  identity: z.string().length(64),
  background: z.boolean().default(false),
  base: snapshot.optional(),
  status: z.enum(['synced', 'conflict', 'unavailable', 'uncertain']),
  checked: z.number(),
  lease: z.object({ token: z.uuidv7(), until: z.number() }).optional()
});
const record = z
  .object({
    links: z.array(linkSchema).max(50),
    generation: z.uuidv7().nullable()
  })
  .default(() => ({ links: [], generation: null }));
export type Link = z.infer<typeof linkSchema>;
export type Pair = Pick<Link, 'todoId' | 'guid' | 'identity' | 'connectionId'>;

/** A lease covers just one pair. Never hold a database transaction while contacting Feishu. */
export function todoLinks(
  credentials: CredentialStore,
  tenant: string,
  subject: readonly string[]
) {
  const key = credentialKey('feishu-todo-sync', 'user-' + fingerprint(subject));
  const read = async () => record.parse(await credentials.readRecord(tenant, key));
  const change = (modify: (data: z.infer<typeof record>) => void) =>
    credentials.modifyRecord(tenant, key, (current) => {
      const data = record.parse(current);
      modify(data);
      return record.parse(data);
    });
  return {
    read,
    async disable(id: string) {
      await change((data) => {
        const index = data.links.findIndex((item) => item.id === id);
        if (index === -1) return;
        data.links.splice(index, 1);
        // Invalidate even the first, unpaired preview if a stopped task is unchanged.
        data.generation = newEntityId();
      });
    },
    async acquire(pair: Pair, generation: string | null, previous?: Link) {
      const token = newEntityId();
      const id = previous?.id ?? newEntityId();
      await change(({ links, generation: currentGeneration }) => {
        let item = links.find((link) => link.todoId === pair.todoId || link.guid === pair.guid);
        if (
          generation !== currentGeneration ||
          (item?.lease?.until ?? 0) > Date.now() ||
          fingerprint(item ?? null) !== fingerprint(previous ?? null)
        )
          throw Error('sync_changed');
        if (!item) {
          item = { ...pair, id, status: 'uncertain', checked: 0, background: false };
          links.push(item);
        }
        item.lease = { token, until: Date.now() + 60_000 };
      });
      function current(links: Link[]) {
        const item = links.find((link) => link.id === id);
        if (!item?.lease || item.lease.token !== token || item.lease.until <= Date.now())
          throw Error('sync_stopped');
        return item;
      }
      return {
        token,
        async check() {
          current((await read()).links);
        },
        async beforeWrite() {
          // A crash or timeout after this commit must never replay a write on a timer.
          await change(({ links }) => {
            current(links).status = 'uncertain';
          });
        },
        async finish(status: Link['status'], base?: Snapshot | null, background?: boolean) {
          await change(({ links }) => {
            const item = current(links);
            delete item.lease;
            item.checked = Date.now();
            item.status = status;
            if (base) item.base = base;
            else if (base === null) delete item.base;
            if (background !== undefined) item.background = background;
          });
        }
      };
    }
  };
}

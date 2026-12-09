import { existsSync } from 'node:fs';
import { it, expect } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { loadConfig } from '@keeco/config';
import { migrateTestSchema, openMigratedTestPool } from './helpers/bounded-test-database.js';

const pgConfig = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';

it.skipIf(!existsSync(pgConfig))(
  'upgrades 0232 memory favorites across replacements, restorations and additive changes',
  async () => {
    const cleanup: Array<() => Promise<unknown>> = [];
    try {
      const config = await loadConfig(pgConfig);
      const db = await openMigratedTestPool(config.database!, cleanup, '0232');
      const schema = (await db.query('SELECT current_schema() AS name')).rows[0].name;
      const tenant = newEntityId(),
        user = newEntityId();
      const saved = new Map<string, { withdrawn: boolean; body: string }>();
      for (const bodies of [
        ['original', 'replacement'],
        ['original', 'replacement', 'original'],
        ['original', 'original plus']
      ]) {
        const memory = newEntityId();
        await db.query(
          "INSERT INTO memory_records(id,scope_kind,scope_id,title,body,revision) VALUES($1,'personal',$2,'memory',$3,1)",
          [memory, user, bodies[0]]
        );
        for (const [index, body] of bodies.entries()) {
          const rev = index + 1;
          await db.query('UPDATE memory_records SET revision=$2,body=$3 WHERE id=$1', [
            memory,
            rev,
            body
          ]);
          await db.query('INSERT INTO memory_versions(record_id,revision,data) VALUES($1,$2,$3)', [
            memory,
            rev,
            { body, deleted: false }
          ]);
          if (index !== 0 && rev !== bodies.length) continue;
          const mark = newEntityId();
          await db.query(
            `INSERT INTO highlights(id,tenant_id,scope_kind,scope_id,type,actor_kind,actor_id,title,note,excerpt,source_kind,source_id,source_locator,source_event_key)
          VALUES($1,$2,'personal',$3,'quote','human',$3,'saved',$4,$4,'memory_record',$5,$6,$7)`,
            [
              mark,
              tenant,
              user,
              body,
              memory,
              { recordId: memory, revision: rev },
              `memory:${memory}:${rev}`
            ]
          );
          await db.query(
            "INSERT INTO highlight_ops(id,highlight_id,op,actor_kind,actor_id,detail) VALUES($1,$2,'edit','human',$3,$4)",
            [newEntityId(), mark, user, { note: body }]
          );
          saved.set(mark, { withdrawn: index === 0 && bodies[1] === 'replacement', body });
        }
      }
      await migrateTestSchema(db, schema);
      for (const [id, { withdrawn, body }] of saved) {
        const { rows } = await db.query(
          'SELECT redacted,excerpt,note,detail,h.revision FROM highlights h JOIN highlight_ops o ON o.highlight_id=h.id WHERE h.id=$1',
          [id]
        );
        expect(rows[0]).toMatchObject(
          withdrawn
            ? { redacted: true, revision: 2, excerpt: null, note: null, detail: {} }
            : {
                redacted: false,
                revision: 1,
                excerpt: body,
                note: body,
                detail: { note: body }
              }
        );
      }
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  },
  120000
);

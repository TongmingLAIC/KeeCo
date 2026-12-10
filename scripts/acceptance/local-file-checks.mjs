import assert from 'node:assert/strict';

export async function checkLocalFiles({ host, request, check }) {
  const operate = (body, status = 200) =>
    request(host, '/api/v1/files/operations', body, { status });
  const folder = await operate({
    action: 'create-folder',
    parentId: null,
    name: 'isolated-directory'
  });
  const child = await operate({ action: 'create-folder', parentId: folder.id, name: 'child' });
  const doc = await operate({ action: 'create-file', parentId: folder.id, name: 'note.md' });
  const source = { kind: 'document', id: doc.id };
  await operate({ action: 'rename', source, name: 'renamed.md' });
  await operate(
    { action: 'move', source: { kind: 'folder', id: folder.id }, parentId: child.id },
    400
  );
  const copy = await operate({ action: 'copy', source, parentId: child.id });
  assert.notEqual(copy.id, doc.id);
  await operate({ action: 'move', source, parentId: null });
  const moved = await request(host, `/api/v1/files/entry?kind=document&id=${doc.id}`);
  assert.equal(moved.name, 'renamed.md');
  assert.equal(moved.parentId, null);
  const db = host.runtime.runtime.context.sqliteDatabase;
  const before = (await db.query('SELECT count(DISTINCT document_id) AS n FROM document_revisions'))
    .rows[0].n;
  await db.query(
    "CREATE TRIGGER isolated_catalog_failure BEFORE INSERT ON file_placements BEGIN SELECT RAISE(ABORT,'isolated rollback'); END"
  );
  try {
    await operate({ action: 'copy', source, parentId: child.id }, 500);
  } finally {
    await db.query('DROP TRIGGER isolated_catalog_failure');
  }
  assert.equal(
    (await db.query('SELECT count(DISTINCT document_id) AS n FROM document_revisions')).rows[0].n,
    before
  );
  const raced = await Promise.all([
    operate({ action: 'copy', source, parentId: child.id }),
    operate({ action: 'copy', source, parentId: child.id })
  ]);
  assert.notEqual(raced[0].name, raced[1].name);
  await operate({ action: 'delete', source: { kind: 'folder', id: folder.id } });
  await request(host, `/api/v1/files/entry?kind=document&id=${copy.id}`, undefined, {
    status: 404
  });
  assert.equal((await request(host, `/api/v1/files/entry?kind=document&id=${doc.id}`)).id, doc.id);
  check('file_catalog_crud_cycle_concurrent_copy_and_atomic_document_rollback');
}

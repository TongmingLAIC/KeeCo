import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ArtifactService, FsBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { DocumentHostAttachments } from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import { SqlFileCatalog } from '@keeco/files';
import { SqlDocumentStore } from '@keeco/document';

// A real two-page PDF with an xref table, independently readable by PDF.js.
function pdfFixture() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>'
  ];
  for (let page = 0; page < 2; page++) {
    const text = `BT /F1 24 Tf 40 100 Td (KeeCo PDF page ${page + 1}) Tj ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 300] /Contents ${4 + page * 2} 0 R /Resources << /Font << /F1 7 0 R >> >> >>`,
      `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`
    );
  }
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let source = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(source));
    source += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(source);
  source += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) source += `${String(offset).padStart(10, '0')} 00000 n \n`;
  return Buffer.from(
    source + `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  );
}

// Uses the production HTTP plugin boundary, real PostgreSQL revisions and blob store.
export async function verifyOfficeWorkbench({ app, pool, actor, directory, email, password }) {
  const renderer = await app.inject('/api/self/v1/files/render-html');
  assert.equal(renderer.statusCode, 200);
  assert.match(renderer.headers['content-security-policy'], /sandbox allow-scripts/);
  assert.match(renderer.headers['content-security-policy'], /connect-src 'none'/);
  assert.match(renderer.headers['content-security-policy'], /script-src-attr 'unsafe-inline'/);
  assert(!renderer.headers['content-security-policy'].includes('allow-same-origin'));
  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email, password }
  });
  assert.equal(login.statusCode, 200, login.body);
  const cookies = login.headers['set-cookie'];
  const cookie = (Array.isArray(cookies) ? cookies[0] : cookies).split(';')[0];
  let request = 0;
  async function office(operation, input, expected = 200) {
    const response = await app.inject({
      method: 'POST',
      url: `/api/self/v1/plugins/deployment%3Akeeco.office.office/tools/${operation}`,
      headers: { cookie, 'idempotency-key': `office-acceptance-${++request}` },
      payload: { input }
    });
    assert.equal(response.statusCode, expected, `${operation}: ${response.body}`);
    return response.json();
  }
  const inspect = (view) => {
    let result = view.result;
    while (result.inspect) result = result.inspect;
    return result;
  };
  async function download(attachmentId) {
    const response = await app.inject({
      method: 'GET',
      url:
        '/api/self/v1/agent-attachments/download?attachmentId=' + encodeURIComponent(attachmentId),
      headers: { cookie }
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.rawPayload;
  }
  const documents = {};
  for (const format of ['docx', 'xlsx', 'pptx']) {
    const created = await office('create', { format, title: `workbench-${format}` });
    const initial = inspect(await office('inspect', { documentId: created.documentId }));
    const commands =
      format === 'docx'
        ? [
            {
              type: 'setTextBody',
              blockId: initial.blocks[0].blockId,
              text: 'Word saved through Document authority'
            }
          ]
        : format === 'xlsx'
          ? [
              {
                type: 'setTableCell',
                sheetId: initial.sheets[0].sheetId,
                cell: 'A1',
                value: 'Excel saved through Document authority'
              }
            ]
          : [
              {
                type: 'setNotes',
                slideId: initial.slides[0].slideId,
                text: 'PowerPoint saved through Document authority'
              }
            ];
    const saved = await office('transact', {
      documentId: created.documentId,
      baseVersion: created.version,
      baseDigest: created.digest,
      commands
    });
    assert.equal(saved.version, created.version + 1);
    assert.notEqual(saved.digest, created.digest);
    const reopened = await office('inspect', { documentId: created.documentId });
    assert.equal(reopened.digest, saved.digest);
    assert.match(JSON.stringify(inspect(reopened)), /saved through Document authority/);
    const exported = await office('export', {
      documentId: saved.documentId,
      targetVersion: saved.version
    });
    const bytes = await download(exported.attachmentId);
    assert.equal(bytes.subarray(0, 2).toString(), 'PK');
    const reimported = await office('open', { attachmentId: exported.attachmentId });
    assert.equal(reimported.digest, saved.digest);
    assert.match(JSON.stringify(inspect(reimported)), /saved through Document authority/);
    documents[format] = {
      documentId: saved.documentId,
      version: saved.version,
      digest: saved.digest
    };
    console.log(`Office acceptance: ${format} create, save, reopen, export/reimport passed`);
  }
  const meta = new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool));
  const attachments = new DocumentHostAttachments(
    new ArtifactService(meta, new FsBlobStore(directory)),
    meta
  );
  const pdfBytes = pdfFixture();
  const pdfId = newEntityId();
  await attachments.publish(actor, {
    id: pdfId,
    name: 'workbench.pdf',
    mediaType: 'application/pdf',
    content: pdfBytes
  });
  const pdf = await office('open', { attachmentId: pdfId });
  // Native PDF annotations and page rotation are now supported. The unversioned
  // mutation below must still fail the write-baseline guard.
  assert.equal(inspect(pdf).editable, true);
  assert.equal(inspect(pdf).pageCount, 2);
  const rendered = await office('render', { documentId: pdf.documentId });
  const preview = rendered.result.preview;
  const renderedBytes = await download(preview.attachmentId);
  assert.deepEqual(renderedBytes, pdfBytes);
  assert.equal(createHash('sha256').update(renderedBytes).digest('hex'), preview.digest);
  const mutation = await app.inject({
    method: 'POST',
    url: '/api/self/v1/plugins/deployment%3Akeeco.office.office/tools/transact',
    headers: { cookie, 'idempotency-key': 'pdf-mutation-refused' },
    payload: {
      input: {
        documentId: pdf.documentId,
        commands: [{ type: 'rotatePage', page: 1, rotation: 90 }]
      }
    }
  });
  assert(mutation.statusCode >= 400 && mutation.statusCode < 500, mutation.body);
  assert.equal((await office('inspect', { documentId: pdf.documentId })).digest, pdf.digest);
  documents.pdf = { documentId: pdf.documentId, attachmentId: pdfId, digest: pdf.digest };
  const htmlId = newEntityId();
  await attachments.publish(actor, {
    id: htmlId,
    name: 'workbench.html',
    mediaType: 'text/html',
    content: Buffer.from(
      '<!doctype html><html><body><h1>File authority HTML</h1><button onclick="this.textContent=\'Rendered\'">Run</button></body></html>'
    )
  });
  const html = await office('open', { attachmentId: htmlId });
  const original = inspect(html).text;
  const replacement = original.replace('File authority HTML', 'Saved HTML');
  const savedHtml = await office('transact', {
    documentId: html.documentId,
    baseVersion: html.version,
    baseDigest: html.digest,
    commands: [
      {
        type: 'patchSourceRange',
        startCharacter: 0,
        endCharacter: original.length,
        expectedText: original,
        replacement
      }
    ]
  });
  assert.equal(inspect(await office('inspect', { documentId: html.documentId })).text, replacement);
  documents.html = { documentId: html.documentId, attachmentId: htmlId, digest: savedHtml.digest };
  const catalog = await new SqlFileCatalog(
    postgresEngine(pool),
    new SqlDocumentStore(postgresEngine(pool)),
    {
      attachmentIds: 'publication',
      directoryIndex: false
    }
  ).list(actor, { query: '', type: 'all', offset: 0 });
  for (const { documentId } of Object.values(documents))
    assert(
      catalog.data.some((entry) => entry.kind === 'document' && entry.id === documentId),
      JSON.stringify(catalog)
    );
  console.log(
    'Office acceptance: PDF real bytes/unversioned mutation rejection, HTML source save and shared file catalog passed'
  );
  console.log(JSON.stringify({ officeDocuments: documents }));
  return documents;
}

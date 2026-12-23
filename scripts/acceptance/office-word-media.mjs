// Complete the real browser human/Agent/human loop on the WorkBuddy DOCX first.
// This verifier reads those revisions; extra writes only create a historical
// reading link and a disposable account inside the dedicated TEST schema.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseXml, walkElements } from '@keeco/office-kernel';
import { OoxmlPackage } from '../../packages/office/dist/ooxml-package.js';
import { DocxFormatEngine } from '../../packages/office/dist/docx-format.js';

const evidence = resolve(
  process.env.KEECO_OFFICE_EVIDENCE || '.local/office-word-media-evidence-v10'
);
const context = JSON.parse(await readFile(resolve(evidence, 'browser.private.json'), 'utf8'));
const environment = JSON.parse(await readFile(resolve(evidence, 'report.json'), 'utf8'));
assert.match(context.schema, /^office_agent_[a-f0-9]{16}$/);
assert.equal(environment.schema, context.schema);
assert.equal(environment.cleaned, false);
assert.equal(environment.directory, context.directory);
assert.ok(context.cookie.startsWith(`${environment.cookieName}=`));
const base = new URL(context.url).origin;
assert.equal(base, 'http://127.0.0.1:4329');
const [sessionId, documentId] = process.argv.slice(2);
for (const id of [sessionId, documentId]) assert.match(id || '', /^[a-f0-9-]{36}$/);
const marker = randomBytes(6).toString('hex'); // Correlation only, never an entity ID.
let sequence = 0;
const http = (method, path, body, cookie = context.cookie) =>
  fetch(base + path, {
    method,
    headers: {
      cookie,
      'content-type': 'application/json',
      'idempotency-key': `word-media:${marker}:${++sequence}`
    },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) })
  });
const json = async (method, path, body) => {
  const response = await http(method, path, body);
  const value = await response.json();
  assert.ok(response.ok, `${path}: ${response.status} ${JSON.stringify(value)}`);
  return value;
};
const tool = (operation) =>
  `/api/self/v1/plugins/deployment%3Akeeco.office.office/tools/${operation}`;
const office = (operation, input) => json('POST', tool(operation), { input });
const resourceBase = `/api/v1/sessions/${sessionId}/resource-`;
const resourceId = `document:${documentId}`;
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const download = async (attachmentId, cookie = context.cookie) => {
  const response = await http(
    'GET',
    `/api/self/v1/agent-attachments/download?attachmentId=${attachmentId}`,
    undefined,
    cookie
  );
  assert.equal(response.status, 200);
  return Buffer.from(await response.arrayBuffer());
};
const blocks = (view) => view.result.inspect?.blocks || view.result.blocks;
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const nativeProperties = (archive) => {
  const result = [];
  const xml = archive.part('word/document.xml');
  const bytes = Buffer.from(xml);
  walkElements(parseXml(xml), (node) => {
    if (
      node.ns === WORD &&
      ['tblPr', 'tblGrid', 'trPr', 'tcPr', 'drawing', 'sectPr'].includes(node.localName)
    )
      result.push(bytes.subarray(node.start, node.end).toString('utf8'));
  });
  return JSON.stringify(result);
};
const original = await readFile(resolve(evidence, 'WorkBuddy-图文表格原件.docx'));
const source = new OoxmlPackage(original);
const imageName = source.names().find((name) => name.startsWith('word/media/'));
assert.ok(imageName);
const imageDigest = sha(source.part(imageName));
const geometry = nativeProperties(source);
const head = await office('inspect', { documentId });
assert.equal(head.version, 4, 'Complete the real human/Agent/human loop before verification');
const headBlocks = blocks(head);
assert.equal(
  headBlocks.find((block) => block.blockId === 'p4').text,
  '图片后说明：请提前准备一段摘录，并带上纸笔。'
);
assert.equal(headBlocks.filter((block) => block.text === '现场领取两张摘录卡。').length, 1);
assert.equal(
  headBlocks.filter((block) => block.text === '每人分享一段喜欢的文字，并说明理由。').length,
  1
);
const report = { documentId, sessionId, revisions: [], imageDigest, rejections: {} };
const linkedVersions = await json('GET', resourceBase + 'links');
for (let version = 1; version <= head.version; version++) {
  const view = await office('inspect', { documentId, targetVersion: version });
  const versionRef = `v${version}`;
  if (
    !linkedVersions.links.some(
      (link) =>
        link.resourceId === resourceId &&
        link.versionRef === versionRef &&
        link.relation === 'artifact_delivery'
    )
  )
    await json('POST', resourceBase + 'links', {
      relation: 'artifact_delivery',
      resourceId,
      versionRef,
      sourceRef: `human:word-media-fixture:${marker}:${versionRef}`,
      audience: 'owner'
    });
  const response = await http(
    'GET',
    resourceBase + `content?resourceId=${encodeURIComponent(resourceId)}&versionRef=${versionRef}`
  );
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(sha(bytes), view.digest);
  const archive = new OoxmlPackage(bytes);
  assert.deepEqual(archive.names(), source.names());
  const changed = source
    .names()
    .filter((name) => sha(archive.part(name)) !== sha(source.part(name)));
  assert.deepEqual(changed, version === 1 ? [] : ['word/document.xml']);
  assert.equal(sha(archive.part(imageName)), imageDigest);
  assert.equal(
    nativeProperties(archive),
    geometry,
    'Native table, image geometry and section properties are unchanged'
  );
  const inspected = new DocxFormatEngine().inspect(bytes).metadata;
  const table = inspected.blocks.find((block) => block.type === 'table');
  assert.equal(table.columns, 3);
  assert.equal(table.rows, 4);
  assert.equal(table.cells.find((cell) => cell.row === 0 && cell.column === 0).columnSpan, 3);
  assert.equal(table.cells.find((cell) => cell.row === 2 && cell.column === 0).rowSpan, 2);
  assert.deepEqual(table.cells.find((cell) => cell.row === 3 && cell.column === 0).mergedInto, {
    row: 2,
    column: 0
  });
  const imageBlock = inspected.blocks.find((block) => block.images?.length);
  assert.equal(imageBlock.images.length, 1);
  const target = { blockId: imageBlock.blockId, imageId: imageBlock.images[0].imageId };
  const preview = await office('render', { documentId, targetVersion: version, target });
  assert.equal(preview.version, version);
  assert.equal(preview.digest, view.digest);
  assert.equal(preview.result.preview.mediaType, 'image/png');
  assert.match(
    preview.result.preview.attachmentId,
    /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
  );
  assert.equal(sha(await download(preview.result.preview.attachmentId)), imageDigest);
  const texts = inspected.blocks
    .filter((block) => typeof block.text === 'string')
    .map((block) => block.text);
  assert.equal(texts.includes('现场领取两张摘录卡。'), version >= 2);
  assert.equal(texts.includes('每人分享一段喜欢的文字，并说明理由。'), version >= 3);
  assert.equal(texts.includes('图片后说明：请提前准备一段摘录，并带上纸笔。'), version >= 4);
  await writeFile(resolve(evidence, `原生第${version}版.docx`), bytes);
  if (version === head.version) await writeFile(resolve(evidence, '图文表格说明-完成.docx'), bytes);
  report.revisions.push({
    version,
    digest: view.digest,
    changed,
    nativeGeometryUnchanged: true,
    imageBytesUnchanged: true
  });
}
const items = await json('GET', `/api/v1/sessions/${sessionId}/items?limit=1000`);
await writeFile(resolve(evidence, 'real-agent-items.json'), JSON.stringify(items, null, 2));
const calls = items.items.filter((item) => item.kind === 'call');
assert.ok(JSON.stringify(calls).includes('setTextBody'), 'Actual Agent command receipt required');
assert.ok(
  environment.requests.some((request) => request.status === 200),
  'Actual provider request required'
);
report.realAgentCalls = calls;
const linked = await json('GET', resourceBase + 'links');
if (
  !linked.links.some(
    (link) =>
      link.resourceId === resourceId &&
      link.versionRef === 'v1' &&
      link.relation === 'artifact_delivery'
  )
)
  await json('POST', resourceBase + 'links', {
    relation: 'artifact_delivery',
    resourceId,
    versionRef: 'v1',
    sourceRef: `human:word-media-fixture:${marker}`,
    audience: 'owner'
  });
const old = await json('POST', resourceBase + 'office-view', {
  resourceId,
  versionRef: 'v1',
  operation: 'inspect'
});
assert.equal(old.version, 1);
assert.equal(old.digest, sha(original));
assert.ok(!JSON.stringify(old).includes('现场领取两张摘录卡。'));
const oldImage = await json('POST', resourceBase + 'office-view', {
  resourceId,
  versionRef: 'v1',
  operation: 'render',
  target: { blockId: 'p3', imageId: 'rId4' }
});
assert.equal(oldImage.version, 1);
assert.equal(oldImage.digest, old.digest);
assert.equal(sha(await download(oldImage.result.preview.attachmentId)), imageDigest);
report.snapshot = {
  version: 1,
  digest: old.digest,
  imageVerified: true,
  linkSource: 'human acceptance fixture; not Agent generated'
};
for (const [name, path, body] of [
  [
    'wrongParagraphImage',
    tool('render'),
    { input: { documentId, target: { blockId: 'p4', imageId: 'rId4' } } }
  ],
  [
    'forgedPartPath',
    tool('render'),
    { input: { documentId, target: { blockId: 'p3', imageId: 'rId4', part: '../../secret' } } }
  ],
  [
    'snapshotInspectCannotRender',
    resourceBase + 'office-view',
    {
      resourceId,
      versionRef: 'v1',
      operation: 'inspect',
      target: { blockId: 'p3', imageId: 'rId4' }
    }
  ],
  [
    'snapshotCannotChooseAuthority',
    resourceBase + 'office-view',
    {
      resourceId,
      versionRef: 'v1',
      operation: 'render',
      documentId: 'another',
      target: { blockId: 'p3', imageId: 'rId4' }
    }
  ],
  [
    'missingWriteBaseline',
    tool('transact'),
    {
      input: {
        documentId,
        commands: [{ type: 'setTextBody', blockId: 'p4', text: 'must never persist' }]
      }
    }
  ],
  [
    'staleWrite',
    tool('transact'),
    {
      input: {
        documentId,
        baseVersion: 1,
        baseDigest: old.digest,
        commands: [{ type: 'setTextBody', blockId: 'p4', text: 'must never persist' }]
      }
    }
  ],
  [
    'atomicRejectedBatch',
    tool('transact'),
    {
      input: {
        documentId,
        baseVersion: head.version,
        baseDigest: head.digest,
        commands: [
          { type: 'setTextBody', blockId: 'p4', text: 'must never persist' },
          { type: 'setTextBody', blockId: 'p3', text: 'must not erase the image' }
        ]
      }
    }
  ]
]) {
  const response = await http('POST', path, body);
  assert.ok(response.status >= 400 && response.status < 500, `${name}: ${response.status}`);
  report.rejections[name] = { status: response.status, body: await response.json() };
}
const registration = await http(
  'POST',
  '/api/v1/auth/register',
  {
    email: `word-media-other-${marker}@example.test`,
    password: `Word-${randomBytes(20).toString('hex')}`,
    displayName: '隔离访问验收'
  },
  ''
);
assert.equal(registration.status, 201);
const otherCookie = registration.headers
  .getSetCookie()
  .find((cookie) => cookie.startsWith(environment.cookieName + '='))
  .split(';')[0];
for (const [name, cookie] of [
  ['anonymous', ''],
  ['crossAccount', otherCookie]
]) {
  const response = await http(
    'POST',
    tool('render'),
    { input: { documentId, targetVersion: 1, target: { blockId: 'p3', imageId: 'rId4' } } },
    cookie
  );
  assert.ok([401, 403, 404].includes(response.status), `${name}: ${response.status}`);
  const snapshot = await http(
    'POST',
    resourceBase + 'office-view',
    {
      resourceId,
      versionRef: 'v1',
      operation: 'render',
      target: { blockId: 'p3', imageId: 'rId4' }
    },
    cookie
  );
  assert.ok([401, 403, 404].includes(snapshot.status));
  report.rejections[name] = { office: response.status, snapshot: snapshot.status };
}
const after = await office('inspect', { documentId });
assert.equal(after.version, head.version);
assert.equal(after.digest, head.digest);
report.rejectionsLeaveOriginalUnchanged = true;
await writeFile(resolve(evidence, 'word-media-result.json'), JSON.stringify(report, null, 2));
console.log(
  JSON.stringify({
    documentId,
    versions: report.revisions.length,
    imageDigest,
    snapshot: report.snapshot,
    rejections: report.rejections,
    realAgentCalls: calls.length
  })
);

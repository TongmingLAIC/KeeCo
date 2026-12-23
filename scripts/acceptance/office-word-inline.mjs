// Run after the actual browser human/Agent/human loop. This reads its revisions;
// historical delivery links are explicitly human acceptance preparation.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseXml, walkElements } from '@keeco/office-kernel';
import { OoxmlPackage } from '../../packages/office/dist/ooxml-package.js';
import { DocxFormatEngine } from '../../packages/office/dist/docx-format.js';

const evidence = resolve(
  process.env.KEECO_OFFICE_EVIDENCE || '.local/office-word-inline-evidence-v12'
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
const marker = randomBytes(6).toString('hex'); // Request correlation, never an entity ID.
let sequence = 0;
const http = (method, path, body, cookie = context.cookie) =>
  fetch(base + path, {
    method,
    headers: {
      cookie,
      'content-type': 'application/json',
      'idempotency-key': `word-inline:${marker}:${++sequence}`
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
const blocks = (view) => view.result.inspect?.blocks || view.result.blocks;
const original = await readFile(resolve(evidence, 'WorkBuddy-同段图文原件.docx'));
const source = new OoxmlPackage(original);
const engine = new DocxFormatEngine();
const baseline = engine.inspect(original).metadata;
const imageName = source.names().find((name) => name.startsWith('word/media/'));
assert.ok(imageName);
const imageDigest = sha(source.part(imageName));
const nativeObjects = (archive) => {
  const xml = archive.part('word/document.xml');
  const bytes = Buffer.from(xml);
  const result = [];
  walkElements(parseXml(xml), (node) => {
    if (
      node.ns === 'http://schemas.openxmlformats.org/wordprocessingml/2006/main' &&
      ['drawing', 'pict', 'sectPr'].includes(node.localName)
    )
      result.push(bytes.subarray(node.start, node.end).toString('utf8'));
  });
  return result;
};
const before = '图前说明：本周共读《星河来信》。';
const agentAfter = '图后说明：请准备两段摘录，并注明页码。';
const humanAfter = '图后说明：请准备两段摘录，并注明页码，并带上纸笔。';
const head = await office('inspect', { documentId });
assert.equal(head.version, 4, 'Complete the actual UI loop before verification');
assert.deepEqual(blocks(head).find((block) => block.blockId === 'p2').textSegments, [
  before,
  humanAfter
]);
const report = { documentId, sessionId, revisions: [], imageDigest, rejections: {} };
const linked = await json('GET', resourceBase + 'links');
for (let version = 1; version <= 4; version++) {
  const view = await office('inspect', { documentId, targetVersion: version });
  const versionRef = `v${version}`;
  if (
    !linked.links.some(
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
      sourceRef: `human:word-inline-fixture:${marker}:${versionRef}`,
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
  assert.deepEqual(nativeObjects(archive), nativeObjects(source));
  assert.equal(sha(archive.part(imageName)), imageDigest);
  const metadata = engine.inspect(bytes).metadata;
  const paragraph = metadata.blocks.find((block) => block.blockId === 'p2');
  assert.equal(paragraph.editable, true);
  assert.deepEqual(paragraph.textSegments, [
    version === 1 ? baseline.blocks[1].textSegments[0] : before,
    version <= 2 ? baseline.blocks[1].textSegments[1] : version === 3 ? agentAfter : humanAfter
  ]);
  assert.equal(paragraph.images.length, 1);
  assert.equal(paragraph.images[0].textOffset, version === 1 ? 14 : 16);
  assert.deepEqual(
    metadata.blocks.filter((block) => block.blockId !== 'p2'),
    baseline.blocks.filter((block) => block.blockId !== 'p2')
  );
  assert.deepEqual(
    paragraph.runs.filter((run) => run.format?.bold).map((run) => run.text),
    version >= 3 ? ['两段摘录'] : []
  );
  const preview = await office('render', {
    documentId,
    targetVersion: version,
    target: { blockId: 'p2', imageId: 'rId4' }
  });
  assert.equal(preview.version, version);
  assert.equal(preview.digest, view.digest);
  const image = await http(
    'GET',
    `/api/self/v1/agent-attachments/download?attachmentId=${preview.result.preview.attachmentId}`
  );
  assert.equal(image.status, 200);
  assert.equal(sha(Buffer.from(await image.arrayBuffer())), imageDigest);
  await writeFile(resolve(evidence, `原生第${version}版.docx`), bytes);
  if (version === 4) await writeFile(resolve(evidence, '同段图文共编-完成.docx'), bytes);
  report.revisions.push({
    version,
    digest: view.digest,
    changed,
    nativePictureUnchanged: true,
    imageBytesUnchanged: true,
    textSegments: paragraph.textSegments
  });
}
const items = await json('GET', `/api/v1/sessions/${sessionId}/items?limit=1000`);
await writeFile(resolve(evidence, 'real-agent-items.json'), JSON.stringify(items, null, 2));
const calls = items.items.filter(
  (item) => item.kind === 'call' && item.payload.tool === 'office.use'
);
assert.equal(calls.filter((item) => item.payload.status !== 'succeeded').length, 0);
const transaction = calls
  .map((item) => JSON.parse(item.payload.detail))
  .find((call) => JSON.parse(call.parameters).operation === 'transact');
assert.ok(transaction);
assert.deepEqual(JSON.parse(transaction.parameters).arguments.commands, [
  { text: agentAfter, type: 'setTextSegment', blockId: 'p2', segmentIndex: 1 },
  { bold: true, type: 'setRunStyle', count: 4, start: 24, blockId: 'p2' }
]);
assert.equal(JSON.parse(transaction.output).version, 3);
assert.ok(environment.requests.some((request) => request.status === 200));
report.realAgentCalls = calls;
const old = await json('POST', resourceBase + 'office-view', {
  resourceId,
  versionRef: 'v1',
  operation: 'inspect'
});
assert.equal(old.version, 1);
assert.equal(old.digest, sha(original));
report.snapshot = {
  version: 1,
  digest: old.digest,
  linkSource: 'human acceptance preparation, not Agent generated'
};
for (const [name, input] of [
  ['missingWriteBaseline', { documentId }],
  ['staleWrite', { documentId, baseVersion: 1, baseDigest: old.digest }],
  [
    'wrongSegment',
    {
      documentId,
      baseVersion: 4,
      baseDigest: head.digest,
      commands: [
        { type: 'setTextSegment', blockId: 'p2', segmentIndex: 2, text: 'must never persist' }
      ]
    }
  ],
  [
    'crossPictureReplacement',
    {
      documentId,
      baseVersion: 4,
      baseDigest: head.digest,
      commands: [{ type: 'setTextBody', blockId: 'p2', text: 'must not erase the picture' }]
    }
  ],
  [
    'atomicRejectedBatch',
    {
      documentId,
      baseVersion: 4,
      baseDigest: head.digest,
      commands: [
        { type: 'setTextSegment', blockId: 'p2', segmentIndex: 1, text: 'must never persist' },
        { type: 'setRunStyle', blockId: 'p2', match: 'invalid field', bold: true }
      ]
    }
  ]
]) {
  const response = await http('POST', tool('transact'), {
    input: {
      commands: [
        { type: 'setTextSegment', blockId: 'p2', segmentIndex: 1, text: 'must never persist' }
      ],
      ...input
    }
  });
  assert.ok(response.status >= 400 && response.status < 500, `${name}: ${response.status}`);
  report.rejections[name] = { status: response.status, body: await response.json() };
}
const registration = await http(
  'POST',
  '/api/v1/auth/register',
  {
    email: `word-inline-other-${marker}@example.test`,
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
    tool('transact'),
    {
      input: {
        documentId,
        baseVersion: 4,
        baseDigest: head.digest,
        commands: [
          { type: 'setTextSegment', blockId: 'p2', segmentIndex: 1, text: 'must never persist' }
        ]
      }
    },
    cookie
  );
  assert.ok([401, 403, 404].includes(response.status));
  report.rejections[name] = { status: response.status };
}
const after = await office('inspect', { documentId });
assert.equal(after.version, 4);
assert.equal(after.digest, head.digest);
report.rejectionsLeaveOriginalUnchanged = true;
await writeFile(resolve(evidence, 'word-inline-result.json'), JSON.stringify(report, null, 2));
console.log(
  JSON.stringify({
    documentId,
    versions: report.revisions.length,
    digest: head.digest,
    imageDigest,
    realAgentCalls: calls.length,
    rejections: report.rejections
  })
);

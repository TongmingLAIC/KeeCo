import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { newEntityId } from '@keeco/ids';
import { bounds, objectBody } from '@keeco/plugins/whiteboard';
import { renderWhiteboardPng } from '@keeco/plugins/whiteboard/host/render';
import { parseWhiteboardPublication } from '../packages/plugins/src/modules/whiteboard/host/material.js';

it('renders the original whitelisted shapes and rejects external images and excessive dimensions', async () => {
  const objects = ['text', 'stroke', 'rect', 'ellipse', 'diamond', 'arrow', 'sticky', 'frame'].map(
    (kind, index) => ({
      ...objectBody.parse({
        kind,
        x: index * 120,
        y: 0,
        width: 100,
        height: 100,
        text: '原图',
        points:
          kind === 'stroke'
            ? [
                [0, 0, 0.5],
                [100, 100, 0.5]
              ]
            : []
      }),
      id: newEntityId(),
      version: 1
    })
  );
  const png = await renderWhiteboardPng(objects);
  expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  await expect(
    renderWhiteboardPng([
      { ...objects[0]!, kind: 'image', image: 'https://example.invalid/private.png' }
    ])
  ).rejects.toThrow();
  await expect(renderWhiteboardPng([{ ...objects[0]!, width: 1_000_000 }])).rejects.toThrow();
});
it('preserves embedded raster pixels and bounds the trusted SVG raster dimensions', async () => {
  const image = createCanvas(2, 2),
    paint = image.getContext('2d');
  paint.fillStyle = '#ff0000';
  paint.fillRect(0, 0, 2, 2);
  const object = {
    ...objectBody.parse({
      kind: 'image',
      x: 0,
      y: 0,
      width: 80,
      height: 80,
      image: `data:image/png;base64,${(await image.encode('png')).toString('base64')}`
    }),
    id: newEntityId(),
    version: 1
  };
  const rendered = await loadImage(await renderWhiteboardPng([object]));
  const canvas = createCanvas(rendered.width, rendered.height),
    context = canvas.getContext('2d');
  context.drawImage(rendered, 0, 0);
  const pixel = context.getImageData(
    Math.floor(rendered.width / 2),
    Math.floor(rendered.height / 2),
    1,
    1
  ).data;
  expect([...pixel]).toEqual([255, 0, 0, 255]);
  const wide = await loadImage(
    await renderWhiteboardPng([
      { ...object, kind: 'rect', image: undefined, width: 18000, height: 10 } as never
    ])
  );
  expect(wide.width).toBeLessThanOrEqual(4096);
});
it('rejects aggregate embedded-image expansion before decoding any image', async () => {
  const header = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(header);
  header.write('IHDR', 12);
  header.writeUInt32BE(3000, 16);
  header.writeUInt32BE(3000, 20);
  const objects = [0, 1].map((index) => ({
    ...objectBody.parse({
      kind: 'image',
      x: index * 100,
      y: 0,
      width: 80,
      height: 80,
      image: `data:image/png;base64,${header.toString('base64')}`
    }),
    id: newEntityId(),
    version: 1
  }));
  await expect(renderWhiteboardPng(objects)).rejects.toThrow('总量');
});
it('accepts only the exact canonical trusted source namespace with paired Session scope', () => {
  const owner = newEntityId(),
    board = newEntityId(),
    creator = newEntityId(),
    publication = newEntityId();
  const key = `whiteboard-image-v1:${owner}:${board}:2:none:none:${'a'.repeat(64)}:${creator}:${publication}`;
  expect(parseWhiteboardPublication(key)).toMatchObject({
    ownerId: owner,
    boardId: board,
    version: 2,
    creatorId: creator
  });
  expect(
    parseWhiteboardPublication(
      key.replace('whiteboard-image-v1', 'whiteboard-image-v2').replace(publication, 'snapshot')
    )
  ).toMatchObject({ boardId: board });
  expect(() =>
    parseWhiteboardPublication(key.replace('whiteboard-image-v1', 'whiteboard-image-v2'))
  ).toThrow();
  expect(parseWhiteboardPublication('document-host:ordinary')).toBeNull();
  for (const invalid of [
    key.replace(':2:', ':02:'),
    key + ':extra',
    key.replace(':none:none:', `:${newEntityId()}:none:`),
    key.replace(owner, owner.toUpperCase())
  ])
    expect(() => parseWhiteboardPublication(invalid)).toThrow();
});

it('preserves image aspect, ordered overlaps and arrow references across raster layers', async () => {
  const image = createCanvas(2, 1),
    paint = image.getContext('2d');
  paint.fillStyle = '#ff0000';
  paint.fillRect(0, 0, 2, 1);
  const shape = (body: object) => ({ ...objectBody.parse(body), id: newEntityId(), version: 1 });
  const behind = shape({
    kind: 'rect',
    x: 0,
    y: 0,
    width: 80,
    height: 80,
    fill: '#0000ff',
    stroke: 'none'
  });
  const raster = shape({
    kind: 'image',
    x: 0,
    y: 0,
    width: 80,
    height: 80,
    image: `data:image/png;base64,${(await image.encode('png')).toString('base64')}`
  });
  const front = shape({
    kind: 'rect',
    x: 30,
    y: 30,
    width: 20,
    height: 20,
    fill: '#00ff00',
    stroke: 'none'
  });
  const endpoint = shape({
    kind: 'rect',
    x: 160,
    y: 30,
    width: 20,
    height: 20,
    fill: '#0000ff',
    stroke: 'none'
  });
  const arrow = shape({
    kind: 'arrow',
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    from: behind.id,
    to: endpoint.id,
    stroke: '#000000',
    lineWidth: 4
  });
  const objects = [behind, raster, front, endpoint, arrow],
    box = bounds(objects);
  const rendered = await loadImage(await renderWhiteboardPng(objects));
  const canvas = createCanvas(rendered.width, rendered.height),
    context = canvas.getContext('2d');
  context.drawImage(rendered, 0, 0);
  const pixel = (x: number, y: number) => [
    ...context.getImageData(Math.floor((x - box.x) * 2), Math.floor((y - box.y) * 2), 1, 1).data
  ];
  expect(pixel(10, 10)).toEqual([0, 0, 255, 255]); // letterbox retains background
  expect(pixel(10, 30)).toEqual([255, 0, 0, 255]);
  expect(pixel(40, 35)).toEqual([0, 255, 0, 255]);
  expect(pixel(100, 40)).toEqual([0, 0, 0, 255]); // bound endpoints, not fallback coordinates
});
it('renders representative Chinese glyphs as content rather than the missing-glyph box', async () => {
  const object = {
    ...objectBody.parse({
      kind: 'text',
      x: 0,
      y: 0,
      width: 180,
      height: 70,
      text: '中图',
      fontSize: 30
    }),
    id: newEntityId(),
    version: 1
  };
  const actual = await renderWhiteboardPng([object]);
  const missing = await renderWhiteboardPng([{ ...object, text: '中\u0378' }]);
  expect(actual).not.toEqual(missing);
});

it('refuses CJK publication when the actual native font inventory is empty and retains ordinary shapes', async () => {
  const renderer = import.meta.resolve('@keeco/plugins/whiteboard/host/render');
  const script = `import { GlobalFonts } from '@napi-rs/canvas';
    import { renderWhiteboardPng } from ${JSON.stringify(renderer)};
    import { objectBody } from '@keeco/plugins/whiteboard';
    import { newEntityId } from '@keeco/ids';
    GlobalFonts.removeAll();
    if (GlobalFonts.families.length) throw new Error('Font isolation failed');
    const object = { ...objectBody.parse({ kind: 'text', x: 0, y: 0, width: 180, height: 80, text: '中文图片：，。！？' }), id: newEntityId(), version: 1 };
    try { await renderWhiteboardPng([object]); throw new Error('Published missing glyphs'); }
    catch (error) { if (error.statusCode !== 503 || !error.message.includes('字体')) throw error; }
    if (!(await renderWhiteboardPng([{ ...object, kind: 'rect', text: '' }])).length) throw new Error('Ordinary shape failed');
    console.log('missing-font refusal and ordinary shape passed');`;
  const result = await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '-e', script],
    { env: { ...process.env, DISABLE_SYSTEM_FONTS_LOAD: '1' } }
  );
  expect(result.stdout).toContain('missing-font refusal and ordinary shape passed');
});

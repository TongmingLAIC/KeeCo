import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { MOBILE_UI_PRUNED, pruneMobileUi } from '../apps/mobile/scripts/mobile-ui-prune.mjs';

let outDir: string;

async function write(path: string, content = 'x'): Promise<void> {
  const target = join(outDir, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}

beforeEach(async () => {
  outDir = await mkdtemp(join(tmpdir(), 'keeco-mobile-ui-prune-'));
  await write('index.html', '<script src="/assets/index.js"></script>');
  await write('assets/index.js', 'fetch("/collaboration/keeco-ai-avatar.svg")');
  await write('assets/admin.css', "src: url('/fonts/noto-sans-sc/NotoSansSC.woff2')");
  await write('collaboration/keeco-ai-avatar.svg');
  await write('desktop/application-icons.png');
  await write('desktop/application-icons-transparent.png');
  await write('collaboration/home-scene-background.png');
  await write('keeco-round.png');
  await write('fonts/noto-sans-sc/NotoSansSC.woff2');
  await write('fonts/noto-sans-sc/OFL.txt');
});

afterEach(async () => {
  await rm(outDir, { recursive: true, force: true });
});

it('removes the pruned public copies, their emptied directories, and nothing else', () => {
  pruneMobileUi(outDir);

  for (const { path } of MOBILE_UI_PRUNED) expect(existsSync(join(outDir, path))).toBe(false);
  expect(existsSync(join(outDir, 'desktop'))).toBe(false);
  expect(existsSync(join(outDir, 'fonts'))).toBe(false);
  expect(existsSync(join(outDir, 'collaboration/keeco-ai-avatar.svg'))).toBe(true);
  expect(existsSync(join(outDir, 'assets/index.js'))).toBe(true);
  expect(existsSync(join(outDir, 'index.html'))).toBe(true);
});

it('refuses a build whose output still names a pruned file', async () => {
  await write('assets/home.js', 'new Image().src = "/collaboration/home-scene-background.png"');

  expect(() => pruneMobileUi(outDir)).toThrow(
    /collaboration\/home-scene-background\.png is referenced by .*home\.js/u
  );
});

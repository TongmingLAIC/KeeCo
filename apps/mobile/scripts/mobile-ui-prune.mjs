import { existsSync, readdirSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const UNREFERENCED = 'no client source references it';

/** Copies of repository `public/` files that the mobile shell never requests. */
export const MOBILE_UI_PRUNED = [
  { path: 'desktop/application-icons.png', reason: UNREFERENCED },
  { path: 'desktop/application-icons-transparent.png', reason: UNREFERENCED },
  { path: 'collaboration/collaboration-scene-background.png', reason: UNREFERENCED },
  { path: 'collaboration/home-scene-background.png', reason: UNREFERENCED },
  { path: 'collaboration/collaboration-signature.svg', reason: UNREFERENCED },
  { path: 'collaboration/signature-art.svg', reason: UNREFERENCED },
  { path: 'collaboration/theme-flow.svg', reason: UNREFERENCED },
  { path: 'keeco-large.png', reason: UNREFERENCED },
  { path: 'keeco-round.png', reason: UNREFERENCED },
  {
    path: 'fonts/noto-sans-sc',
    reason:
      'admin console font: the mobile host never opens the management surface, and its @font-face family falls back to sans-serif',
    namedByAdminStyles: true
  }
];

const TEXT_ASSET = /\.(?:html|js|css|json|webmanifest)$/u;

function* textAssets(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* textAssets(path);
    else if (TEXT_ASSET.test(entry.name)) yield path;
  }
}

/**
 * Removes MOBILE_UI_PRUNED from a built mobile UI and throws when an entry
 * survives or when the remaining output still names one, which would ship a
 * broken reference.
 */
export function pruneMobileUi(outDir) {
  for (const { path } of MOBILE_UI_PRUNED) {
    const target = join(outDir, path);
    rmSync(target, { recursive: true, force: true });
    const parent = dirname(target);
    if (parent !== outDir && existsSync(parent) && readdirSync(parent).length === 0) {
      rmdirSync(parent);
    }
  }

  const problems = MOBILE_UI_PRUNED.filter(({ path }) => existsSync(join(outDir, path))).map(
    ({ path }) => `${path} is still present`
  );
  const guarded = MOBILE_UI_PRUNED.filter((entry) => !entry.namedByAdminStyles);
  for (const file of textAssets(outDir)) {
    const text = readFileSync(file, 'utf8');
    for (const { path } of guarded) {
      if (text.includes(path)) problems.push(`${path} is referenced by ${file}`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`mobile UI prune FAILED:\n${problems.map((line) => `  - ${line}`).join('\n')}`);
  }
}

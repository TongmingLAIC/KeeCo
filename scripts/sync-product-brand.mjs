import { copyFileSync, existsSync, readFileSync } from 'node:fs';

// Installers, startup HTML and independently packaged plugins need stable paths outside Vite.
const copies = [
  ['src/client/shared/assets/logo.svg', 'public/logo.svg'],
  ['src/client/shared/assets/logo-light.svg', 'public/logo-dark.svg'],
  ['src/client/shared/assets/keeco-logo.png', 'public/keeco-large.png'],
  ['public/keeco.png', 'public/logo-mark.png'],
  ...['feishu', 'dingtalk', 'wecom', 'wechat', 'telegram'].map((provider) => [
    `src/client/shared/assets/logos/communications/${provider}.svg`,
    `packages/plugins/src/modules/${provider}/icon.svg`
  ])
];

export function syncProductBrand({ check = true } = {}) {
  const stale = [];
  for (const [source, target] of copies) {
    const original = new URL('../' + source, import.meta.url);
    const copy = new URL('../' + target, import.meta.url);
    if (existsSync(copy) && readFileSync(original).equals(readFileSync(copy))) continue;
    if (check) stale.push(target);
    else copyFileSync(original, copy);
  }
  return stale;
}

if (import.meta.main) syncProductBrand({ check: false });

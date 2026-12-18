export { default as wordmarkUrl } from './assets/logo.svg';
export { default as wordmarkLightUrl } from './assets/logo-light.svg';
export { default as markUrl } from './assets/logo-mark.svg';
export { default as inlineMarkUrl } from './assets/logo-mark.svg?inline';

export { default as logoMarkUrl } from './assets/logo-mark.png';
export { default as brandLogoUrl } from './assets/keeco-logo.png';
export { default as brandLogoLightUrl } from './assets/keeco-logo-dark.png';

export const publicWordmarkUrl = '/logo.svg';
export const publicWordmarkLightUrl = '/logo-dark.svg';
// The loading mask uses the full 512-unit artboard, while navigation uses the cropped mark.
export const inlineLoadingMarkUrl = new URL('../../../public/logo-mark.svg?inline', import.meta.url)
  .href;

import { officePlatform } from './platform.js';
export const validateImage: import('./platform.js').OfficePlatform['validateImage'] = (bytes) =>
  officePlatform().validateImage(bytes);

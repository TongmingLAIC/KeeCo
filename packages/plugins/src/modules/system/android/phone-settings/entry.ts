export { createMobilePlugin } from './mobile.js';
import { createMobilePlugin } from './mobile.js';
import { hostedPlugin } from '@keeco/plugin-metadata/host';
export default hostedPlugin('@keeco/plugins/android-phone-settings', createMobilePlugin);

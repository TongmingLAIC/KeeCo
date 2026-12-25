import { deviceExecutionOwner } from './identity.js';
import { mobileHostPlugin } from '@keeco/plugin-metadata/host';
export const createMobilePlugin = mobileHostPlugin(deviceExecutionOwner);

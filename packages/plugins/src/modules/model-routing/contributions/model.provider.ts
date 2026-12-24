import type { ModelProvider } from '../../../composition/slots/model.provider.js';
import {
  modelRoutingRegistration,
  modelRoutingInstalled
} from '../capabilities/model.registration.js';
import { modelToolContributions } from '../tools.js';
import bundle from './personal.bundle.js';
const value: ModelProvider = {
  packageKey: bundle.value.packageKey,
  installed: modelRoutingInstalled,
  register: modelRoutingRegistration,
  tools: modelToolContributions
};
export default { order: 0, value };

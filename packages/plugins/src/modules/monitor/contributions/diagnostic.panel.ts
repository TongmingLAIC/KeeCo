import type { DiagnosticPanel } from '../../../composition/slots/diagnostic.panel.js';
import { monitorPackage } from '../public.js';

export default { order: 0, value: { packageKey: monitorPackage } satisfies DiagnosticPanel };

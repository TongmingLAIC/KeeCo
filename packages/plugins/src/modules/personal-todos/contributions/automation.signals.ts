import { todoAutomationSignals } from '../automation-signals.js';
import type { SignalProvider } from '../../../composition/slots/automation.signals.js';
export default { order: 20, value: todoAutomationSignals satisfies SignalProvider };

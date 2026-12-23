import type { SessionActivity } from '@keeco/shared/pluginUI/sessionPanels';
import {
  BrowserActivityIndicator,
  BrowserActivityProvider,
  BrowserActivityRow
} from '../session/BrowserActivityIndicator';
export default {
  value: {
    Indicator: BrowserActivityIndicator,
    Provider: BrowserActivityProvider,
    Row: BrowserActivityRow
  } satisfies SessionActivity
};

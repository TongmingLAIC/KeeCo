import { RouterProvider } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from './queryClient';
import '@keeco/components/basic/reset.css';
import '../admin/styles.css';
import './styles.css';
import { setClientApp } from '@keeco/shared/api/runtime';
import { AuthProvider } from '@keeco/components/advanced/auth/AuthProvider';
import { BrandingProvider } from '@keeco/shared/branding/provider';
import { initFrontendTelemetry, reportFrontendError } from '@keeco/shared/telemetry';
import { productMeasurements } from '@keeco/shared/telemetry/product';
import { enforceUserTimingBudget } from './userTimingBudget';
import { router } from './routes';
import { StartupScreen } from './StartupScreen';

setClientApp('app');
initFrontendTelemetry('app');
productMeasurements.beginVisit();
enforceUserTimingBudget(performance);
export { reportFrontendError };

export default function ClientApplication() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrandingProvider app="app">
        <AuthProvider startupFallback={<StartupScreen />}>
          <RouterProvider router={router} />
        </AuthProvider>
      </BrandingProvider>
    </QueryClientProvider>
  );
}

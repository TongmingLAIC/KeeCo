import { integrationConfirmation } from './EnterpriseIntegrationLayout';
import './modelResourceConfirmation.css';

export const modelResourceConfirmation = {
  ...integrationConfirmation,
  cancelButtonProps: { color: 'primary', variant: 'outlined' } as const,
  className: integrationConfirmation.className + ' model-resource-confirm'
};

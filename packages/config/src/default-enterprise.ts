import { z } from 'zod';

export const defaultEnterpriseNameSchema = z
  .string()
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+$/u)
  .trim()
  .min(1)
  .max(80);

import { z } from 'zod';

/** A stored notification as the operating system shows it. The record itself stays in KeeCo. */
export const systemNotification = z.strictObject({
  id: z.string().min(1).max(64),
  title: z.string().trim().min(1).max(200),
  body: z.string().max(1000),
  /** The page of this application that a click opens. */
  route: z
    .string()
    .max(2000)
    .regex(/^\/(?!\/)/)
    .optional()
});
export type SystemNotification = z.infer<typeof systemNotification>;

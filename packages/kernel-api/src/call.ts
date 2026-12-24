import type { Principal } from '@keeco/contracts';

declare const issued: unique symbol;

/**
 * The kernel issues one to every plugin entry point: a tool, a route, a job or an inbound message.
 * A plugin passes it back unchanged. It is refused once the entry point has settled, and refused
 * for any other installation.
 */
export interface Call {
  readonly [issued]: true;
  readonly id: string;
  readonly principal: Principal;
  readonly origin: 'user' | 'agent' | 'job' | 'channel';
  /** Aborts when the caller cancels, the installation stops or the authorization is revoked. */
  readonly signal: AbortSignal;
}

export type Dispose = () => void;

export type Json = string | number | boolean | null | readonly Json[] | JsonObject;
export interface JsonObject {
  readonly [key: string]: Json;
}

export interface PageRequest {
  readonly cursor?: string;
  readonly limit?: number;
}
export interface Page<T> {
  readonly items: readonly T[];
  readonly next: string | null;
}

/** Every capability rejects with one of these codes for a reason the kernel owns. */
export type KernelErrorCode =
  | 'unavailable'
  | 'denied'
  | 'connection_required'
  | 'approval_required'
  | 'withdrawn'
  | 'budget_exceeded'
  /** The record changed since it was read. */
  | 'conflict'
  /** The effect may have happened. Read the target back before trying again. */
  | 'outcome_unknown';
export interface KernelError extends Error {
  readonly code: KernelErrorCode;
}

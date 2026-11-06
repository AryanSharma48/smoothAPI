export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

/**
 * Optional function that derives a cache key from a request.
 * Defaults to `url.toString()` when not provided.
 * Return `null` to opt this specific request out of deduplication.
 */
export type DeduplicationKeyFn = (
  url: string | URL,
  options?: RequestInit
) => string | null;

export interface DeduplicationConfig {
  /**
   * Custom function to compute the deduplication key.
   * Receives the same (url, options) passed to smoothFetch.
   * Defaults to the stringified URL (method-agnostic).
   */
  keyFn?: DeduplicationKeyFn;
}

export type PartitionBy = 'host' | 'host-and-path';

export type CircuitKeyFn = (
  url: string | URL,
  options?: RequestInit
) => string;

// Per-partition runtime entry stored in the state map.
export interface CircuitEntry {
  state: CircuitState;
  failureCount: number;
  lastFailureTime: number; // epoch ms, used to compute cooldown expiry
  consecutiveSuccesses: number; // consecutive successes in HALF_OPEN
  probeInFlight: boolean;       // whether a probe request is currently running in HALF_OPEN
  probeStartTime: number;       // epoch ms when probe was leased to prevent permanent lockup
  window: Uint8Array;           // circular buffer of outcomes: 0 = failure, 1 = success
  windowIndex: number;
  windowCount: number;
  windowFailures: number;
}

export interface BackoffConfig {
  baseDelay: number;  // ms, doubles each attempt before jitter
  maxDelay: number;   // ceiling on the pre-jitter exponential
  maxRetries: number;
  jitter?: 'full' | 'equal' | 'decorrelated' | 'none';
}

export interface CircuitBreakerConfig {
  failureThreshold?: number;     // consecutive failures to trip OPEN (default: 3)
  cooldownMs?: number;           // time in OPEN before probing with HALF_OPEN (default: 10_000)
  successThreshold?: number;     // consecutive successes in HALF_OPEN to close (default: 1)
  failureRateThreshold?: number; // 0.0 - 1.0 (e.g. 0.5 = 50% failures in sliding window)
  windowSize?: number;           // circular buffer size for failure rate calculation (default: 20)
  minRequestsInWindow?: number;  // min requests in window before failure rate triggers (default: 5)
  partitionBy?: PartitionBy;     // 'host' (default) or 'host-and-path'
  circuitKeyFn?: CircuitKeyFn;   // custom partition key extractor
}

export interface RetryContext {
  attempt: number;
  maxRetries: number;
  delayMs: number;
  error?: Error;
  status?: number;
  url: string;
  domain: string;
}

export interface CircuitStateChangeEvent {
  domain: string;
  from: CircuitState;
  to: CircuitState;
  failureCount: number;
  key?: string;
  failureRate?: number;
}

/**
 * Custom predicate function to determine if an attempt should be retried.
 * Receives either (response, undefined) on HTTP completion or (undefined, error) on network/catch errors.
 * Returning `true` triggers the backoff/retry loop; returning `false` bypasses retries immediately.
 */
export type ShouldRetryPredicate = (
  response?: Response,
  error?: unknown
) => boolean | Promise<boolean>;

export interface SuccessContext {
  url: string;
  domain: string;
  attempts: number;
  durationMs: number;
  status: number;
  response: Response;
}

export interface FailureContext {
  url: string;
  domain: string;
  attempts: number;
  durationMs: number;
  error?: unknown;
  status?: number;
  response?: Response;
  isCircuitOpen: boolean;
}

export interface KeyRotationEvent {
  fromIndex: number;
  fromLabel: string;
  toIndex: number;
  toLabel: string;
  status: number;
  cooldownMs: number;
  url: string;
  domain: string;
}

export interface ApiKeyPoolConfig {
  /**
   * List of direct API key strings or environment variable names
   * (if a string matches a populated env var in `process.env` or `env`, its value is resolved).
   */
  keys?: string[];
  /**
   * Explicit environment variable names to resolve from `process.env` (or `env`).
   */
  envNames?: string[];
  /**
   * Prefix to auto-discover environment variables (e.g. `'OPENAI_API_KEY_'`),
   * sorted in natural alphanumeric order (`_1`, `_2`, ..., `_10`).
   */
  envPrefix?: string;
  /**
   * Quarantine duration in ms when a key reaches its rate or quota limit
   * (default: 86_400_000 = 1 day / 24 hours).
   * Overridden by a positive integer `Retry-After` header on HTTP 429 responses.
   */
  cooldownMs?: number;
  /**
   * HTTP status codes that trigger key rotation (default: `[429, 402, 403]`).
   */
  rotateOnStatus?: number[];
  /**
   * Optional custom environment dictionary (defaults to `process.env`).
   */
  env?: Record<string, string | undefined>;
  /**
   * Optional hook invoked whenever an exhausted key rotates to the next healthy key.
   */
  onKeyRotate?: (event: KeyRotationEvent) => void | Promise<void>;
}

export type ApiKeyPoolInput = string | string[] | ApiKeyPoolConfig;

export type RequestSuccessContext = SuccessContext;
export type RequestFailureContext = FailureContext;

// T types the fallback payload so callers get inference at the use site.
export interface SmoothFetchConfig<T = unknown> {
  backoff?: Partial<BackoffConfig>;
  circuitBreaker?: Partial<CircuitBreakerConfig>;
  fallback?: T;    // returned immediately on an OPEN circuit, no network IO
  retryOn?: number[]; // defaults applied in index.ts
  fallbackOnNonRetryable?: boolean;
  onNonRetryableError?: (status: number, message: string) => void;
  /**
   * Optional custom predicate to determine whether an attempt should be retried.
   * If provided, evaluated alongside or in place of retryOn status checks.
   * Return true to retry, or false to bypass retries immediately.
   */
  shouldRetry?: ShouldRetryPredicate;
  /**
   * When set, enables request deduplication.
   * Pass an empty object `{}` to activate with the default key function.
   */
  deduplication?: DeduplicationConfig;
  /**
   * Maximum duration in milliseconds before a request attempt is aborted.
   * Applied per-attempt. If aborted, the request is considered a failure and may be retried.
   * Must be a positive finite number.
   */
  timeoutMs?: number;
  /**
   * Multi-key / multi-environment API key pool with automatic failover on rate/quota limits
   * (`429`, `402`, `403`) and automatic `Authorization: Bearer <key>` header injection.
   * Accepts an env prefix string (e.g. `'OPENAI_KEY_'`), an array of env names/keys
   * (e.g. `['OPENAI_KEY_1', 'OPENAI_KEY_2']`), or a full `ApiKeyPoolConfig` object.
   */
  apiKeys?: ApiKeyPoolInput;
  onRetry?: (context: RetryContext) => void | Promise<void>;
  onCircuitStateChange?: (event: CircuitStateChangeEvent) => void | Promise<void>;
  onKeyRotate?: (event: KeyRotationEvent) => void | Promise<void>;
  onSuccess?: (context: SuccessContext) => void | Promise<void>;
  onFailure?: (context: FailureContext) => void | Promise<void>;
}

/** @deprecated use SmoothFetchConfig instead */
export type ResilientFetchConfig<T = unknown> = SmoothFetchConfig<T>;

// Thrown when the circuit is OPEN and no fallback is configured.
export class CircuitOpenError extends Error {
  readonly domain: string;

  constructor(domain: string) {
    super(`Circuit breaker is OPEN for domain: ${domain}`);
    this.name = 'CircuitOpenError';
    this.domain = domain;
    // Fixes instanceof checks when output is downleveled past ES2022.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

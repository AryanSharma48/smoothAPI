import { CircuitBreakerState } from "./state.js";
import { calculateBackoff, sleep } from "./utils/backoff.js";
import {
  CircuitOpenError,
  SmoothFetchConfig,
  ShouldRetryPredicate,
  CircuitBreakerConfig,
} from "./types.js";
import { RequestDeduplicator } from "./dedup.js";
import { ApiKeyPool, injectBearerHeader } from "./keyPool.js";

export * from "./types.js";
export type { ShouldRetryPredicate } from "./types.js";
export { CircuitBreakerState } from "./state.js";
export { ApiKeyPool } from "./keyPool.js";

const BACKOFF_DEFAULTS = {
  baseDelay: 100,
  maxDelay: 30_000,
  maxRetries: 3,
};

const DEFAULT_RETRY_ON = [429, 500, 502, 503, 504];

function safeInvoke<T>(fn: ((arg: T) => void | Promise<void>) | undefined, arg: T): void {
  if (!fn) return;
  try {
    const result = fn(arg);
    if (result && typeof (result as any).catch === 'function') {
      (result as any).catch((err: unknown) => {
        console.error('[smoothAPI] Error in lifecycle hook:', err);
      });
    }
  } catch (err) {
    console.error('[smoothAPI] Error in lifecycle hook:', err);
  }
}

async function evaluateShouldRetry(
  predicate: ShouldRetryPredicate | undefined,
  response?: Response,
  error?: unknown,
  fallback: boolean = false
): Promise<boolean> {
  if (!predicate) return fallback;
  try {
    let clonedResponse: Response | undefined;
    if (response) {
      try {
        clonedResponse = typeof response.clone === 'function' ? response.clone() : response;
      } catch {
        clonedResponse = response;
      }
    }
    const result = await predicate(clonedResponse, error);
    return Boolean(result);
  } catch (err) {
    console.error('[smoothAPI] Error in shouldRetry predicate:', err);
    return fallback;
  }
}

function getCircuitKey(
  url: string | URL,
  parsedUrl: URL,
  options?: RequestInit,
  cbConfig?: Partial<CircuitBreakerConfig>
): string {
  if (cbConfig?.circuitKeyFn) {
    return cbConfig.circuitKeyFn(url, options);
  }
  if (cbConfig?.partitionBy === 'host-and-path') {
    return `${parsedUrl.hostname}${parsedUrl.pathname}`;
  }
  return parsedUrl.hostname;
}

export function createSmoothFetch<T>(globalConfig: SmoothFetchConfig<T> = {}) {
  const backoffConfig = {
    baseDelay: globalConfig.backoff?.baseDelay ?? BACKOFF_DEFAULTS.baseDelay,
    maxDelay: globalConfig.backoff?.maxDelay ?? BACKOFF_DEFAULTS.maxDelay,
    maxRetries: globalConfig.backoff?.maxRetries ?? BACKOFF_DEFAULTS.maxRetries,
    jitter: globalConfig.backoff?.jitter,
  };
  const retryOn = globalConfig.retryOn ?? DEFAULT_RETRY_ON;
  const breaker = new CircuitBreakerState(
    globalConfig.circuitBreaker,
    globalConfig.onCircuitStateChange 
      ? (event) => safeInvoke(globalConfig.onCircuitStateChange, event)
      : undefined
  );
  const deduplicator = globalConfig.deduplication
    ? new RequestDeduplicator(globalConfig.deduplication.keyFn)
    : null;
  const keyPool = globalConfig.apiKeys
    ? new ApiKeyPool(globalConfig.apiKeys)
    : null;

  return async function smoothFetch(
    url: string | URL,
    options?: RequestInit
  ): Promise<Response | T> {
    const startTime = Date.now();
    const urlStr = url.toString();
    // Fallback to local origin to support relative paths
    const origin = typeof window !== 'undefined' && window.location ? window.location.origin : 'http://localhost';
    const parsedUrl = new URL(urlStr, origin);
    const domain = parsedUrl.hostname;
    const circuitKey = getCircuitKey(url, parsedUrl, options, globalConfig.circuitBreaker);

    // Block before any network IO if the circuit is OPEN.
    if (!breaker.canRequest(circuitKey)) {
      if (globalConfig.onFailure) {
        safeInvoke(globalConfig.onFailure, {
          url: urlStr,
          domain,
          attempts: 0,
          durationMs: Date.now() - startTime,
          error: new CircuitOpenError(circuitKey),
          isCircuitOpen: true,
        });
      }
      if (globalConfig.fallback !== undefined) {
        return globalConfig.fallback as T;
      }
      throw new CircuitOpenError(circuitKey);
    }

    // The core fetch-with-retry logic extracted into a thunk so the
    // deduplicator can decide whether to run it or share an existing Promise.
    const executeRequest = (): Promise<Response | T> => {
      let lastError: unknown;

      const run = async (): Promise<Response | T> => {
        let prevDelay: number | undefined;
        let attemptCount = 0;
        let keyRotationsUsed = 0;
        const maxKeyRotations = keyPool ? Math.max(0, keyPool.size - 1) : 0;

        for (let attempt = 0; attempt <= backoffConfig.maxRetries; attempt++) {
          attemptCount = attempt + 1;
          // Pre-flight abort check
          if (options?.signal?.aborted) {
            breaker.releaseProbe(circuitKey);
            const abortErr = options.signal.reason || new DOMException("The operation was aborted.", "AbortError");
            if (globalConfig.onFailure) {
              safeInvoke(globalConfig.onFailure, {
                url: urlStr,
                domain,
                attempts: attemptCount - 1,
                durationMs: Date.now() - startTime,
                error: abortErr,
                isCircuitOpen: false,
              });
            }
            throw abortErr;
          }

          let timeoutId: ReturnType<typeof setTimeout> | undefined;
          let currentOptions = options;
          let controller: AbortController | undefined;
          let abortListener: (() => void) | undefined;

          if (
            typeof globalConfig.timeoutMs === 'number' &&
            Number.isFinite(globalConfig.timeoutMs) &&
            globalConfig.timeoutMs > 0
          ) {
            controller = new AbortController();
            if (options?.signal) {
              const userSignal = options.signal;
              abortListener = () => controller?.abort(userSignal.reason);
              userSignal.addEventListener('abort', abortListener);
              if (userSignal.aborted) {
                controller.abort(userSignal.reason);
              }
            }
            currentOptions = { ...options, signal: controller.signal };
            timeoutId = setTimeout(() => controller?.abort(new Error('Request Timeout')), globalConfig.timeoutMs);
          }

          const activeKey = keyPool ? keyPool.acquireKey() : null;
          if (activeKey) {
            currentOptions = injectBearerHeader(currentOptions, activeKey.value);
          }

          try {
            const response = await fetch(url, currentOptions);

            if (keyPool && activeKey && keyPool.shouldRotateOnStatus(response.status)) {
              const { nextKey, event } = keyPool.quarantineAndRotate(
                activeKey.index,
                response.status,
                response.headers.get('Retry-After'),
                urlStr,
                domain
              );
              if (event) {
                safeInvoke(keyPool.onKeyRotate, event);
                safeInvoke(globalConfig.onKeyRotate, event);
              }
              if (nextKey && keyRotationsUsed < maxKeyRotations) {
                keyRotationsUsed++;
                attempt--;
                continue;
              }
            }

            const defaultRetryable = retryOn.includes(response.status);
            const isRetryable = globalConfig.shouldRetry
              ? await evaluateShouldRetry(globalConfig.shouldRetry, response, undefined, defaultRetryable)
              : defaultRetryable;

            // fetch() resolves for any HTTP status. Retryable codes or custom predicates need to be
            // treated as failures manually.
            if (isRetryable) {
              breaker.recordFailure(circuitKey);

              if (attempt < backoffConfig.maxRetries) {
                let delayMs = calculateBackoff(attempt, backoffConfig, prevDelay);
                if (response.status === 429) {
                  const retryAfter = response.headers.get('Retry-After');
                  if (retryAfter) {
                    const trimmed = retryAfter.trim();
                    if (/^\d+$/.test(trimmed)) {
                      const parsed = Number(trimmed);
                      if (Number.isSafeInteger(parsed) && parsed >= 0) {
                        delayMs = parsed * 1000;
                      }
                    }
                  }
                }
                prevDelay = delayMs;

                if (globalConfig.onRetry) {
                  safeInvoke(globalConfig.onRetry, {
                    attempt: attempt + 1,
                    maxRetries: backoffConfig.maxRetries,
                    delayMs,
                    status: response.status,
                    url: urlStr,
                    domain,
                  });
                }

                await sleep(delayMs, options?.signal);
                continue;
              }

              if (globalConfig.onFailure) {
                safeInvoke(globalConfig.onFailure, {
                  url: urlStr,
                  domain,
                  attempts: attemptCount,
                  durationMs: Date.now() - startTime,
                  status: response.status,
                  response,
                  error: new Error(`HTTP ${response.status}: Retries exhausted`),
                  isCircuitOpen: false,
                });
              }
              return response;
            }

            if (response.status >= 400 && globalConfig.fallbackOnNonRetryable) {
              const message = `Non-retryable HTTP error: ${response.status}${response.statusText ? ' ' + response.statusText : ''}`;
              if (globalConfig.onNonRetryableError) {
                globalConfig.onNonRetryableError(response.status, message);
              } else {
                console.error(message);
              }

              breaker.recordSuccess(circuitKey);

              if (globalConfig.onFailure) {
                safeInvoke(globalConfig.onFailure, {
                  url: urlStr,
                  domain,
                  attempts: attemptCount,
                  durationMs: Date.now() - startTime,
                  status: response.status,
                  response,
                  error: new Error(message),
                  isCircuitOpen: false,
                });
              }

              if (globalConfig.fallback !== undefined) {
                return globalConfig.fallback as T;
              }

              return new Response(
                JSON.stringify({
                  error: true,
                  status: response.status,
                  message,
                }),
                {
                  status: response.status,
                  statusText: response.statusText,
                  headers: { "Content-Type": "application/json" }
                }
              );
            }

            breaker.recordSuccess(circuitKey);

            if (response.status >= 400) {
              if (globalConfig.onFailure) {
                safeInvoke(globalConfig.onFailure, {
                  url: urlStr,
                  domain,
                  attempts: attemptCount,
                  durationMs: Date.now() - startTime,
                  status: response.status,
                  response,
                  error: new Error(`HTTP ${response.status}${response.statusText ? ' ' + response.statusText : ''}`),
                  isCircuitOpen: false,
                });
              }
            } else {
              if (globalConfig.onSuccess) {
                safeInvoke(globalConfig.onSuccess, {
                  url: urlStr,
                  domain,
                  attempts: attemptCount,
                  durationMs: Date.now() - startTime,
                  status: response.status,
                  response,
                });
              }
            }

            return response;
          } catch (err: any) {
            lastError = err;
            // If it's an AbortError but not from our internal timeout, don't retry.
            // (We know it's our timeout if controller is aborted and the user's signal isn't).
            const isInternalTimeout = controller?.signal?.aborted && !options?.signal?.aborted;
            if (err?.name === 'AbortError' && !isInternalTimeout) {
              breaker.releaseProbe(circuitKey);
              if (globalConfig.onFailure) {
                safeInvoke(globalConfig.onFailure, {
                  url: urlStr,
                  domain,
                  attempts: attemptCount,
                  durationMs: Date.now() - startTime,
                  error: err,
                  isCircuitOpen: false,
                });
              }
              throw err;
            }

            // Do not retry or record failure if the user explicitly aborted the request
            if (options?.signal?.aborted) {
              breaker.releaseProbe(circuitKey);
              if (globalConfig.onFailure) {
                safeInvoke(globalConfig.onFailure, {
                  url: urlStr,
                  domain,
                  attempts: attemptCount,
                  durationMs: Date.now() - startTime,
                  error: err,
                  isCircuitOpen: false,
                });
              }
              throw err;
            }

            if (globalConfig.shouldRetry) {
              const should = await evaluateShouldRetry(globalConfig.shouldRetry, undefined, err, true);
              if (!should) {
                breaker.recordFailure(circuitKey);
                if (globalConfig.onFailure) {
                  safeInvoke(globalConfig.onFailure, {
                    url: urlStr,
                    domain,
                    attempts: attemptCount,
                    durationMs: Date.now() - startTime,
                    error: err,
                    isCircuitOpen: false,
                  });
                }
                throw err;
              }
            }

            breaker.recordFailure(circuitKey);

            // Don't sleep after the final attempt
            if (attempt < backoffConfig.maxRetries) {
              const delayMs = calculateBackoff(attempt, backoffConfig, prevDelay);
              prevDelay = delayMs;
              if (globalConfig.onRetry) {
                safeInvoke(globalConfig.onRetry, {
                  attempt: attempt + 1,
                  maxRetries: backoffConfig.maxRetries,
                  delayMs,
                  error: err instanceof Error ? err : new Error(String(err)),
                  url: urlStr,
                  domain,
                });
              }
              await sleep(delayMs, options?.signal);
            }
          } finally {
            if (timeoutId) clearTimeout(timeoutId);
            if (abortListener && options?.signal) {
              options.signal.removeEventListener('abort', abortListener);
            }
          }
        }

        if (globalConfig.onFailure) {
          safeInvoke(globalConfig.onFailure, {
            url: urlStr,
            domain,
            attempts: attemptCount,
            durationMs: Date.now() - startTime,
            error: lastError,
            isCircuitOpen: false,
          });
        }
        throw lastError;
      };

      return run();
    };

    try {
      if (deduplicator) {
        return await deduplicator.execute(url, options, executeRequest);
      }
      return await executeRequest();
    } finally {
      breaker.releaseProbe(circuitKey);
    }
  };
}

/** @deprecated use createSmoothFetch instead */
export const createResilientFetch = (...args: Parameters<typeof createSmoothFetch>) => {
  if (typeof console !== "undefined" && console.warn) {
    console.warn(
      "[smoothAPI] createResilientFetch is deprecated; use createSmoothFetch instead.",
    );
  }
  return createSmoothFetch(...args);
};

from __future__ import annotations

import asyncio
import functools
import inspect
import json
import time
from typing import Any
from urllib.parse import urlparse

from .config import (
    ApiKeyConfig,
    BackoffConfig,
    CircuitBreakerConfig,
    CircuitKeyFn,
    CircuitState,
    CircuitStateChangeEvent,
    DeduplicationConfig,
    FailureContext,
    KeyRotationEvent,
    PartitionBy,
    RetryContext,
    SmoothConfig,
    SuccessContext,
)
from .dedup import RequestDeduplicator
from .key_pool import (
    ApiKeyPool,
    _active_api_key_var,
    can_accept_headers_kwarg,
    get_active_api_key,
    get_auth_headers,
    inject_bearer_kwargs,
)
from .state import CircuitBreakerState
from .utils import calculate_backoff, sleep_backoff

try:
    from requests.exceptions import HTTPError as RequestsHTTPError
except ImportError:
    RequestsHTTPError = None  # type: ignore[assignment,misc]

try:
    from httpx import HTTPStatusError as HttpxHTTPStatusError
except ImportError:
    HttpxHTTPStatusError = None  # type: ignore[assignment,misc]


def _safe_invoke(fn: Any, arg: Any) -> None:
    if fn is None:
        return
    try:
        res = fn(arg)
        if inspect.iscoroutine(res):
            try:
                loop = asyncio.get_running_loop()
                task = loop.create_task(res)
                def _handle_task_done(t: asyncio.Task) -> None:
                    if not t.cancelled() and t.exception():
                        import sys
                        sys.stderr.write(f"[smoothAPI] Error in async lifecycle hook: {t.exception()}\n")
                task.add_done_callback(_handle_task_done)
            except RuntimeError:
                asyncio.run(res)
    except Exception as ex:
        import sys
        sys.stderr.write(f"[smoothAPI] Error in lifecycle hook: {ex}\n")


def _extract_url(args: tuple, kwargs: dict, obj: Any = None) -> str:
    if "url" in kwargs and isinstance(kwargs["url"], str):
        return kwargs["url"]
    for arg in args:
        if isinstance(arg, str) and (arg.startswith(("http://", "https://")) or "/" in arg):
            return arg
    if args and isinstance(args[0], str):
        return args[0]
    if obj is not None:
        if hasattr(obj, "url") and getattr(obj, "url", None):
            return str(obj.url)
        if hasattr(obj, "response") and getattr(obj.response, "url", None):
            return str(obj.response.url)
        if hasattr(obj, "request") and getattr(obj.request, "url", None):
            return str(obj.request.url)
    return ""


def _resolve_circuit_key(
    domain: str,
    url: str,
    args: tuple,
    kwargs: dict,
    cb_config: CircuitBreakerConfig,
) -> str:
    if cb_config.circuit_key_fn is not None:
        return cb_config.circuit_key_fn(*args, **kwargs)
    if url:
        parsed = urlparse(url)
        if cb_config.partition_by == 'host-and-path' and parsed.netloc:
            return f"{parsed.netloc}{parsed.path}"
        if cb_config.partition_by == 'host' and parsed.netloc:
            return parsed.netloc
    return domain


def _get_status_code(err: Exception) -> int | None:
    if RequestsHTTPError is not None and isinstance(err, RequestsHTTPError):
        if err.response is not None:
            return err.response.status_code
    if HttpxHTTPStatusError is not None and isinstance(err, HttpxHTTPStatusError):
        if err.response is not None:
            return err.response.status_code
    return None


def _get_retry_after_from_response(resp: Any) -> float | None:
    if resp is not None and hasattr(resp, "headers") and resp.headers is not None:
        retry_after = resp.headers.get("Retry-After")
        if retry_after is not None:
            trimmed = str(retry_after).strip()
            if trimmed.isascii() and trimmed.isdigit():
                delay = int(trimmed)
                if delay >= 0:
                    return float(delay)
    return None


def _get_retry_after_delay(err: Exception) -> float | None:
    if hasattr(err, "response") and err.response is not None:
        return _get_retry_after_from_response(err.response)
    return None


class MockResponse:
    def __init__(self, status_code: int, content: dict, reason: str = ""):
        self.status_code = status_code
        self._content = content
        self.reason = reason
        self.reason_phrase = reason

    def json(self) -> dict:
        return self._content

    @property
    def text(self) -> str:
        return json.dumps(self._content)

    @property
    def ok(self) -> bool:
        return self.status_code < 400

    def raise_for_status(self) -> None:
        pass


def smooth_api(
    config: SmoothConfig | None = None,
    *,
    api_keys: ApiKeyConfig | list[str] | str | None = None,
    **config_kwargs: Any,
):
    if config is None:
        config = SmoothConfig(api_keys=api_keys, **config_kwargs)
    elif api_keys is not None and config.api_keys is None:
        config.api_keys = SmoothConfig(api_keys=api_keys).api_keys

    def decorator(fn):
        # One breaker per decorated function, shared across all calls to fn.
        breaker = CircuitBreakerState(config.circuit_breaker, config.on_circuit_state_change)

        # fn.__qualname__ is the default circuit domain key.
        domain = fn.__qualname__

        # One deduplicator per decorated function (None when feature is off).
        deduplicator = (
            RequestDeduplicator(config.deduplication.key_fn)
            if config.deduplication is not None
            else None
        )
        key_pool = ApiKeyPool(config.api_keys) if config.api_keys is not None else None
        accepts_headers = can_accept_headers_kwarg(fn) if key_pool is not None else False

        if inspect.iscoroutinefunction(fn):
            @functools.wraps(fn)
            async def wrapper(*args, **kwargs):
                start_time = time.perf_counter()
                url = _extract_url(args, kwargs)
                # Runtime fallback overrides the config-level fallback.
                fallback = kwargs.pop('fallback', config.fallback)
                key = _resolve_circuit_key(domain, url, args, kwargs, config.circuit_breaker)

                if not breaker.can_request(key):
                    if config.on_failure:
                        _safe_invoke(config.on_failure, FailureContext(
                            url=url,
                            domain=key,
                            attempts=0,
                            duration_ms=(time.perf_counter() - start_time) * 1000.0,
                            error=RuntimeError(f'Circuit breaker is OPEN for: {key}'),
                            is_circuit_open=True,
                        ))
                    if fallback is not None:
                        return fallback
                    raise RuntimeError(f'Circuit breaker is OPEN for: {key}')

                # Inner coroutine that contains the retry+breaker logic.
                # Extracted so the deduplicator can decide whether to run it
                # or attach to an already-running Future.
                async def _execute():
                    last_err: Exception | None = None
                    prev_delay: float | None = None
                    attempt_count = 0
                    attempt = 0
                    key_rotations_used = 0
                    max_key_rotations = max(0, key_pool.size - 1) if key_pool is not None else 0

                    while attempt <= config.backoff.max_retries:
                        attempt_count = attempt + 1
                        active_key = key_pool.acquire_key() if key_pool is not None else None
                        call_kwargs = (
                            inject_bearer_kwargs(kwargs, active_key.value, accepts_headers)
                            if active_key is not None
                            else kwargs
                        )
                        token = (
                            _active_api_key_var.set(active_key.value)
                            if active_key is not None
                            else None
                        )
                        try:
                            try:
                                if config.timeout_ms is not None:
                                    result = await asyncio.wait_for(
                                        fn(*args, **call_kwargs),
                                        timeout=config.timeout_ms / 1000.0,
                                    )
                                else:
                                    result = await fn(*args, **call_kwargs)
                            finally:
                                if token is not None:
                                    _active_api_key_var.reset(token)

                            status = getattr(result, "status_code", None)
                            res_url = url or _extract_url(args, kwargs, result)

                            if (
                                key_pool is not None
                                and active_key is not None
                                and key_pool.should_rotate_on_status(status)
                            ):
                                next_key, rot_event = key_pool.quarantine_and_rotate(
                                    active_key.index,
                                    int(status),  # type: ignore[arg-type]
                                    _get_retry_after_from_response(result),
                                    res_url,
                                    key,
                                )
                                if rot_event is not None:
                                    if config.api_keys and config.api_keys.on_key_rotate:
                                        _safe_invoke(config.api_keys.on_key_rotate, rot_event)
                                    if config.on_key_rotate:
                                        _safe_invoke(config.on_key_rotate, rot_event)
                                if next_key is not None and key_rotations_used < max_key_rotations:
                                    key_rotations_used += 1
                                    continue

                            if status is not None and status >= 400:
                                if config.on_failure:
                                    _safe_invoke(config.on_failure, FailureContext(
                                        url=res_url,
                                        domain=key,
                                        attempts=attempt_count,
                                        duration_ms=(time.perf_counter() - start_time) * 1000.0,
                                        status=status,
                                        response=result,
                                        error=RuntimeError(f"HTTP {status}"),
                                        is_circuit_open=False,
                                    ))
                            else:
                                if config.on_success:
                                    _safe_invoke(config.on_success, SuccessContext(
                                        url=res_url,
                                        domain=key,
                                        attempts=attempt_count,
                                        duration_ms=(time.perf_counter() - start_time) * 1000.0,
                                        status=status,
                                        response=result,
                                    ))

                            breaker.record_success(key)
                            return result
                        except asyncio.CancelledError as err:
                            breaker.record_failure(key)
                            if config.on_failure:
                                _safe_invoke(config.on_failure, FailureContext(
                                    url=url or _extract_url(args, kwargs, err),
                                    domain=key,
                                    attempts=attempt_count,
                                    duration_ms=(time.perf_counter() - start_time) * 1000.0,
                                    error=err,
                                    is_circuit_open=False,
                                ))
                            raise
                        except Exception as err:
                            status = _get_status_code(err)
                            err_url = url or _extract_url(args, kwargs, err)

                            if (
                                key_pool is not None
                                and active_key is not None
                                and key_pool.should_rotate_on_status(status)
                            ):
                                next_key, rot_event = key_pool.quarantine_and_rotate(
                                    active_key.index,
                                    int(status),  # type: ignore[arg-type]
                                    _get_retry_after_delay(err),
                                    err_url,
                                    key,
                                )
                                if rot_event is not None:
                                    if config.api_keys and config.api_keys.on_key_rotate:
                                        _safe_invoke(config.api_keys.on_key_rotate, rot_event)
                                    if config.on_key_rotate:
                                        _safe_invoke(config.on_key_rotate, rot_event)
                                if next_key is not None and key_rotations_used < max_key_rotations:
                                    key_rotations_used += 1
                                    continue

                            # Non-retryable HTTP errors (e.g. 400, 401, 404) bubble up immediately.
                            if status is not None and status not in config.retry_on:
                                if config.fallback_on_non_retryable:
                                    import sys
                                    reason = getattr(err.response, 'reason', getattr(err.response, 'reason_phrase', ''))
                                    message = f"Non-retryable HTTP error: {status} {reason}".strip()
                                    if config.on_non_retryable_error:
                                        config.on_non_retryable_error(status, message)
                                    else:
                                        sys.stderr.write(f"{message}\n")
                                    
                                    breaker.record_success(key)

                                    if config.on_failure:
                                        _safe_invoke(config.on_failure, FailureContext(
                                            url=err_url,
                                            domain=key,
                                            attempts=attempt_count,
                                            duration_ms=(time.perf_counter() - start_time) * 1000.0,
                                            status=status,
                                            response=getattr(err, 'response', None),
                                            error=err,
                                            is_circuit_open=False,
                                        ))

                                    if fallback is not None:
                                        return fallback
                                    return MockResponse(
                                        status_code=status,
                                        content={"error": True, "status": status, "message": message},
                                        reason=reason
                                    )
                                if config.on_failure:
                                    _safe_invoke(config.on_failure, FailureContext(
                                        url=err_url,
                                        domain=key,
                                        attempts=attempt_count,
                                        duration_ms=(time.perf_counter() - start_time) * 1000.0,
                                        status=status,
                                        response=getattr(err, 'response', None),
                                        error=err,
                                        is_circuit_open=False,
                                    ))
                                raise
                            breaker.record_failure(key)
                            last_err = err
                            if attempt < config.backoff.max_retries:
                                delay = calculate_backoff(attempt, config.backoff, prev_delay)
                                if status == 429:
                                    retry_after_delay = _get_retry_after_delay(err)
                                    if retry_after_delay is not None:
                                        delay = retry_after_delay
                                prev_delay = delay
                                if config.on_retry:
                                    ctx = RetryContext(
                                        attempt=attempt + 1,
                                        max_retries=config.backoff.max_retries,
                                        delay_ms=delay * 1000.0,
                                        status=status,
                                        error=err,
                                        url=err_url,
                                        domain=key,
                                    )
                                    _safe_invoke(config.on_retry, ctx)
                                await asyncio.sleep(delay)
                                attempt += 1
                                continue
                                
                            # If retries are exhausted and it's an HTTP error, return the response instead of raising
                            if status is not None and hasattr(err, 'response'):
                                if config.on_failure:
                                    _safe_invoke(config.on_failure, FailureContext(
                                        url=err_url,
                                        domain=key,
                                        attempts=attempt_count,
                                        duration_ms=(time.perf_counter() - start_time) * 1000.0,
                                        status=status,
                                        response=err.response,
                                        error=err,
                                        is_circuit_open=False,
                                    ))
                                return err.response
                            attempt += 1

                    if config.on_failure:
                        _safe_invoke(config.on_failure, FailureContext(
                            url=url or _extract_url(args, kwargs, last_err),
                            domain=key,
                            attempts=attempt_count,
                            duration_ms=(time.perf_counter() - start_time) * 1000.0,
                            error=last_err,
                            status=_get_status_code(last_err) if last_err else None,
                            is_circuit_open=False,
                        ))
                    raise last_err  # type: ignore[misc]

                try:
                    if deduplicator is not None:
                        return await deduplicator.execute(_execute, args, kwargs)
                    return await _execute()
                finally:
                    breaker.release_probe(key)

            wrapper.circuit_breaker = breaker
            wrapper.key_pool = key_pool
            return wrapper

        else:
            if deduplicator is not None:
                import warnings
                # Sync deduplication requires a thread-safe lock manager, which is currently unsupported
                warnings.warn("Synchronous deduplication is not supported. Deduplication will be ignored for this function.", UserWarning, stacklevel=2)
                
            if config.timeout_ms is not None:
                raise NotImplementedError("timeout_ms is not supported for synchronous decorators. Please use your HTTP client's native timeout support.")

            @functools.wraps(fn)
            def wrapper(*args, **kwargs):  # type: ignore[misc]
                start_time = time.perf_counter()
                url = _extract_url(args, kwargs)
                fallback = kwargs.pop('fallback', config.fallback)
                key = _resolve_circuit_key(domain, url, args, kwargs, config.circuit_breaker)

                if not breaker.can_request(key):
                    if config.on_failure:
                        _safe_invoke(config.on_failure, FailureContext(
                            url=url,
                            domain=key,
                            attempts=0,
                            duration_ms=(time.perf_counter() - start_time) * 1000.0,
                            error=RuntimeError(f'Circuit breaker is OPEN for: {key}'),
                            is_circuit_open=True,
                        ))
                    if fallback is not None:
                        return fallback
                    raise RuntimeError(f'Circuit breaker is OPEN for: {key}')

                last_err: Exception | None = None
                prev_delay: float | None = None
                attempt_count = 0
                attempt = 0
                key_rotations_used = 0
                max_key_rotations = max(0, key_pool.size - 1) if key_pool is not None else 0

                try:
                    while attempt <= config.backoff.max_retries:
                        attempt_count = attempt + 1
                        active_key = key_pool.acquire_key() if key_pool is not None else None
                        call_kwargs = (
                            inject_bearer_kwargs(kwargs, active_key.value, accepts_headers)
                            if active_key is not None
                            else kwargs
                        )
                        token = (
                            _active_api_key_var.set(active_key.value)
                            if active_key is not None
                            else None
                        )
                        try:
                            try:
                                result = fn(*args, **call_kwargs)
                            finally:
                                if token is not None:
                                    _active_api_key_var.reset(token)

                            status = getattr(result, "status_code", None)
                            res_url = url or _extract_url(args, kwargs, result)

                            if (
                                key_pool is not None
                                and active_key is not None
                                and key_pool.should_rotate_on_status(status)
                            ):
                                next_key, rot_event = key_pool.quarantine_and_rotate(
                                    active_key.index,
                                    int(status),  # type: ignore[arg-type]
                                    _get_retry_after_from_response(result),
                                    res_url,
                                    key,
                                )
                                if rot_event is not None:
                                    if config.api_keys and config.api_keys.on_key_rotate:
                                        _safe_invoke(config.api_keys.on_key_rotate, rot_event)
                                    if config.on_key_rotate:
                                        _safe_invoke(config.on_key_rotate, rot_event)
                                if next_key is not None and key_rotations_used < max_key_rotations:
                                    key_rotations_used += 1
                                    continue

                            if status is not None and status >= 400:
                                if config.on_failure:
                                    _safe_invoke(config.on_failure, FailureContext(
                                        url=res_url,
                                        domain=key,
                                        attempts=attempt_count,
                                        duration_ms=(time.perf_counter() - start_time) * 1000.0,
                                        status=status,
                                        response=result,
                                        error=RuntimeError(f"HTTP {status}"),
                                        is_circuit_open=False,
                                    ))
                            else:
                                if config.on_success:
                                    _safe_invoke(config.on_success, SuccessContext(
                                        url=res_url,
                                        domain=key,
                                        attempts=attempt_count,
                                        duration_ms=(time.perf_counter() - start_time) * 1000.0,
                                        status=status,
                                        response=result,
                                    ))

                            breaker.record_success(key)
                            return result
                        except Exception as err:
                            status = _get_status_code(err)
                            err_url = url or _extract_url(args, kwargs, err)

                            if (
                                key_pool is not None
                                and active_key is not None
                                and key_pool.should_rotate_on_status(status)
                            ):
                                next_key, rot_event = key_pool.quarantine_and_rotate(
                                    active_key.index,
                                    int(status),  # type: ignore[arg-type]
                                    _get_retry_after_delay(err),
                                    err_url,
                                    key,
                                )
                                if rot_event is not None:
                                    if config.api_keys and config.api_keys.on_key_rotate:
                                        _safe_invoke(config.api_keys.on_key_rotate, rot_event)
                                    if config.on_key_rotate:
                                        _safe_invoke(config.on_key_rotate, rot_event)
                                if next_key is not None and key_rotations_used < max_key_rotations:
                                    key_rotations_used += 1
                                    continue

                            if status is not None and status not in config.retry_on:
                                if config.fallback_on_non_retryable:
                                    import sys
                                    reason = getattr(err.response, 'reason', getattr(err.response, 'reason_phrase', ''))
                                    message = f"Non-retryable HTTP error: {status} {reason}".strip()
                                    if config.on_non_retryable_error:
                                        config.on_non_retryable_error(status, message)
                                    else:
                                        sys.stderr.write(f"{message}\n")
                                    
                                    breaker.record_success(key)

                                    if config.on_failure:
                                        _safe_invoke(config.on_failure, FailureContext(
                                            url=err_url,
                                            domain=key,
                                            attempts=attempt_count,
                                            duration_ms=(time.perf_counter() - start_time) * 1000.0,
                                            status=status,
                                            response=getattr(err, 'response', None),
                                            error=err,
                                            is_circuit_open=False,
                                        ))

                                    if fallback is not None:
                                        return fallback
                                    return MockResponse(
                                        status_code=status,
                                        content={"error": True, "status": status, "message": message},
                                        reason=reason
                                    )
                                if config.on_failure:
                                    _safe_invoke(config.on_failure, FailureContext(
                                        url=err_url,
                                        domain=key,
                                        attempts=attempt_count,
                                        duration_ms=(time.perf_counter() - start_time) * 1000.0,
                                        status=status,
                                        response=getattr(err, 'response', None),
                                        error=err,
                                        is_circuit_open=False,
                                    ))
                                raise
                            breaker.record_failure(key)
                            last_err = err
                            if attempt < config.backoff.max_retries:
                                delay = calculate_backoff(attempt, config.backoff, prev_delay)
                                retry_after_delay = _get_retry_after_delay(err) if status == 429 else None
                                if status == 429 and retry_after_delay is not None:
                                    delay = retry_after_delay
                                prev_delay = delay
                                if config.on_retry:
                                    ctx = RetryContext(
                                        attempt=attempt + 1,
                                        max_retries=config.backoff.max_retries,
                                        delay_ms=delay * 1000.0,
                                        status=status,
                                        error=err,
                                        url=err_url,
                                        domain=key,
                                    )
                                    _safe_invoke(config.on_retry, ctx)
                                sleep_backoff(delay)
                                attempt += 1
                                continue
                                
                            if status is not None and hasattr(err, 'response'):
                                if config.on_failure:
                                    _safe_invoke(config.on_failure, FailureContext(
                                        url=err_url,
                                        domain=key,
                                        attempts=attempt_count,
                                        duration_ms=(time.perf_counter() - start_time) * 1000.0,
                                        status=status,
                                        response=err.response,
                                        error=err,
                                        is_circuit_open=False,
                                    ))
                                return err.response
                            attempt += 1

                    if config.on_failure:
                        _safe_invoke(config.on_failure, FailureContext(
                            url=url or _extract_url(args, kwargs, last_err),
                            domain=key,
                            attempts=attempt_count,
                            duration_ms=(time.perf_counter() - start_time) * 1000.0,
                            error=last_err,
                            status=_get_status_code(last_err) if last_err else None,
                            is_circuit_open=False,
                        ))
                    raise last_err  # type: ignore[misc]
                finally:
                    breaker.release_probe(key)

            wrapper.circuit_breaker = breaker
            wrapper.key_pool = key_pool
            return wrapper

    return decorator


__all__ = [
    'smooth_api',
    'SmoothConfig',
    'ApiKeyConfig',
    'ApiKeyPool',
    'KeyRotationEvent',
    'get_active_api_key',
    'get_auth_headers',
    'CircuitBreakerConfig',
    'BackoffConfig',
    'DeduplicationConfig',
    'CircuitBreakerState',
    'CircuitStateChangeEvent',
    'RetryContext',
    'SuccessContext',
    'FailureContext',
    'CircuitState',
    'PartitionBy',
    'CircuitKeyFn',
    'resilient_api',
    'ResilientConfig',
]

import warnings

def resilient_api(*args, **kwargs):
    warnings.warn("'resilient_api' is deprecated, use 'smooth_api' instead", DeprecationWarning, stacklevel=2)
    return smooth_api(*args, **kwargs)

class ResilientConfig(SmoothConfig):
    def __init__(self, *args, **kwargs):
        warnings.warn("'ResilientConfig' is deprecated, use 'SmoothConfig' instead", DeprecationWarning, stacklevel=2)
        super().__init__(*args, **kwargs)

from __future__ import annotations

import contextvars
from dataclasses import dataclass
import inspect
import os
import re
import threading
import time
from typing import Any, Callable

from .config import ApiKeyConfig, KeyRotationEvent, ONE_DAY_MS, normalize_api_key_config

_active_api_key_var: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "smooth_api_active_key", default=None
)


def get_active_api_key() -> str | None:
    """Return the active API key for the current @smooth_api execution context."""
    return _active_api_key_var.get()


def get_auth_headers(extra_headers: dict[str, str] | None = None) -> dict[str, str]:
    """Return headers dict with 'Authorization: Bearer <active_key>' merged with extra_headers."""
    headers = dict(extra_headers) if extra_headers else {}
    key = _active_api_key_var.get()
    if key:
        headers["Authorization"] = f"Bearer {key}"
    return headers


@dataclass
class ResolvedApiKey:
    index: int
    label: str
    value: str
    cooldown_until: float = 0.0  # epoch seconds


def _mask_key(raw: str, index: int) -> str:
    trimmed = raw.strip()
    if len(trimmed) <= 8:
        return f"key#{index}"
    return f"{trimmed[:4]}...{trimmed[-4:]}"


def _natural_sort_key(text: str) -> list[Any]:
    return [int(tok) if tok.isdigit() else tok.lower() for tok in re.split(r"(\d+)", text)]


class ApiKeyPool:
    def __init__(self, config: ApiKeyConfig | list[str] | str):
        resolved_cfg = normalize_api_key_config(config)
        assert resolved_cfg is not None
        self._config = resolved_cfg
        self._default_cooldown_s = (resolved_cfg.cooldown_ms or ONE_DAY_MS) / 1000.0
        self._rotate_statuses = set(resolved_cfg.rotate_on_status or [429, 402, 403])
        self._lock = threading.RLock()
        self._current_index = 0
        self._entries = self._resolve_keys(resolved_cfg)

        if not self._entries:
            raise ValueError(
                "[smoothAPI] ApiKeyPool requires at least one valid API key from keys, env_names, or env_prefix."
            )

    def _resolve_keys(self, config: ApiKeyConfig) -> list[ResolvedApiKey]:
        env_map = config.env if config.env is not None else os.environ
        resolved: list[ResolvedApiKey] = []
        seen_values: set[str] = set()

        def add_entry(val: str | None, label: str | None = None) -> None:
            if not val:
                return
            trimmed = val.strip()
            if not trimmed or trimmed in seen_values:
                return
            seen_values.add(trimmed)
            idx = len(resolved)
            resolved.append(
                ResolvedApiKey(
                    index=idx,
                    label=label if label is not None else _mask_key(trimmed, idx),
                    value=trimmed,
                    cooldown_until=0.0,
                )
            )

        if config.keys:
            for item in config.keys:
                if not item:
                    continue
                env_val = env_map.get(item)
                if isinstance(env_val, str) and env_val.strip():
                    add_entry(env_val, label=item)
                else:
                    add_entry(item)

        if config.env_names:
            for env_name in config.env_names:
                if not env_name:
                    continue
                add_entry(env_map.get(env_name), label=env_name)

        if config.env_prefix:
            prefix = config.env_prefix
            matching_names = sorted(
                (
                    k
                    for k, v in env_map.items()
                    if k.startswith(prefix) and isinstance(v, str) and v.strip()
                ),
                key=_natural_sort_key,
            )
            for env_name in matching_names:
                add_entry(env_map.get(env_name), label=env_name)

        return resolved

    @property
    def size(self) -> int:
        return len(self._entries)

    def should_rotate_on_status(self, status: int | None) -> bool:
        return status is not None and status in self._rotate_statuses

    def acquire_key(self, now: float | None = None) -> ResolvedApiKey | None:
        now_s = time.time() if now is None else now
        with self._lock:
            total = len(self._entries)
            for offset in range(total):
                idx = (self._current_index + offset) % total
                entry = self._entries[idx]
                if entry.cooldown_until <= now_s:
                    self._current_index = idx
                    return entry
            return None

    def quarantine_and_rotate(
        self,
        failed_index: int,
        status: int,
        retry_after_seconds: float | None,
        url: str,
        domain: str,
        now: float | None = None,
    ) -> tuple[ResolvedApiKey | None, KeyRotationEvent | None]:
        now_s = time.time() if now is None else now
        with self._lock:
            if failed_index < 0 or failed_index >= len(self._entries):
                return self.acquire_key(now_s), None

            failed_entry = self._entries[failed_index]
            cooldown_s = self._default_cooldown_s
            if status == 429 and retry_after_seconds is not None and retry_after_seconds > 0:
                cooldown_s = float(retry_after_seconds)

            failed_entry.cooldown_until = now_s + cooldown_s
            cooldown_ms = int(round(cooldown_s * 1000.0))

            total = len(self._entries)
            for offset in range(1, total):
                candidate_idx = (failed_index + offset) % total
                candidate = self._entries[candidate_idx]
                if candidate.cooldown_until <= now_s:
                    self._current_index = candidate_idx
                    event = KeyRotationEvent(
                        from_index=failed_entry.index,
                        from_label=failed_entry.label,
                        to_index=candidate.index,
                        to_label=candidate.label,
                        status=status,
                        cooldown_ms=cooldown_ms,
                        url=url,
                        domain=domain,
                    )
                    return candidate, event

            return None, None

    def get_stats(self, now: float | None = None) -> list[dict[str, Any]]:
        now_s = time.time() if now is None else now
        with self._lock:
            return [
                {
                    "index": entry.index,
                    "label": entry.label,
                    "is_available": entry.cooldown_until <= now_s,
                    "cooldown_remaining_ms": max(
                        0, int(round((entry.cooldown_until - now_s) * 1000.0))
                    ),
                    "is_active": entry.index == self._current_index and entry.cooldown_until <= now_s,
                }
                for entry in self._entries
            ]


def can_accept_headers_kwarg(fn: Callable[..., Any]) -> bool:
    try:
        sig = inspect.signature(fn)
        for param in sig.parameters.values():
            if param.name == "headers" or param.kind == inspect.Parameter.VAR_KEYWORD:
                return True
        return False
    except (ValueError, TypeError):
        return False


def inject_bearer_kwargs(
    kwargs: dict[str, Any],
    api_key: str,
    accepts_headers: bool,
) -> dict[str, Any]:
    if "headers" in kwargs or accepts_headers:
        new_kwargs = dict(kwargs)
        existing = new_kwargs.get("headers")
        headers_copy = dict(existing) if isinstance(existing, dict) else {}
        headers_copy["Authorization"] = f"Bearer {api_key}"
        new_kwargs["headers"] = headers_copy
        return new_kwargs
    return kwargs

from __future__ import annotations

import time
import pytest
import requests

from smooth_api import (
    ApiKeyConfig,
    ApiKeyPool,
    BackoffConfig,
    KeyRotationEvent,
    SmoothConfig,
    get_active_api_key,
    smooth_api,
)


def _make_http_error(status: int, retry_after: str | None = None) -> requests.HTTPError:
    resp = requests.Response()
    resp.status_code = status
    if retry_after is not None:
        resp.headers["Retry-After"] = retry_after
    err = requests.HTTPError(f"HTTP {status}", response=resp)
    return err


def test_key_pool_resolves_keys_env_names_and_natural_prefix():
    mock_env = {
        "LLM_KEY_10": "sk-prefix-10",
        "LLM_KEY_2": "sk-prefix-2",
        "LLM_KEY_1": "sk-prefix-1",
        "EXPLICIT_ENV_KEY": "sk-explicit-env",
    }

    pool = ApiKeyPool(
        ApiKeyConfig(
            keys=["EXPLICIT_ENV_KEY", "sk-direct-literal-9999"],
            env_prefix="LLM_KEY_",
            env=mock_env,
        )
    )

    assert pool.size == 5
    stats = pool.get_stats()
    assert [s["label"] for s in stats] == [
        "EXPLICIT_ENV_KEY",
        "sk-d...9999",
        "LLM_KEY_1",
        "LLM_KEY_2",
        "LLM_KEY_10",
    ]


def test_sync_decorator_injects_bearer_and_rotates_on_429():
    auth_seen: list[str] = []
    events: list[KeyRotationEvent] = []

    cfg = SmoothConfig(
        backoff=BackoffConfig(base_delay=0.005, max_delay=0.02, max_retries=1, jitter="none"),
        api_keys=ApiKeyConfig(
            keys=["OPENAI_KEY_1", "OPENAI_KEY_2"],
            env={
                "OPENAI_KEY_1": "sk-first-key",
                "OPENAI_KEY_2": "sk-second-key",
            },
            on_key_rotate=lambda ev: events.append(ev),
        ),
    )

    @smooth_api(cfg)
    def call_llm(url: str, headers: dict[str, str] | None = None) -> dict[str, str]:
        auth = (headers or {}).get("Authorization", "")
        auth_seen.append(auth)
        if auth == "Bearer sk-first-key":
            raise _make_http_error(429, retry_after="12")
        return {"ok": "true", "auth": auth}

    res = call_llm("https://api.openai.com/v1/chat/completions")
    assert res["ok"] == "true"
    assert auth_seen == ["Bearer sk-first-key", "Bearer sk-second-key"]
    assert len(events) == 1
    assert events[0].from_label == "OPENAI_KEY_1"
    assert events[0].to_label == "OPENAI_KEY_2"
    assert events[0].status == 429
    assert events[0].cooldown_ms == 12_000

    # Subsequent call immediately uses OPENAI_KEY_2 while OPENAI_KEY_1 is quarantined
    res2 = call_llm("https://api.openai.com/v1/chat/completions")
    assert res2["auth"] == "Bearer sk-second-key"
    assert len(auth_seen) == 3


def test_sync_rotation_on_402_403_and_cooldown_recovery():
    auth_seen: list[str] = []
    call_count = 0

    cfg = SmoothConfig(
        backoff=BackoffConfig(base_delay=0.005, max_delay=0.02, max_retries=1, jitter="none"),
        api_keys=ApiKeyConfig(
            env_prefix="ANTHROPIC_KEY_",
            cooldown_ms=30,
            env={
                "ANTHROPIC_KEY_1": "sk-ant-1111",
                "ANTHROPIC_KEY_2": "sk-ant-2222",
            },
        ),
    )

    @smooth_api(cfg)
    def call_claude(url: str) -> str:
        nonlocal call_count
        call_count += 1
        active = get_active_api_key()
        auth_seen.append(f"Bearer {active}")
        if call_count == 1:
            raise _make_http_error(402)
        if call_count == 3:
            raise _make_http_error(403)
        return "ok"

    assert call_claude("https://api.anthropic.com/v1/messages") == "ok"
    assert auth_seen == ["Bearer sk-ant-1111", "Bearer sk-ant-2222"]

    time.sleep(0.045)

    assert call_claude("https://api.anthropic.com/v1/messages") == "ok"
    assert auth_seen == [
        "Bearer sk-ant-1111",
        "Bearer sk-ant-2222",
        "Bearer sk-ant-2222",
        "Bearer sk-ant-1111",
    ]


@pytest.mark.asyncio
async def test_async_decorator_rotates_keys_on_429():
    auth_seen: list[str] = []
    events: list[KeyRotationEvent] = []

    cfg = SmoothConfig(
        backoff=BackoffConfig(base_delay=0.005, max_delay=0.02, max_retries=1, jitter="none"),
        api_keys=ApiKeyConfig(
            keys=["sk-async-key-1111", "sk-async-key-2222"],
            cooldown_ms=5000,
        ),
        on_key_rotate=lambda ev: events.append(ev),
    )

    @smooth_api(cfg)
    async def async_llm(url: str, headers: dict[str, str] | None = None) -> str:
        auth = (headers or {}).get("Authorization", "")
        auth_seen.append(auth)
        if auth == "Bearer sk-async-key-1111":
            raise _make_http_error(429)
        return "success"

    result = await async_llm("https://api.openai.com/v1/responses")
    assert result == "success"
    assert auth_seen == ["Bearer sk-async-key-1111", "Bearer sk-async-key-2222"]
    assert len(events) == 1
    assert events[0].from_index == 0
    assert events[0].to_index == 1


def test_shorthand_decorator_and_one_day_default_cooldown(monkeypatch):
    monkeypatch.setenv("QUICK_OPENAI_1", "sk-fast-1")
    monkeypatch.setenv("QUICK_OPENAI_2", "sk-fast-2")
    seen_auth: list[str] = []
    events: list[KeyRotationEvent] = []

    @smooth_api(api_keys="QUICK_OPENAI_", on_key_rotate=events.append)
    def ask_llm(url: str, headers: dict[str, str] | None = None):
        auth = (headers or {}).get("Authorization", "")
        seen_auth.append(auth)
        if auth == "Bearer sk-fast-1":
            raise _make_http_error(429)
        resp = requests.Response()
        resp.status_code = 200
        return resp

    res = ask_llm("https://api.openai.com/v1/chat/completions")
    assert res.status_code == 200
    assert seen_auth == ["Bearer sk-fast-1", "Bearer sk-fast-2"]
    assert len(events) == 1
    assert events[0].cooldown_ms == 86_400_000

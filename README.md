<p align="center">
  <a href="https://smoothapi.org"><img src="public/logo.svg" alt="SmoothAPI logo" width="650" /></a>
</p>

<p align="center">
  A zero-dependency resilience library for TypeScript and Python that makes unreliable APIs safer.
</p>

<p align="center">
  <b>Retries · Backoff · Circuit Breaking · Multi-Key Rotation · Deduplication · Fallbacks</b>
</p>

<p align="center">
  <a href="https://github.com/AryanSharma48/smoothAPI/actions"><img src="https://img.shields.io/github/actions/workflow/status/AryanSharma48/smoothAPI/ci.yml?branch=main&style=flat-square&label=CI&color=3b82f6" alt="CI Status"></a>
  <a href="https://www.npmjs.com/package/@codingaryan/smoothapi"><img src="https://img.shields.io/npm/v/@codingaryan/smoothapi?style=flat-square&color=8b5cf6" alt="NPM Version"></a>
  <a href="https://pypi.org/project/smoothapi-py/"><img src="https://img.shields.io/pypi/v/smoothapi-py?style=flat-square&color=ec4899" alt="PyPI Version"></a>
  <a href="https://www.npmjs.com/package/@codingaryan/smoothapi"><img src="https://img.shields.io/npm/dm/@codingaryan/smoothapi?style=flat-square&color=10b981" alt="NPM Downloads"></a>
  <a href="https://hub.xerj.org/contributors/AryanSharma48">
    <img src="https://hub.xerj.org/contributors/AryanSharma48/badge.svg" alt="XERJ Corpus Hub Contributor"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-6b7280?style=flat-square" alt="License"></a>
</p>

---

## Why SmoothAPI?

Downstream APIs fail unexpectedly, causing cascading breaks and degraded user experiences across your application. **SmoothAPI** gives applications controlled retries, backoff, circuit breaking, request deduplication, and fallbacks—so transient or repeated network failures don't unnecessarily cascade through your app.

---

## Quick Start

### TypeScript / JavaScript

Get started in 3 lines using smart defaults (3 retries, exponential backoff with equal jitter, status code retries):

```ts
import { createSmoothFetch } from '@codingaryan/smoothapi';

const fetch = createSmoothFetch({});
const response = await fetch('https://api.example.com/data');
```

**Need custom retries, timeouts, or circuit breaking?**

```ts
import { createSmoothFetch } from '@codingaryan/smoothapi';

const fetch = createSmoothFetch({
  backoff: { baseDelay: 100, maxDelay: 5000, maxRetries: 3 },
  circuitBreaker: { failureThreshold: 3, cooldownMs: 10000 },
  fallback: { data: 'cached fallback' },
  retryOn: [429, 500, 502, 503, 504],
});

const response = await fetch('https://api.example.com/data');
```

### Python

Decorate synchronous (`requests`) or asynchronous (`httpx`) HTTP calls with `@smooth_api`:

```python
import httpx
from smooth_api import smooth_api, SmoothConfig

config = SmoothConfig()

@smooth_api(config)
async def fetch_user(client: httpx.AsyncClient, user_id: str):
    res = await client.get(f"https://api.example.com/users/{user_id}")
    res.raise_for_status()
    return res.json()
```

> **Full Python guide & async examples?** → See the [Python Package Documentation](./packages/smooth-api-py/README.md).

---

## What SmoothAPI Gives You

- **Automatic retries** with exponential backoff & equal jitter to avoid hammering recovering servers
- **Circuit breaking** to block requests to repeatedly failing downstream services
- **Multi-env API key rotation** to automatically switch LLM/API keys on rate or quota limits (`429`, `402`, `403`) with a 1-day default cooldown
- **Request deduplication** to merge identical concurrent HTTP requests and save compute resources
- **Graceful fallbacks** to return safe data when services fail completely
- **Zero runtime dependencies** to keep your bundle footprint light and environment secure

---

## Installation

### TypeScript / Node.js
```bash
npm install @codingaryan/smoothapi
```

### Python
```bash
pip install smoothapi-py
```

---

## Documentation

Not sure if SmoothAPI is right for your project? → [When should I use SmoothAPI?](./docs/when-to-use.md)

- **[TypeScript Documentation](./packages/smooth-api-ts/README.md):** Full API reference, TypeScript types, and configuration options.
- **[Python Documentation](./packages/smooth-api-py/README.md):** Python-specific API reference, decorator usage (`@smooth_api`), and async support.
- **[SmoothAPI Website](https://smoothapi.org):** Interactive documentation, guides, and architectural concepts.

---

## Examples

Explore production-grade examples in the [`/examples`](./examples) directory:

- **Basic Retries & Backoff:** Standard HTTP wrapper setup.
- **Circuit Breakers & Fallbacks:** Gracefully handling downstream outages.
- **Request Deduplication:** Merging concurrent API calls.
- **Chaos Testing:** Testing fault tolerance against the built-in [Express Chaos Server](./sandbox).

### Request Deduplication

When multiple identical requests are made concurrently, SmoothAPI can execute only one network call and share the result with all callers. This reduces unnecessary load on downstream services and prevents redundant work during bursts of traffic.

This feature is covered in the TypeScript package documentation at [packages/smooth-api-ts/README.md](./packages/smooth-api-ts/README.md).

```ts
import { createSmoothFetch } from '@codingaryan/smoothapi';

const fetchWithRetry = createSmoothFetch({
  deduplication: {} // Empty object activates deduplication
});

// All three calls share a single network request
const [a, b, c] = await Promise.all([
  fetchWithRetry('https://api.example.com/users/1'),
  fetchWithRetry('https://api.example.com/users/1'),
  fetchWithRetry('https://api.example.com/users/1'),
]);
```

```ts
const fetchWithRetry = createSmoothFetch({
  deduplication: {
    // Deduplicate by method + URL (ignores headers/body)
    keyFn: (url, options) => `${options?.method ?? 'GET'}:${url.toString()}`
  }
});
```

- **Default behavior:** Deduplicates by URL only (method-agnostic). Concurrent GETs to the same URL are merged.
- **Error propagation:** If the network call fails, all waiting callers receive the same error.
- **Settlement:** Once a request completes, the next call to the same URL triggers a fresh network request.

### Multi-Env API Key Rotation (LLM & Quota Failover)

Define multiple keys in `.env` (e.g. `OPENAI_KEY_1`, `OPENAI_KEY_2`, `OPENAI_KEY_3`) and let SmoothAPI automatically inject `Authorization: Bearer <key>` and fail over immediately when an active key hits its rate or quota limit (`429`, `402`, `403`). Exhausted keys are quarantined for **1 day (24 hours)** by default (or `Retry-After` seconds on `429`) before re-entering the pool.

**TypeScript (1-line prefix auto-discovery):**
```ts
import { createSmoothFetch } from '@codingaryan/smoothapi';

const llmFetch = createSmoothFetch({ apiKeys: 'OPENAI_KEY_' });

const res = await llmFetch('https://api.openai.com/v1/chat/completions', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    model: 'gpt-4o-mini',
    messages: [{ role: 'user', content: 'Hello!' }],
  }),
});
```

**Python (1-line decorator shorthand):**
```python
import requests
from smooth_api import smooth_api

@smooth_api(api_keys="OPENAI_KEY_")
def ask_llm(prompt: str, headers: dict | None = None):
    r = requests.post(
        "https://api.openai.com/v1/chat/completions",
        headers=headers,
        json={"model": "gpt-4o-mini", "messages": [{"role": "user", "content": prompt}]},
    )
    r.raise_for_status()
    return r.json()
```

---

## Design Philosophy

- **Zero-Dependency Footprint:** No sub-dependencies added to your project.
- **Dual-Language Parity:** Identical resilience behavior in TypeScript and Python.
- **Drop-in HTTP Layer:** Wraps existing request flows without forcing architectural rewrites.
- **Type Safety First:** First-class TypeScript types and Python type hints out of the box.

---

## How It Works

SmoothAPI sits cleanly between your client code and downstream APIs, handling failure modes transparently:

```mermaid
sequenceDiagram
    participant Client
    participant SmoothAPI
    participant Target API

    Client->>SmoothAPI: 1. Request Data
    SmoothAPI->>Target API: 2. Fetch (Retries on Error)
    Target API-->>SmoothAPI: 3. Return Response
    SmoothAPI-->>Client: 4. Return Data or Fallback
```

---

## Contributing

Contributions are welcome! Whether it's fixing bugs, improving documentation, adding examples, or implementing new features, every contribution helps improve SmoothAPI.

### Want to Use SmoothAPI?
- **[Quick Start](#quick-start):** Get running in 3 lines.
- **[Documentation](#documentation):** Full TypeScript & Python API references.
- **[Examples](#examples):** Explore browser demos & chaos testing server.

### Want to Contribute?
- **[Contribution Guidelines](./CONTRIBUTING.md):** Review guidelines before opening a pull request.
- **[Good First Issues](https://github.com/AryanSharma48/smoothAPI/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22):** Open issues labeled `good first issue` or `help wanted`.
- **[Discord Community](https://discord.gg/2NabXnQzmv):** Connect directly with maintainers and other contributors.

---

## Development

Instructions for contributors working directly on the SmoothAPI codebase.

### Workspace Layout

```
smooth-api/
├── examples/                   # Browser examples showing usage of SmoothAPI
├── packages/
│   ├── smooth-api-ts/          # TypeScript NPM package (@codingaryan/smoothapi)
│   └── smooth-api-py/          # Python PyPI package (smoothapi-py)
├── sandbox/                    # Shared chaos test server (Express, port 3001)
└── website/                    # Documentation website for SmoothAPI
```

### Run the Chaos Sandbox

```bash
cd sandbox
npm install
node server.js
# Listening on http://localhost:3001
```

### Run Tests

> **Note:** Ensure the Chaos Sandbox server is running in the background (`node server.js` in `/sandbox`) before running tests.

**TypeScript:**
```bash
cd packages/smooth-api-ts
npm install
npm test
```

**Python:**
```bash
cd packages/smooth-api-py
pip install -e ".[dev]"
pytest tests/ -v
```

---

## Roadmap

### Core Reliability
- [x] Exponential backoff with equal jitter
- [x] Finite state machine circuit breaker
- [x] Retry-After header support
- [x] Request timeout & AbortController support
- [x] Custom retry strategies (`shouldRetry`)
- [x] Multi-environment API key pool & automatic quota/rate-limit failover

### Observability
- [x] Event & metric hooks (`onRetry`, `onCircuitStateChange`, `onKeyRotate`, `onSuccess`, `onFailure`)
- [ ] OpenTelemetry integration
- [ ] Structured logging support

### Ecosystem
- [x] Dual language support (TypeScript + Python)
- [x] Next.js example project
- [x] Express integration examples
- [x] Browser examples
- [x] Benchmark suite

### Advanced Security & Performance
- [x] Request deduplication
- [ ] Redis-backed circuit breaker state
- [ ] Bulkhead pattern support
- [ ] Service health scoring
- [x] Rust engine for high concurrency and bare metal execution
---

## Security

If you discover a potential security vulnerability within SmoothAPI, please do not open a public issue. Review our [Security Policy](./SECURITY.md) or report it confidentially per the policy instructions.

---

## License

[MIT](./LICENSE)

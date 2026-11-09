import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createSmoothFetch, ApiKeyPool } from '../src/index.js';
import type { KeyRotationEvent } from '../src/types.js';

describe('Multi-Env API Key Pool & Automatic Rotation', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('resolves direct keys, env var names, and naturally sorted envPrefix variables', () => {
    const mockEnv = {
      LLM_KEY_10: 'sk-prefix-10',
      LLM_KEY_2: 'sk-prefix-2',
      LLM_KEY_1: 'sk-prefix-1',
      EXPLICIT_ENV_KEY: 'sk-explicit-env',
    };

    const pool = new ApiKeyPool({
      keys: ['EXPLICIT_ENV_KEY', 'sk-direct-literal-9999'],
      envPrefix: 'LLM_KEY_',
      env: mockEnv,
    });

    assert.strictEqual(pool.size, 5);
    const stats = pool.getStats();
    assert.strictEqual(stats[0].label, 'EXPLICIT_ENV_KEY');
    assert.strictEqual(stats[1].label, 'sk-d...9999');
    assert.strictEqual(stats[2].label, 'LLM_KEY_1');
    assert.strictEqual(stats[3].label, 'LLM_KEY_2');
    assert.strictEqual(stats[4].label, 'LLM_KEY_10');
  });

  it('injects Authorization: Bearer <key> and automatically rotates on HTTP 429 to the next healthy key', async () => {
    const receivedAuthHeaders: string[] = [];
    const rotationEvents: KeyRotationEvent[] = [];

    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const auth = headers.get('Authorization') ?? '';
      receivedAuthHeaders.push(auth);

      if (auth === 'Bearer sk-key-one') {
        return new Response(JSON.stringify({ error: 'rate_limit_exceeded' }), {
          status: 429,
          headers: { 'Retry-After': '10' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const smoothFetch = createSmoothFetch({
      backoff: { baseDelay: 5, maxDelay: 20, maxRetries: 1, jitter: 'none' },
      apiKeys: {
        keys: ['OPENAI_KEY_1', 'OPENAI_KEY_2'],
        env: {
          OPENAI_KEY_1: 'sk-key-one',
          OPENAI_KEY_2: 'sk-key-two',
        },
        onKeyRotate: (ev) => {
          rotationEvents.push(ev);
        },
      },
    });

    const res = (await smoothFetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    })) as Response;

    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(receivedAuthHeaders, [
      'Bearer sk-key-one',
      'Bearer sk-key-two',
    ]);
    assert.strictEqual(rotationEvents.length, 1);
    assert.strictEqual(rotationEvents[0].fromLabel, 'OPENAI_KEY_1');
    assert.strictEqual(rotationEvents[0].toLabel, 'OPENAI_KEY_2');
    assert.strictEqual(rotationEvents[0].status, 429);
    assert.strictEqual(rotationEvents[0].cooldownMs, 10_000);

    // Next request should immediately use OPENAI_KEY_2 while OPENAI_KEY_1 is quarantined
    const res2 = (await smoothFetch('https://api.openai.com/v1/chat/completions')) as Response;
    assert.strictEqual(res2.status, 200);
    assert.strictEqual(receivedAuthHeaders.length, 3);
    assert.strictEqual(receivedAuthHeaders[2], 'Bearer sk-key-two');
  });

  it('rotates on 402/403 quota exhaustion and recovers quarantined keys after cooldown expires', async () => {
    const authHistory: string[] = [];
    let callNum = 0;

    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      callNum++;
      const headers = new Headers(init?.headers);
      const auth = headers.get('Authorization') ?? '';
      authHistory.push(auth);

      // Call 1: key 1 returns 402 Quota Exceeded -> rotates to key 2 (Call 2 -> 200 OK)
      if (callNum === 1) {
        return new Response('Insufficient quota', { status: 402 });
      }
      if (callNum === 2) {
        return new Response('OK from key 2', { status: 200 });
      }
      // Call 3 (after key 1 cooldown expires): key 2 returns 403 -> rotates back to recovered key 1 (Call 4 -> 200 OK)
      if (callNum === 3) {
        return new Response('Key 2 forbidden/quota', { status: 403 });
      }
      return new Response('OK from recovered key 1', { status: 200 });
    };

    const smoothFetch = createSmoothFetch({
      backoff: { baseDelay: 5, maxDelay: 20, maxRetries: 1, jitter: 'none' },
      apiKeys: {
        envPrefix: 'ANTHROPIC_KEY_',
        cooldownMs: 30,
        env: {
          ANTHROPIC_KEY_1: 'sk-ant-1111',
          ANTHROPIC_KEY_2: 'sk-ant-2222',
        },
      },
    });

    const firstRes = (await smoothFetch('https://api.anthropic.com/v1/messages')) as Response;
    assert.strictEqual(firstRes.status, 200);
    assert.deepStrictEqual(authHistory, ['Bearer sk-ant-1111', 'Bearer sk-ant-2222']);

    // Wait for key 1's 30ms cooldown to expire
    await new Promise((r) => setTimeout(r, 45));

    const secondRes = (await smoothFetch('https://api.anthropic.com/v1/messages')) as Response;
    assert.strictEqual(secondRes.status, 200);
    assert.deepStrictEqual(authHistory, [
      'Bearer sk-ant-1111',
      'Bearer sk-ant-2222',
      'Bearer sk-ant-2222',
      'Bearer sk-ant-1111',
    ]);
  });

  it('falls back to normal retry/exhaustion behavior when all keys in the pool hit rate limits', async () => {
    const authHistory: string[] = [];

    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      authHistory.push(headers.get('Authorization') ?? '');
      return new Response('All keys rate limited', { status: 429 });
    };

    const smoothFetch = createSmoothFetch({
      backoff: { baseDelay: 5, maxDelay: 10, maxRetries: 1, jitter: 'none' },
      apiKeys: {
        keys: ['sk-exhausted-1', 'sk-exhausted-2'],
        cooldownMs: 60_000,
      },
    });

    const res = (await smoothFetch('https://api.openai.com/v1/models')) as Response;
    assert.strictEqual(res.status, 429);
    // Attempt 0 tries key 1 -> rotates to key 2 (429, no healthy keys left) -> normal retry 1
    assert.strictEqual(authHistory.length, 3);
    assert.strictEqual(authHistory[0], 'Bearer sk-exhausted-1');
    assert.strictEqual(authHistory[1], 'Bearer sk-exhausted-2');
  });

  it('supports 1-line shorthand array or prefix string with 1-day (86_400_000 ms) default cooldown', async () => {
    process.env.QUICK_LLM_KEY_1 = 'sk-quick-1';
    process.env.QUICK_LLM_KEY_2 = 'sk-quick-2';
    const seen: string[] = [];
    let rotatedCooldown = 0;

    try {
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get('Authorization') ?? '';
        seen.push(auth);
        if (auth === 'Bearer sk-quick-1') {
          return new Response('Quota exceeded', { status: 429 });
        }
        return new Response('OK', { status: 200 });
      };

      const smoothFetch = createSmoothFetch({
        apiKeys: 'QUICK_LLM_KEY_',
        onKeyRotate: (ev) => {
          rotatedCooldown = ev.cooldownMs;
        },
      });

      const res = (await smoothFetch('https://api.openai.com/v1/chat/completions')) as Response;
      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(seen, ['Bearer sk-quick-1', 'Bearer sk-quick-2']);
      assert.strictEqual(rotatedCooldown, 86_400_000);
    } finally {
      delete process.env.QUICK_LLM_KEY_1;
      delete process.env.QUICK_LLM_KEY_2;
    }
  });
});

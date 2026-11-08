import type { ApiKeyPoolConfig, ApiKeyPoolInput, KeyRotationEvent } from "./types.js";

export interface ResolvedApiKey {
  readonly index: number;
  readonly label: string;
  readonly value: string;
  cooldownUntil: number;
}

export const ONE_DAY_MS = 24 * 60 * 60 * 1000; // 86_400_000 ms (1 day)
const DEFAULT_COOLDOWN_MS = ONE_DAY_MS;
const DEFAULT_ROTATE_STATUSES = [429, 402, 403];

export function normalizeApiKeyPoolConfig(input: ApiKeyPoolInput): ApiKeyPoolConfig {
  if (typeof input === "string") {
    return { envPrefix: input };
  }
  if (Array.isArray(input)) {
    return { keys: input };
  }
  return input;
}

function maskKey(raw: string, index: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= 8) {
    return `key#${index}`;
  }
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

function getEnvMap(customEnv?: Record<string, string | undefined>): Record<string, string | undefined> {
  if (customEnv) {
    return customEnv;
  }
  if (typeof process !== "undefined" && process.env) {
    return process.env;
  }
  return {};
}

export class ApiKeyPool {
  private readonly entries: ResolvedApiKey[];
  private readonly defaultCooldownMs: number;
  private readonly rotateOnStatus: Set<number>;
  readonly onKeyRotate?: (event: KeyRotationEvent) => void | Promise<void>;
  private currentIndex: number = 0;

  constructor(input: ApiKeyPoolInput) {
    const config = normalizeApiKeyPoolConfig(input);
    this.defaultCooldownMs = config.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.rotateOnStatus = new Set(config.rotateOnStatus ?? DEFAULT_ROTATE_STATUSES);
    this.onKeyRotate = config.onKeyRotate;
    this.entries = this.resolveKeys(config);

    if (this.entries.length === 0) {
      throw new Error(
        "[smoothAPI] ApiKeyPool requires at least one valid API key from keys, envNames, or envPrefix."
      );
    }
  }

  private resolveKeys(config: ApiKeyPoolConfig): ResolvedApiKey[] {
    const env = getEnvMap(config.env);
    const resolved: ResolvedApiKey[] = [];
    const seenValues = new Set<string>();

    const addEntry = (value: string | undefined, label?: string) => {
      if (!value) return;
      const trimmed = value.trim();
      if (!trimmed || seenValues.has(trimmed)) return;
      seenValues.add(trimmed);
      const index = resolved.length;
      resolved.push({
        index,
        label: label ?? maskKey(trimmed, index),
        value: trimmed,
        cooldownUntil: 0,
      });
    };

    if (Array.isArray(config.keys)) {
      for (const item of config.keys) {
        if (!item) continue;
        const envVal = env[item];
        if (typeof envVal === "string" && envVal.trim().length > 0) {
          addEntry(envVal, item);
        } else {
          addEntry(item);
        }
      }
    }

    if (Array.isArray(config.envNames)) {
      for (const envName of config.envNames) {
        if (!envName) continue;
        addEntry(env[envName], envName);
      }
    }

    if (typeof config.envPrefix === "string" && config.envPrefix.length > 0) {
      const prefix = config.envPrefix;
      const matchingNames = Object.keys(env)
        .filter((k) => k.startsWith(prefix) && typeof env[k] === "string" && env[k]!.trim().length > 0)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

      for (const envName of matchingNames) {
        addEntry(env[envName], envName);
      }
    }

    return resolved;
  }

  get size(): number {
    return this.entries.length;
  }

  shouldRotateOnStatus(status: number): boolean {
    return this.rotateOnStatus.has(status);
  }

  /**
   * Returns the currently active healthy key, or advances to the next healthy key
   * whose cooldown has expired. Returns `null` if all keys are currently quarantined.
   */
  acquireKey(nowMs: number = Date.now()): ResolvedApiKey | null {
    const total = this.entries.length;
    for (let offset = 0; offset < total; offset++) {
      const idx = (this.currentIndex + offset) % total;
      const entry = this.entries[idx];
      if (entry.cooldownUntil <= nowMs) {
        this.currentIndex = idx;
        return entry;
      }
    }
    return null;
  }

  /**
   * Quarantines the specified key index and rotates to the next healthy key if one exists.
   */
  quarantineAndRotate(
    failedIndex: number,
    status: number,
    retryAfterHeader: string | null | undefined,
    url: string,
    domain: string,
    nowMs: number = Date.now()
  ): { nextKey: ResolvedApiKey | null; event: KeyRotationEvent | null } {
    const failedEntry = this.entries[failedIndex];
    if (!failedEntry) {
      return { nextKey: this.acquireKey(nowMs), event: null };
    }

    let cooldownMs = this.defaultCooldownMs;
    if (status === 429 && retryAfterHeader) {
      const trimmed = retryAfterHeader.trim();
      if (/^\d+$/.test(trimmed)) {
        const parsed = Number(trimmed);
        if (Number.isSafeInteger(parsed) && parsed > 0) {
          cooldownMs = parsed * 1000;
        }
      }
    }

    failedEntry.cooldownUntil = nowMs + cooldownMs;

    const total = this.entries.length;
    for (let offset = 1; offset < total; offset++) {
      const candidateIdx = (failedIndex + offset) % total;
      const candidate = this.entries[candidateIdx];
      if (candidate.cooldownUntil <= nowMs) {
        this.currentIndex = candidateIdx;
        const event: KeyRotationEvent = {
          fromIndex: failedEntry.index,
          fromLabel: failedEntry.label,
          toIndex: candidate.index,
          toLabel: candidate.label,
          status,
          cooldownMs,
          url,
          domain,
        };
        return { nextKey: candidate, event };
      }
    }

    return { nextKey: null, event: null };
  }

  getStats(nowMs: number = Date.now()) {
    return this.entries.map((entry) => ({
      index: entry.index,
      label: entry.label,
      isAvailable: entry.cooldownUntil <= nowMs,
      cooldownRemainingMs: Math.max(0, entry.cooldownUntil - nowMs),
      isActive: entry.index === this.currentIndex && entry.cooldownUntil <= nowMs,
    }));
  }
}

export function injectBearerHeader(
  options: RequestInit | undefined,
  apiKey: string
): RequestInit {
  const headers = new Headers(options?.headers);
  headers.set("Authorization", `Bearer ${apiKey}`);
  return {
    ...options,
    headers,
  };
}

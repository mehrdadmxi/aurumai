import { GoogleGenAI } from '@google/genai/web';
import {
  classifyGeminiRetryAction,
  maskSecret,
  parseApiKeyPool,
} from '../src/lib/tradingRules.ts';
import { getEnvVar } from './env.ts';

const QUOTA_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes cooldown after 429 on a model
const AUTH_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes cooldown for invalid/blocked key
const UNSUPPORTED_MODEL_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes skip for 404/unsupported model IDs

const keyCooldowns = new Map<string, { until: number; reason: string }>();
const unsupportedModels = new Map<string, number>();
let roundRobinCursor = 0;

function cooldownSlot(modelScope: string, apiKey: string): string {
  return `${modelScope}::${apiKey}`;
}

export function getGeminiApiKeys(): string[] {
  return parseApiKeyPool(
    getEnvVar('GEMINI_API_KEY'),
    getEnvVar('GEMINI_API_KEYS'),
    getEnvVar('GOOGLE_API_KEY'),
    getEnvVar('GOOGLE_GEMINI_API_KEY'),
    getEnvVar('GOOGLE_GENERATIVE_AI_API_KEY'),
    getEnvVar('GOOGLE_AI_API_KEY'),
    getEnvVar('GOOGLE_AI_STUDIO_API_KEY'),
    getEnvVar('AI_STUDIO_API_KEY'),
    getEnvVar('GEMINI_KEY'),
    getEnvVar('GEMINI_API'),
    getEnvVar('VITE_GEMINI_API_KEY')
  );
}

export function clearGeminiCooldownsForTests(): void {
  keyCooldowns.clear();
  unsupportedModels.clear();
  roundRobinCursor = 0;
}

export function markGeminiModelUnsupported(modelScope: string): void {
  if (!modelScope || modelScope === 'default') return;
  unsupportedModels.set(modelScope, Date.now() + UNSUPPORTED_MODEL_COOLDOWN_MS);
}

export function isGeminiModelUnsupported(modelScope: string, now = Date.now()): boolean {
  const until = unsupportedModels.get(modelScope);
  if (!until) return false;
  if (now >= until) {
    unsupportedModels.delete(modelScope);
    return false;
  }
  return true;
}

export function clearGeminiKeyCooldown(apiKey: string, modelScope?: string): void {
  if (!apiKey) return;
  keyCooldowns.delete(cooldownSlot('*', apiKey));
  if (modelScope) {
    keyCooldowns.delete(cooldownSlot(modelScope, apiKey));
    unsupportedModels.delete(modelScope);
  }
}

export function markGeminiKeyAuthBlocked(apiKey: string, reason = 'auth'): void {
  if (!apiKey) return;
  keyCooldowns.set(cooldownSlot('*', apiKey), {
    until: Date.now() + AUTH_COOLDOWN_MS,
    reason,
  });
}

export function isGeminiKeyAuthBlocked(apiKey: string, now = Date.now()): boolean {
  const authBlocked = keyCooldowns.get(cooldownSlot('*', apiKey));
  return Boolean(authBlocked && now < authBlocked.until);
}

export type GeminiPoolStatusReason =
  | 'ready'
  | 'missing_env'
  | 'auth_blocked'
  | 'quota_cooldown'
  | 'transient_error';

const DEFAULT_GEMINI_CASCADE_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-4-hydrogen',
  'gemini-2.5-flash',
] as const;

export function getGeminiPoolMaskedSummary(modelScope?: string): {
  configured: boolean;
  totalKeys: number;
  healthyKeys: number;
  maskedDisplay: string;
  statusReason: GeminiPoolStatusReason;
} {
  const keys = getGeminiApiKeys();
  const now = Date.now();
  const scopesToCheck = modelScope ? [modelScope] : [...DEFAULT_GEMINI_CASCADE_MODELS];
  let authBlockedCount = 0;
  let quotaCount = 0;
  let transientCount = 0;

  const healthy = keys.filter((k) => {
    const authBlocked = keyCooldowns.get(cooldownSlot('*', k));
    if (authBlocked && now < authBlocked.until) {
      authBlockedCount += 1;
      return false;
    }
    let hasHealthyModel = false;
    let sawQuota = false;
    let sawTransient = false;
    for (const scope of scopesToCheck) {
      const modelBlocked = keyCooldowns.get(cooldownSlot(scope, k));
      if (!modelBlocked || now >= modelBlocked.until) {
        hasHealthyModel = true;
        break;
      }
      if (modelBlocked.reason === 'quota') sawQuota = true;
      else sawTransient = true;
    }
    if (!hasHealthyModel) {
      if (sawQuota) quotaCount += 1;
      else if (sawTransient) transientCount += 1;
      return false;
    }
    return true;
  });

  if (keys.length === 0) {
    return {
      configured: false,
      totalKeys: 0,
      healthyKeys: 0,
      maskedDisplay: 'Not configured',
      statusReason: 'missing_env',
    };
  }

  const statusReason: GeminiPoolStatusReason =
    healthy.length > 0
      ? 'ready'
      : authBlockedCount >= keys.length
        ? 'auth_blocked'
        : quotaCount > 0
          ? 'quota_cooldown'
          : 'transient_error';

  const maskedPrimary = maskSecret(healthy[0] || keys[0]);
  return {
    configured: true,
    totalKeys: keys.length,
    healthyKeys: healthy.length,
    maskedDisplay:
      keys.length > 1
        ? `${healthy.length}/${keys.length} healthy (${maskedPrimary})`
        : maskedPrimary,
    statusReason,
  };
}

function getOrderedCandidateKeys(keys: string[], modelScope: string): string[] {
  const now = Date.now();
  const len = keys.length;
  if (len === 0) return [];

  const startIdx = roundRobinCursor % len;
  roundRobinCursor = (roundRobinCursor + 1) % len;

  const rotated: string[] = [];
  for (let i = 0; i < len; i++) {
    rotated.push(keys[(startIdx + i) % len]);
  }

  const healthy: string[] = [];
  const coolingTransientOrQuota: Array<{ key: string; until: number }> = [];
  const authBlocked: Array<{ key: string; until: number }> = [];

  for (const key of rotated) {
    const authCd = keyCooldowns.get(cooldownSlot('*', key));
    if (authCd && now < authCd.until) {
      authBlocked.push({ key, until: authCd.until });
      continue;
    }
    if (authCd) keyCooldowns.delete(cooldownSlot('*', key));

    const slot = cooldownSlot(modelScope, key);
    const cd = keyCooldowns.get(slot);
    if (!cd || now >= cd.until) {
      if (cd) keyCooldowns.delete(slot);
      healthy.push(key);
    } else {
      coolingTransientOrQuota.push({ key, until: cd.until });
    }
  }

  // Try healthy keys first; if none are healthy, try quota/transient-cooled keys closest to recovery.
  // Only fall back to auth-blocked keys if every single key in the pool is auth-blocked.
  coolingTransientOrQuota.sort((a, b) => a.until - b.until);
  if (healthy.length > 0 || coolingTransientOrQuota.length > 0) {
    return [...healthy, ...coolingTransientOrQuota.map((c) => c.key)];
  }
  authBlocked.sort((a, b) => a.until - b.until);
  return authBlocked.map((c) => c.key);
}

export async function executeWithGeminiKeyPool<T>(
  operation: (
    ai: GoogleGenAI,
    keyMeta: { keyIndex: number; totalKeys: number; abortSignal?: AbortSignal }
  ) => Promise<T>,
  options?: {
    modelScope?: string;
    timeoutMs?: number;
    maxTotalMs?: number;
    maxTransientAttempts?: number;
  }
): Promise<T> {
  const keys = getGeminiApiKeys();
  if (keys.length === 0) {
    throw Object.assign(
      new Error('Gemini API is not configured (missing GEMINI_API_KEY / GEMINI_API_KEYS in server secrets).'),
      { code: 'GEMINI_NOT_CONFIGURED' }
    );
  }

  const modelScope = options?.modelScope || 'default';
  const ordered = getOrderedCandidateKeys(keys, modelScope);
  const startedAt = Date.now();
  let transientCount = 0;
  let lastError: unknown;

  for (let i = 0; i < ordered.length; i++) {
    const elapsed = Date.now() - startedAt;
    if (options?.maxTotalMs && i > 0 && elapsed >= options.maxTotalMs) {
      break;
    }

    const apiKey = ordered[i];
    const keyIndex = keys.indexOf(apiKey);
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const remainingBudget =
      options?.maxTotalMs ? Math.max(2500, options.maxTotalMs - elapsed) : undefined;
    const effectiveTimeoutMs =
      options?.timeoutMs && remainingBudget
        ? Math.min(options.timeoutMs, remainingBudget)
        : options?.timeoutMs ?? remainingBudget;

    const abortSignal =
      effectiveTimeoutMs && effectiveTimeoutMs > 0
        ? AbortSignal.timeout(effectiveTimeoutMs)
        : undefined;

    try {
      const result = await operation(ai, { keyIndex, totalKeys: keys.length, abortSignal });
      keyCooldowns.delete(cooldownSlot(modelScope, apiKey));
      keyCooldowns.delete(cooldownSlot('*', apiKey));
      return result;
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err || '');
      const action = classifyGeminiRetryAction(msg);

      if (action === 'fatal') {
        if (/404|not_found|not found|is not supported|unsupported/i.test(msg)) {
          markGeminiModelUnsupported(modelScope);
        }
        throw err;
      }

      if (action === 'rotate_cooldown') {
        keyCooldowns.set(cooldownSlot(modelScope, apiKey), {
          until: Date.now() + QUOTA_COOLDOWN_MS,
          reason: 'quota',
        });
      } else if (action === 'rotate_auth') {
        markGeminiKeyAuthBlocked(apiKey, 'auth');
      } else if (action === 'retry_transient') {
        keyCooldowns.set(cooldownSlot(modelScope, apiKey), {
          until: Date.now() + 2 * 60 * 1000,
          reason: 'transient',
        });
        transientCount += 1;
        if (options?.maxTransientAttempts && transientCount >= options.maxTransientAttempts) {
          break;
        }
        const remainingAfterFail = options?.maxTotalMs ? options.maxTotalMs - (Date.now() - startedAt) : 5000;
        if (i < ordered.length - 1 && remainingAfterFail > 2000) {
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(String(lastError || 'All Gemini API keys failed.'));
}

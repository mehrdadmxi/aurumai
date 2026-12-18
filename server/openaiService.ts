import type { Language, NewsItem, TimeframeSlot } from '../src/types.ts';
import {
  extractJsonObjectFromModelText,
  parseOptionalPriceLevel,
} from '../src/lib/aiCouncil.ts';
import {
  isExperientialLabsApiKey,
  isFreeAiApiKey,
  isGensparkApiKey,
  maskSecret,
  parseApiKeyPool,
} from '../src/lib/tradingRules.ts';
import { getEnvVar } from './env.ts';

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';

const DEFAULT_GENSPARK_BASE_URLS = [
  'https://www.genspark.ai/api/llm_proxy/v1',
  'https://www.genspark.ai/api/v1',
];
const DEFAULT_GENSPARK_MODEL = 'gpt-4o';

const DEFAULT_EXPERIENTIALLABS_BASE_URL = 'https://api.experientiallabs.ai/v1';
const DEFAULT_EXPERIENTIALLABS_MODEL = 'gpt-4o';

const DEFAULT_FREEAI_BASE_URL = 'https://www.freeai.com/api/v1';
const DEFAULT_FREEAI_MODEL = 'auto/coding:free';

const AUTH_COOLDOWN_MS = 10 * 60 * 1000;
const QUOTA_COOLDOWN_MS = 5 * 60 * 1000;

export type BackupAiProvider = 'GPT' | 'Genspark' | 'ExperientialLabs' | 'FreeAI';

export interface ProviderLifecycleCallbacks {
  onProviderSuccess?: (provider: BackupAiProvider) => void;
  onProviderError?: (provider: BackupAiProvider, message: string) => void;
}

const gptKeyCooldowns = new Map<string, { until: number; reason: string }>();

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '169.254.169.254' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [, a, b] = ipv4Match.map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
  }
  return false;
}

export function resolveProviderBaseUrl(raw: string | undefined, defaultUrl: string): string {
  const candidate = (raw || '').trim();
  if (!candidate) return defaultUrl;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return defaultUrl;
    }
    if (isPrivateOrLocalHostname(parsed.hostname)) {
      return defaultUrl;
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return defaultUrl;
  }
}

function isRootOriginUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    return parsed.pathname === '' || parsed.pathname === '/';
  } catch {
    return false;
  }
}

export function resolveGptBaseUrl(raw?: string): string {
  const resolved = resolveProviderBaseUrl(raw, DEFAULT_OPENAI_BASE_URL);
  if (/^https?:\/\/(?:www\.)?genspark\.ai$/i.test(resolved)) {
    return `${resolved}/api/llm_proxy/v1`;
  }
  return resolved;
}

export function resolveGensparkBaseUrls(raw?: string): string[] {
  const candidate = (raw || '').trim();
  if (candidate) {
    const resolved = resolveProviderBaseUrl(candidate, DEFAULT_GENSPARK_BASE_URLS[0]);
    if (isRootOriginUrl(resolved) && /genspark\.ai/i.test(resolved)) {
      return [`${resolved}/api/llm_proxy/v1`, `${resolved}/api/v1`];
    }
    if (resolved !== DEFAULT_GENSPARK_BASE_URLS[0]) {
      return [resolved, ...DEFAULT_GENSPARK_BASE_URLS];
    }
    return [resolved];
  }
  return [...DEFAULT_GENSPARK_BASE_URLS];
}

export function resolveExperientialLabsBaseUrl(raw?: string): string {
  return resolveProviderBaseUrl(raw, DEFAULT_EXPERIENTIALLABS_BASE_URL);
}

export function resolveFreeAiBaseUrl(raw?: string): string {
  return resolveProviderBaseUrl(raw, DEFAULT_FREEAI_BASE_URL);
}

export function getOpenAiOnlyKeys(): string[] {
  const allOpenAiEnv = parseApiKeyPool(getEnvVar('OPENAI_API_KEY'), getEnvVar('OPENAI_API_KEYS'));
  const customBase = Boolean((getEnvVar('OPENAI_BASE_URL') || '').trim());
  return customBase
    ? allOpenAiEnv
    : allOpenAiEnv.filter(
        (k) => !isGensparkApiKey(k) && !isExperientialLabsApiKey(k) && !isFreeAiApiKey(k)
      );
}

export function getGensparkApiKeys(): string[] {
  const explicitGenspark = parseApiKeyPool(
    getEnvVar('GENSPARK_API_KEY'),
    getEnvVar('GENSPARK_API_KEYS')
  );
  const customOpenAiBase = Boolean((getEnvVar('OPENAI_BASE_URL') || '').trim());
  const openAiInlineGenspark = customOpenAiBase
    ? []
    : parseApiKeyPool(getEnvVar('OPENAI_API_KEY'), getEnvVar('OPENAI_API_KEYS')).filter((k) =>
        isGensparkApiKey(k)
      );

  const seen = new Set<string>();
  const combined: string[] = [];
  for (const key of [...explicitGenspark, ...openAiInlineGenspark]) {
    if (!seen.has(key)) {
      seen.add(key);
      combined.push(key);
    }
  }
  return combined;
}

export function getExperientialLabsApiKeys(): string[] {
  const explicitPrimary = parseApiKeyPool(
    getEnvVar('EXPERIENTIALLABS_API_KEY'),
    getEnvVar('EXPERIENTIALLABS_API_KEYS')
  );
  const explicitShort = parseApiKeyPool(
    getEnvVar('EXPLABS_API_KEY'),
    getEnvVar('EXPLABS_API_KEYS')
  );
  const explicitXpl = parseApiKeyPool(getEnvVar('XPL_API_KEY'), getEnvVar('XPL_API_KEYS'));
  const customOpenAiBase = Boolean((getEnvVar('OPENAI_BASE_URL') || '').trim());
  const openAiInlineXpl = customOpenAiBase
    ? []
    : parseApiKeyPool(getEnvVar('OPENAI_API_KEY'), getEnvVar('OPENAI_API_KEYS')).filter((k) =>
        isExperientialLabsApiKey(k)
      );

  const seen = new Set<string>();
  const combined: string[] = [];
  for (const key of [...explicitPrimary, ...explicitShort, ...explicitXpl, ...openAiInlineXpl]) {
    if (!seen.has(key)) {
      seen.add(key);
      combined.push(key);
    }
  }
  return combined;
}

export function getFreeAiApiKeys(): string[] {
  const explicitFreeAi = parseApiKeyPool(
    getEnvVar('FREEAI_API_KEY'),
    getEnvVar('FREEAI_API_KEYS')
  );
  const customOpenAiBase = Boolean((getEnvVar('OPENAI_BASE_URL') || '').trim());
  const openAiInlineFreeAi = customOpenAiBase
    ? []
    : parseApiKeyPool(getEnvVar('OPENAI_API_KEY'), getEnvVar('OPENAI_API_KEYS')).filter((k) =>
        isFreeAiApiKey(k)
      );

  const seen = new Set<string>();
  const combined: string[] = [];
  for (const key of [...explicitFreeAi, ...openAiInlineFreeAi]) {
    if (!seen.has(key)) {
      seen.add(key);
      combined.push(key);
    }
  }
  return combined;
}

export function getGptApiKeys(): string[] {
  const seen = new Set<string>();
  const combined: string[] = [];
  for (const key of [
    ...getOpenAiOnlyKeys(),
    ...getGensparkApiKeys(),
    ...getExperientialLabsApiKeys(),
    ...getFreeAiApiKeys(),
  ]) {
    if (!seen.has(key)) {
      seen.add(key);
      combined.push(key);
    }
  }
  return combined;
}

const INVALID_MODEL_PLACEHOLDERS = new Set([
  'GPT',
  'OPENAI',
  'CHATGPT',
  'OPENAI_MODEL',
  'MY_OPENAI_MODEL',
  'YOUR_OPENAI_MODEL',
  'GENSPARK',
  'GENSPARK_MODEL',
  'MY_GENSPARK_MODEL',
  'EXPERIENTIALLABS',
  'EXPERIENTIALLABS_MODEL',
  'EXPLABS',
  'EXPLABS_MODEL',
  'XPL',
  'FREEAI',
  'FREEAI_MODEL',
  'DEFAULT',
  'AUTO',
  'NONE',
  'REPLACE_ME',
]);

function normalizeConfiguredModelName(raw: string | undefined, fallback: string): string {
  const trimmed = (raw || '').trim();
  if (
    !trimmed ||
    INVALID_MODEL_PLACEHOLDERS.has(trimmed.toUpperCase()) ||
    /^https?:\/\//i.test(trimmed)
  ) {
    return fallback;
  }
  return trimmed;
}

const discoveredModelCache = new Map<
  string,
  { selectedModel: string; availableModels: string[]; expiresAt: number }
>();

export function getGptModelName(): string {
  return normalizeConfiguredModelName(getEnvVar('OPENAI_MODEL'), DEFAULT_OPENAI_MODEL);
}

export function getGensparkModelName(): string {
  return normalizeConfiguredModelName(getEnvVar('GENSPARK_MODEL'), DEFAULT_GENSPARK_MODEL);
}

export function getExperientialLabsModelName(): string {
  return normalizeConfiguredModelName(
    getEnvVar('EXPERIENTIALLABS_MODEL') || getEnvVar('EXPLABS_MODEL'),
    DEFAULT_EXPERIENTIALLABS_MODEL
  );
}

export function getFreeAiModelName(): string {
  return normalizeConfiguredModelName(getEnvVar('FREEAI_MODEL'), DEFAULT_FREEAI_MODEL);
}

export function getModelNameForProvider(provider: BackupAiProvider): string {
  if (provider === 'Genspark') return getGensparkModelName();
  if (provider === 'ExperientialLabs') return getExperientialLabsModelName();
  if (provider === 'FreeAI') return getFreeAiModelName();
  return getGptModelName();
}

export function clearGptCooldownsForTests(): void {
  gptKeyCooldowns.clear();
  discoveredModelCache.clear();
}

function summarizeKeyPool(
  keys: string[],
  model: string,
  baseUrl: string
): {
  configured: boolean;
  totalKeys: number;
  healthyKeys: number;
  maskedDisplay: string;
  model: string;
  baseUrl: string;
} {
  const now = Date.now();
  const healthy = keys.filter((key) => {
    const cd = gptKeyCooldowns.get(key);
    return !cd || now >= cd.until;
  });

  if (keys.length === 0) {
    return {
      configured: false,
      totalKeys: 0,
      healthyKeys: 0,
      maskedDisplay: 'Not configured',
      model,
      baseUrl,
    };
  }

  const primaryMasked = maskSecret(keys[0]);
  return {
    configured: true,
    totalKeys: keys.length,
    healthyKeys: healthy.length,
    maskedDisplay:
      keys.length > 1 ? `${keys.length} keys (${primaryMasked}) · ${model}` : `${primaryMasked} · ${model}`,
    model,
    baseUrl,
  };
}

export function getOpenAiPoolMaskedSummary() {
  return summarizeKeyPool(
    getOpenAiOnlyKeys(),
    getGptModelName(),
    resolveGptBaseUrl(getEnvVar('OPENAI_BASE_URL'))
  );
}

export function getGensparkPoolMaskedSummary() {
  return summarizeKeyPool(
    getGensparkApiKeys(),
    getGensparkModelName(),
    resolveGensparkBaseUrls(getEnvVar('GENSPARK_BASE_URL'))[0]
  );
}

export function getExperientialLabsPoolMaskedSummary() {
  return summarizeKeyPool(
    getExperientialLabsApiKeys(),
    getExperientialLabsModelName(),
    resolveExperientialLabsBaseUrl(
      getEnvVar('EXPERIENTIALLABS_BASE_URL') || getEnvVar('EXPLABS_BASE_URL')
    )
  );
}

export function getFreeAiPoolMaskedSummary() {
  return summarizeKeyPool(
    getFreeAiApiKeys(),
    getFreeAiModelName(),
    resolveFreeAiBaseUrl(getEnvVar('FREEAI_BASE_URL'))
  );
}

export function getGptPoolMaskedSummary(): {
  configured: boolean;
  totalKeys: number;
  healthyKeys: number;
  maskedDisplay: string;
  model: string;
  baseUrl: string;
} {
  const openAiKeys = getOpenAiOnlyKeys();
  const gensparkKeys = getGensparkApiKeys();
  const xplKeys = getExperientialLabsApiKeys();
  const freeAiKeys = getFreeAiApiKeys();
  if (openAiKeys.length > 0) {
    return getOpenAiPoolMaskedSummary();
  }
  if (gensparkKeys.length > 0) {
    return getGensparkPoolMaskedSummary();
  }
  if (xplKeys.length > 0) {
    return getExperientialLabsPoolMaskedSummary();
  }
  if (freeAiKeys.length > 0) {
    return getFreeAiPoolMaskedSummary();
  }
  return summarizeKeyPool(
    [],
    getGptModelName(),
    resolveGptBaseUrl(getEnvVar('OPENAI_BASE_URL'))
  );
}

interface ChatCompletionMessage {
  role: 'system' | 'user';
  content:
    | string
    | Array<
        | { type: 'text'; text: string }
        | { type: 'image_url'; image_url: { url: string; detail?: 'high' | 'low' | 'auto' } }
      >;
}

interface ProviderCandidate {
  provider: BackupAiProvider;
  apiKey: string;
  baseUrls: string[];
  model: string;
}

function buildFallbackCandidates(options?: {
  requireVision?: boolean;
  includeProviders?: BackupAiProvider[];
  excludeProviders?: BackupAiProvider[];
}): {
  totalConfigured: number;
  healthy: ProviderCandidate[];
} {
  const now = Date.now();
  const openAiModel = getGptModelName();
  const openAiBaseUrl = resolveGptBaseUrl(getEnvVar('OPENAI_BASE_URL'));
  const gensparkModel = getGensparkModelName();
  const gensparkBaseUrls = resolveGensparkBaseUrls(getEnvVar('GENSPARK_BASE_URL'));
  const xplModel = getExperientialLabsModelName();
  const xplBaseUrl = resolveExperientialLabsBaseUrl(
    getEnvVar('EXPERIENTIALLABS_BASE_URL') || getEnvVar('EXPLABS_BASE_URL')
  );
  const freeAiModel = getFreeAiModelName();
  const freeAiBaseUrl = resolveFreeAiBaseUrl(getEnvVar('FREEAI_BASE_URL'));

  const rawCandidates: ProviderCandidate[] = [
    ...getOpenAiOnlyKeys().map((apiKey) => ({
      provider: 'GPT' as const,
      apiKey,
      baseUrls: [openAiBaseUrl],
      model: openAiModel,
    })),
    ...getGensparkApiKeys().map((apiKey) => ({
      provider: 'Genspark' as const,
      apiKey,
      baseUrls: gensparkBaseUrls,
      model: gensparkModel,
    })),
    ...getExperientialLabsApiKeys().map((apiKey) => ({
      provider: 'ExperientialLabs' as const,
      apiKey,
      baseUrls: [xplBaseUrl],
      model: xplModel,
    })),
    ...(options?.requireVision
      ? []
      : getFreeAiApiKeys().map((apiKey) => ({
          provider: 'FreeAI' as const,
          apiKey,
          baseUrls: [freeAiBaseUrl],
          model: freeAiModel,
        }))),
  ];

  const includeSet = options?.includeProviders?.length
    ? new Set<BackupAiProvider>(options.includeProviders)
    : null;
  const excludeSet = options?.excludeProviders?.length
    ? new Set<BackupAiProvider>(options.excludeProviders)
    : null;

  const allCandidates = rawCandidates.filter((c) => {
    if (includeSet && !includeSet.has(c.provider)) return false;
    if (excludeSet && excludeSet.has(c.provider)) return false;
    return true;
  });

  const healthy = allCandidates.filter((c) => {
    const cd = gptKeyCooldowns.get(c.apiKey);
    if (!cd || now >= cd.until) {
      if (cd) gptKeyCooldowns.delete(c.apiKey);
      return true;
    }
    return false;
  });

  return {
    totalConfigured: allCandidates.length,
    healthy,
  };
}

const MODEL_PREFERENCE_ORDER = [
  'gpt-4o',
  'gpt-4o-mini',
  'gpt-4.1',
  'gpt-4.1-mini',
  'gpt-5',
  'gpt-5-mini',
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'claude-3-7-sonnet',
  'claude-3-5-sonnet',
  'claude-sonnet-4',
  'llama-3.3-70b',
  'qwen',
  'deepseek',
];

function selectBestChatModel(availableModels: string[], preferredModel: string): string | null {
  if (availableModels.length === 0) return null;
  const exactPreferred = availableModels.find(
    (m) => m.toLowerCase() === preferredModel.toLowerCase()
  );
  if (exactPreferred) return exactPreferred;

  const nonUtility = availableModels.filter(
    (id) => !/(embed|whisper|tts|dall-e|moderation|transcribe|rerank|realtime|audio|image)/i.test(id)
  );
  const pool = nonUtility.length > 0 ? nonUtility : availableModels;

  for (const pref of MODEL_PREFERENCE_ORDER) {
    const exact = pool.find((id) => id.toLowerCase() === pref);
    if (exact) return exact;
  }
  for (const pref of MODEL_PREFERENCE_ORDER) {
    const partial = pool.find((id) => id.toLowerCase().includes(pref));
    if (partial) return partial;
  }
  return pool[0];
}

export async function discoverAvailableModelAlias(params: {
  baseUrl: string;
  apiKey: string;
  preferredModel: string;
  timeoutMs?: number;
}): Promise<{ selectedModel: string | null; availableModels: string[] }> {
  const cacheKey = `${params.baseUrl}::${params.apiKey}`;
  const cached = discoveredModelCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return { selectedModel: cached.selectedModel, availableModels: cached.availableModels };
  }

  try {
    const res = await fetch(`${params.baseUrl}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${params.apiKey}` },
      signal: AbortSignal.timeout(params.timeoutMs ?? 5_000),
    });
    if (!res.ok) {
      return { selectedModel: null, availableModels: [] };
    }
    const payload = (await res.json().catch(() => ({}))) as {
      data?: Array<{ id?: string }>;
    };
    const ids = Array.isArray(payload.data)
      ? payload.data
          .map((item) => (typeof item?.id === 'string' ? item.id.trim() : ''))
          .filter(Boolean)
      : [];
    const selected = selectBestChatModel(ids, params.preferredModel);
    if (selected) {
      discoveredModelCache.set(cacheKey, {
        selectedModel: selected,
        availableModels: ids,
        expiresAt: Date.now() + 10 * 60 * 1000,
      });
    }
    return { selectedModel: selected, availableModels: ids };
  } catch {
    return { selectedModel: null, availableModels: [] };
  }
}

async function requestChatCompletion(params: {
  endpoint: string;
  apiKey: string;
  model: string;
  messages: ChatCompletionMessage[];
  temperature: number;
  maxTokens?: number;
  timeoutMs: number;
  useResponseFormat: boolean;
}): Promise<Response> {
  return fetch(params.endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${params.apiKey}`,
    },
    body: JSON.stringify({
      model: params.model,
      messages: params.messages,
      ...(params.useResponseFormat ? { response_format: { type: 'json_object' } } : {}),
      temperature: params.temperature,
      ...(params.maxTokens ? { max_tokens: params.maxTokens } : {}),
    }),
    signal: AbortSignal.timeout(params.timeoutMs),
  });
}

async function callGptChatJson<T>(params: {
  messages: ChatCompletionMessage[];
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
  requireVision?: boolean;
  includeProviders?: BackupAiProvider[];
  excludeProviders?: BackupAiProvider[];
  callbacks?: ProviderLifecycleCallbacks;
}): Promise<T> {
  const { totalConfigured, healthy } = buildFallbackCandidates({
    requireVision: params.requireVision,
    includeProviders: params.includeProviders,
    excludeProviders: params.excludeProviders,
  });
  if (totalConfigured === 0) {
    throw Object.assign(
      new Error(
        'Backup AI API is not configured (missing OPENAI_API_KEY, GENSPARK_API_KEY, EXPERIENTIALLABS_API_KEY, or FREEAI_API_KEY in server secrets).'
      ),
      { code: 'GPT_NOT_CONFIGURED' }
    );
  }

  if (healthy.length === 0) {
    const earliest = Array.from(gptKeyCooldowns.values()).sort((a, b) => a.until - b.until)[0];
    throw new Error(
      `Backup AI key cooldown active (${earliest?.reason || 'rate/auth limit'}). Retry after updating OPENAI_API_KEY, GENSPARK_API_KEY, EXPERIENTIALLABS_API_KEY, or FREEAI_API_KEY.`
    );
  }

  const baseTimeoutMs = params.timeoutMs ?? 20_000;
  const temperature = params.temperature ?? 0.2;
  let lastError: unknown;
  const providerErrors: string[] = [];

  for (const candidate of healthy) {
    let providerFailed = false;
    // FreeAI reasoning models (e.g. nemotron-3.5-lightning-free) spend initial tokens on reasoning
    // before emitting message.content, so ensure generous max_tokens & timeout budgets.
    const effectiveMaxTokens =
      candidate.provider === 'FreeAI'
        ? Math.max(params.maxTokens ?? 750, 750)
        : params.maxTokens;
    const timeoutMs =
      candidate.provider === 'FreeAI' ? Math.max(baseTimeoutMs, 18_000) : baseTimeoutMs;

    for (const baseUrl of candidate.baseUrls) {
      const endpoint = `${baseUrl}/chat/completions`;
      const cachedDiscovery = discoveredModelCache.get(`${baseUrl}::${candidate.apiKey}`);
      let activeModel =
        cachedDiscovery && Date.now() < cachedDiscovery.expiresAt
          ? cachedDiscovery.selectedModel
          : candidate.model;
      let useResponseFormat = true;
      let retriedModelDiscovery = false;

      try {
        let res = await requestChatCompletion({
          endpoint,
          apiKey: candidate.apiKey,
          model: activeModel,
          messages: params.messages,
          temperature,
          maxTokens: effectiveMaxTokens,
          timeoutMs,
          useResponseFormat,
        });

        // Recover gracefully from response_format incompatibility or ungranted model aliases
        for (let recoveryPass = 0; recoveryPass < 2 && !res.ok; recoveryPass++) {
          const errPreview = await res.clone().text().catch(() => '');
          if (
            (res.status === 400 || res.status === 422) &&
            useResponseFormat &&
            /response_format|json_object/i.test(errPreview)
          ) {
            useResponseFormat = false;
            res = await requestChatCompletion({
              endpoint,
              apiKey: candidate.apiKey,
              model: activeModel,
              messages: params.messages,
              temperature,
              maxTokens: effectiveMaxTokens,
              timeoutMs,
              useResponseFormat,
            });
            continue;
          }

          if (
            !retriedModelDiscovery &&
            (res.status === 400 || res.status === 403 || res.status === 404) &&
            /model_not_granted|model_not_found|invalid_model|does not exist|not granted|not supported|not allowed|unknown model|invalid model|available models/i.test(
              errPreview
            )
          ) {
            retriedModelDiscovery = true;
            const discovery = await discoverAvailableModelAlias({
              baseUrl,
              apiKey: candidate.apiKey,
              preferredModel: activeModel,
              timeoutMs: Math.min(timeoutMs, 5_000),
            });
            if (discovery.selectedModel && discovery.selectedModel !== activeModel) {
              activeModel = discovery.selectedModel;
              res = await requestChatCompletion({
                endpoint,
                apiKey: candidate.apiKey,
                model: activeModel,
                messages: params.messages,
                temperature,
                maxTokens: effectiveMaxTokens,
                timeoutMs,
                useResponseFormat,
              });
              continue;
            }
          }
          break;
        }

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          if (res.status === 404 && baseUrl !== candidate.baseUrls[candidate.baseUrls.length - 1]) {
            lastError = new Error(`${candidate.provider} endpoint ${endpoint} returned HTTP 404`);
            continue;
          }
          if (res.status === 401 || res.status === 403) {
            gptKeyCooldowns.set(candidate.apiKey, {
              until: Date.now() + AUTH_COOLDOWN_MS,
              reason: `HTTP ${res.status}`,
            });
            const msg = `${candidate.provider} API returned HTTP ${res.status}: ${errText.slice(0, 220)}`;
            providerFailed = true;
            throw new Error(msg);
          }
          if (res.status === 429) {
            gptKeyCooldowns.set(candidate.apiKey, {
              until: Date.now() + QUOTA_COOLDOWN_MS,
              reason: 'HTTP 429',
            });
            const msg = `${candidate.provider} API returned HTTP 429: ${errText.slice(0, 220)}`;
            providerFailed = true;
            throw new Error(msg);
          }
          const msg = `${candidate.provider} API returned HTTP ${res.status}: ${errText.slice(0, 220)}`;
          throw new Error(msg);
        }

        const payload = (await res.json()) as {
          choices?: Array<{ message?: { content?: string | null; reasoning?: string | null } }>;
        };
        const msgObj = payload.choices?.[0]?.message;
        const rawContent =
          typeof msgObj?.content === 'string' && msgObj.content.trim()
            ? msgObj.content
            : typeof msgObj?.reasoning === 'string' &&
                msgObj.reasoning.includes('{') &&
                msgObj.reasoning.includes('}')
              ? msgObj.reasoning
              : '';
        if (!rawContent) {
          throw new Error(`${candidate.provider} API returned empty message content.`);
        }
        gptKeyCooldowns.delete(candidate.apiKey);
        params.callbacks?.onProviderSuccess?.(candidate.provider);
        try {
          return extractJsonObjectFromModelText(rawContent) as T;
        } catch {
          throw new Error(
            `${candidate.provider} API returned non-JSON response: ${rawContent.slice(0, 140)}`
          );
        }
      } catch (err) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        providerErrors.push(msg);
        params.callbacks?.onProviderError?.(candidate.provider, msg);
        if (providerFailed) break;
      }
    }
  }

  if (providerErrors.length > 1) {
    throw new Error(providerErrors.join(' | '));
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(String(lastError || 'All configured backup AI API keys failed.'));
}

export async function analyzeChartsWithGpt(params: {
  charts: Array<{ timeframe: TimeframeSlot; mimeType: string; dataUrl: string }>;
  systemInstruction: string;
  userPrompt: string;
  callbacks?: ProviderLifecycleCallbacks;
}): Promise<Record<string, unknown>> {
  const imageContent: ChatCompletionMessage['content'] = [];
  for (const chart of params.charts) {
    imageContent.push({
      type: 'text',
      text: `Chart (${chart.timeframe})`,
    });
    imageContent.push({
      type: 'image_url',
      image_url: {
        url: chart.dataUrl,
        detail: 'high',
      },
    });
  }
  imageContent.push({
    type: 'text',
    text: `${params.userPrompt}

Return a single valid JSON object matching this exact top-level structure:
{
  "finalDecision": "BUY" | "SELL" | "NO TRADE",
  "marketDirection": "string",
  "chartInspections": [{ "timeframeSlot": "1H" | "15M" | "5M", "isFinancialChart": true, "detectedSymbol": "XAUUSD", "isXauusdOrGold": true, "detectedTimeframe": "1H", "matchesSelectedSlot": true, "isReadable": true, "priceAxisVisible": true, "timeAxisVisible": true, "visibleIndicators": [], "appearsIncompleteOrStale": false, "extractedCurrentPrice": null, "notes": "string" }],
  "analysis1H": { "mainTrend": "", "marketStructure": "", "importantLevels": "", "technicalObservations": "" },
  "analysis15M": { "marketStructure": "", "liquidity": "", "bosChochMss": "", "fvgOrderBlocks": "", "importantLevels": "" },
  "analysis5M": { "entryConfirmation": "", "candlestickConfirmation": "", "entryZone": "", "setupValidity": "" },
  "tradingPlan": { "entryZone": "", "entryPrice": null, "stopLoss": null, "takeProfit1": null, "takeProfit2": null, "takeProfit3": null, "entryTimeframe": "5M", "invalidationLevel": "", "invalidationPrice": null, "plannedVsCurrentNote": "" },
  "scores": { "priceAction": 7, "marketStructure": 7, "volume": null, "candlestickConfirmation": 7, "multiTimeframeAlignment": 7, "fundamentalContext": null, "explanations": { "priceAction": "", "marketStructure": "", "volume": "", "candlestickConfirmation": "", "multiTimeframeAlignment": "", "fundamentalContext": "" } },
  "fundamentalContext": { "relevantEvents": "", "newsImpact": "", "usdContext": "", "riskConditions": "" },
  "setupInvalidation": "",
  "detailedExplanation": { "decisionReason": "", "supportingConfirmations": "", "timeframeAlignment": "", "invalidationConditions": "", "priceProximityCheck": "" }
}`,
  });

  return callGptChatJson<Record<string, unknown>>({
    messages: [
      { role: 'system', content: params.systemInstruction },
      { role: 'user', content: imageContent },
    ],
    timeoutMs: 30_000,
    temperature: 0.15,
    maxTokens: 2600,
    requireVision: true,
    callbacks: params.callbacks,
  });
}

export async function reviewAnalysisWithGpt(params: {
  language: Language;
  decision: string;
  marketDirection: string;
  entryPrice: number | null;
  stopLoss: number | null;
  takeProfit1: number | null;
  rrRatio: number | null;
  goldReferencePrice: number | null;
  newsSummary: string;
  timeframeSummary: string;
  includeProviders?: BackupAiProvider[];
  excludeProviders?: BackupAiProvider[];
  callbacks?: ProviderLifecycleCallbacks;
}): Promise<{
  alignmentConfirmed: boolean;
  verificationNote: string;
  riskAdvisory: string;
  recommendedEntry?: number | null;
  recommendedStopLoss?: number | null;
  recommendedTakeProfit?: number | null;
}> {
  const langRule =
    params.language === 'fa'
      ? 'Write verificationNote and riskAdvisory concisely in professional Persian (Farsi) trading terminology, integrating BOTH technical structure and fundamental news impact to verify/optimize the best Entry, Stop Loss, and Take Profit.'
      : 'Write verificationNote and riskAdvisory concisely in institutional English trading terminology, integrating BOTH technical structure and fundamental news impact to verify/optimize the best Entry, Stop Loss, and Take Profit.';

  const parsed = await callGptChatJson<{
    alignmentConfirmed?: boolean;
    verificationNote?: string;
    riskAdvisory?: string;
    recommendedEntry?: unknown;
    recommendedStopLoss?: unknown;
    recommendedTakeProfit?: unknown;
  }>({
    messages: [
      {
        role: 'system',
        content:
          'You are a senior XAUUSD institutional Technical + Fundamental Strategist and Risk Specialist. Based on the multi-timeframe technical structure and macroeconomic news context, verify or refine the optimal Entry, Stop Loss, and Take Profit (Exit) levels. Return ONLY valid JSON with keys: alignmentConfirmed (boolean), verificationNote (string covering technical+fundamental alignment and optimal Entry/SL/TP), riskAdvisory (string), recommendedEntry (number or null), recommendedStopLoss (number or null), recommendedTakeProfit (number or null).',
      },
      {
        role: 'user',
        content: `${langRule}
Trade Plan to Cross-Check:
- Decision: ${params.decision}
- Direction Summary: ${params.marketDirection}
- Proposed Entry: ${params.entryPrice ?? 'N/A'}, SL: ${params.stopLoss ?? 'N/A'}, TP1: ${params.takeProfit1 ?? 'N/A'}, RR: ${params.rrRatio ? params.rrRatio.toFixed(2) : 'N/A'}
- GoldAPI Reference: ${params.goldReferencePrice ?? 'Unavailable'}
- Multi-Timeframe Technical Context: ${params.timeframeSummary}
- Macro & Fundamental News Context: ${params.newsSummary}`,
      },
    ],
    timeoutMs: 9_000,
    temperature: 0.2,
    maxTokens: 520,
    includeProviders: params.includeProviders,
    excludeProviders: params.excludeProviders,
    callbacks: params.callbacks,
  });

  const recommendedEntry = parseOptionalPriceLevel(parsed.recommendedEntry);
  const recommendedStopLoss = parseOptionalPriceLevel(parsed.recommendedStopLoss);
  const recommendedTakeProfit = parseOptionalPriceLevel(parsed.recommendedTakeProfit);

  return {
    alignmentConfirmed: Boolean(parsed.alignmentConfirmed),
    verificationNote: String(parsed.verificationNote || '').trim(),
    riskAdvisory: String(parsed.riskAdvisory || '').trim(),
    ...(recommendedEntry !== null ? { recommendedEntry } : {}),
    ...(recommendedStopLoss !== null ? { recommendedStopLoss } : {}),
    ...(recommendedTakeProfit !== null ? { recommendedTakeProfit } : {}),
  };
}

export async function translateNewsWithGpt(
  items: NewsItem[],
  callbacks?: ProviderLifecycleCallbacks
): Promise<Array<{ id: string; headlineFa: string; summaryFa?: string }>> {
  if (items.length === 0) return [];
  const inputPayload = items.map((item) => ({
    id: item.id,
    headline: item.headline,
    summary: (item.summary || '').slice(0, 180),
  }));

  const parsed = await callGptChatJson<{
    translations?: Array<{ id?: string; headlineFa?: string; summaryFa?: string }>;
  }>({
    messages: [
      {
        role: 'system',
        content:
          'You are a professional financial translator specializing in macroeconomics, Federal Reserve policy, inflation, and XAUUSD gold news. Translate into fluent Persian (Farsi) keeping financial tickers (XAUUSD, FOMC, CPI, PCE, NFP, DXY, Fed) accurate. Return valid JSON: {"translations":[{"id":"...","headlineFa":"...","summaryFa":"..."}]}.',
      },
      {
        role: 'user',
        content: `Translate each item accurately:\n${JSON.stringify(inputPayload)}`,
      },
    ],
    timeoutMs: 8_000,
    temperature: 0.1,
    maxTokens: 1500,
    callbacks,
  });

  if (!Array.isArray(parsed.translations)) {
    return [];
  }

  return parsed.translations
    .filter((entry) => typeof entry?.id === 'string' && typeof entry?.headlineFa === 'string' && entry.headlineFa.trim().length > 0)
    .map((entry) => ({
      id: entry.id!.trim(),
      headlineFa: entry.headlineFa!.trim(),
      ...(entry.summaryFa?.trim() ? { summaryFa: entry.summaryFa.trim() } : {}),
    }));
}

export async function synthesizeReportJsonWithFreeAi(params: {
  systemPrompt: string;
  userPrompt: string;
  timeoutMs?: number;
}): Promise<Record<string, unknown>> {
  return callGptChatJson<Record<string, unknown>>({
    messages: [
      { role: 'system', content: params.systemPrompt },
      { role: 'user', content: params.userPrompt },
    ],
    timeoutMs: params.timeoutMs ?? 12_000,
    temperature: 0.15,
    maxTokens: 1850,
    includeProviders: ['FreeAI'],
  });
}

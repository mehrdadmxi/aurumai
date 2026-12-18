export interface CloudflareAiRuntimeBinding {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

export interface RequestEnvSnapshot {
  envMap: Map<string, string>;
  aiBinding: CloudflareAiRuntimeBinding | null;
}

interface AsyncLocalStorageLike<T> {
  getStore(): T | undefined;
  run<R>(store: T, callback: () => R): R;
}

function createRequestStorage(): AsyncLocalStorageLike<RequestEnvSnapshot> | null {
  try {
    const proc = (
      globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }
    ).process;
    const mod = proc?.getBuiltinModule?.('node:async_hooks') as
      | { AsyncLocalStorage?: new <T>() => AsyncLocalStorageLike<T> }
      | undefined;
    if (mod && typeof mod.AsyncLocalStorage === 'function') {
      return new mod.AsyncLocalStorage<RequestEnvSnapshot>();
    }
  } catch {
    // AsyncLocalStorage unavailable in pure browser runtime
  }
  return null;
}

const requestEnvStorage = createRequestStorage();
const runtimeEnv = new Map<string, string>();
let runtimeAiBinding: CloudflareAiRuntimeBinding | null = null;

function isAiBinding(val: unknown): val is CloudflareAiRuntimeBinding {
  return (
    Boolean(val) &&
    typeof val === 'object' &&
    typeof (val as { run?: unknown }).run === 'function'
  );
}

const KNOWN_ENV_KEYS = [
  'GEMINI_API_KEY',
  'GEMINI_API_KEYS',
  'GOOGLE_API_KEY',
  'GOOGLE_GEMINI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GOOGLE_AI_API_KEY',
  'GOOGLE_AI_STUDIO_API_KEY',
  'AI_STUDIO_API_KEY',
  'GEMINI_KEY',
  'GEMINI_API',
  'VITE_GEMINI_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_API_KEYS',
  'OPENAI_MODEL',
  'OPENAI_BASE_URL',
  'GENSPARK_API_KEY',
  'GENSPARK_API_KEYS',
  'GENSPARK_MODEL',
  'GENSPARK_BASE_URL',
  'EXPERIENTIALLABS_API_KEY',
  'EXPERIENTIALLABS_API_KEYS',
  'EXPLABS_API_KEY',
  'EXPLABS_API_KEYS',
  'XPL_API_KEY',
  'XPL_API_KEYS',
  'EXPERIENTIALLABS_MODEL',
  'EXPLABS_MODEL',
  'EXPERIENTIALLABS_BASE_URL',
  'EXPLABS_BASE_URL',
  'FREEAI_API_KEY',
  'FREEAI_API_KEYS',
  'FREEAI_MODEL',
  'FREEAI_BASE_URL',
  'CLOUDFLARE_ACCOUNT_ID',
  'CF_ACCOUNT_ID',
  'CLOUDFLARE_API_TOKEN',
  'CF_API_TOKEN',
  'CLOUDFLARE_AI_TOKEN',
  'CLOUDFLARE_AI_GATEWAY_URL',
  'GOLDAPI_API_KEY',
  'APIFY_API_TOKEN',
  'APIFY_ACTOR_ID',
  'XAUS_SPOT_URL',
  'GOLD_SPOT_URL',
  'MARKETAUX_API_KEY',
  'MARKETAUX_API_KEYS',
  'NEWS_API_KEY',
  'NEWS_RSS_URLS',
  'NEWS_RSS_URLS2',
  'NEWS_RSS_URLS3',
  'NEWS_RSS_URLS4',
  'ADMIN_USERNAME',
  'ADMIN_PASSWORD',
  'ADMIN_SECRET',
  'FIREBASE_AUTH_UPSTREAM',
] as const;

const KNOWN_ENV_UPPER_SET = new Set<string>(KNOWN_ENV_KEYS);

const ENV_PLACEHOLDERS = new Set([
  'MY_GEMINI_API_KEY',
  'YOUR_GEMINI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'YOUR_GOOGLE_API_KEY',
  'MY_OPENAI_API_KEY',
  'YOUR_OPENAI_API_KEY',
  'OPENAI_API_KEY',
  'MY_FREEAI_API_KEY',
  'YOUR_FREEAI_API_KEY',
  'FREEAI_API_KEY',
  'MY_GOLDAPI_API_KEY',
  'MY_APIFY_API_TOKEN',
  'MY_NEWS_API_KEY',
  'MY_MARKETAUX_API_KEY',
  'REPLACE_ME',
]);

function isUsableEnvValue(val: string | undefined): val is string {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  return !ENV_PLACEHOLDERS.has(trimmed.toUpperCase());
}

function recordEnvEntry(target: Map<string, string>, rawKey: string, value: unknown): void {
  if (typeof value !== 'string') return;
  target.set(rawKey, value);
  const trimmed = rawKey.trim();
  if (trimmed && trimmed !== rawKey) {
    target.set(trimmed, value);
  }
  const upper = trimmed.toUpperCase();
  if (upper && KNOWN_ENV_UPPER_SET.has(upper) && !target.has(upper)) {
    target.set(upper, value);
  }
}

function extractEnvSnapshot(env?: Record<string, unknown>): RequestEnvSnapshot {
  const envMap = new Map<string, string>();
  let aiBinding: CloudflareAiRuntimeBinding | null = null;

  if (env) {
    for (const [key, value] of Object.entries(env)) {
      recordEnvEntry(envMap, key, value);
    }
    try {
      for (const symOrKey of Reflect.ownKeys(env)) {
        if (typeof symOrKey === 'string') {
          recordEnvEntry(envMap, symOrKey, env[symOrKey]);
        }
      }
    } catch {
      // Ignore proxy Reflect errors
    }
    for (const knownKey of KNOWN_ENV_KEYS) {
      if (!envMap.has(knownKey)) {
        try {
          const directVal = env[knownKey];
          if (typeof directVal === 'string') {
            recordEnvEntry(envMap, knownKey, directVal);
          }
        } catch {
          // Ignore getter errors
        }
      }
    }
    try {
      if (isAiBinding(env.AI)) {
        aiBinding = env.AI;
      }
    } catch {
      // Ignore AI binding lookup errors
    }
  }

  return { envMap, aiBinding };
}

export function syncRuntimeEnv(env?: Record<string, unknown>): void {
  if (!env) return;
  const snap = extractEnvSnapshot(env);
  for (const [key, value] of snap.envMap.entries()) {
    runtimeEnv.set(key, value);
  }
  if (snap.aiBinding) {
    runtimeAiBinding = snap.aiBinding;
  }
}

export function runWithRequestEnv<T>(env: Record<string, unknown> | undefined, fn: () => T): T {
  const snap = extractEnvSnapshot(env);
  syncRuntimeEnv(env);
  if (requestEnvStorage) {
    return requestEnvStorage.run(snap, fn);
  }
  return fn();
}

export function captureRequestEnvSnapshot(): RequestEnvSnapshot {
  const active = requestEnvStorage?.getStore();
  if (active) {
    return {
      envMap: new Map(active.envMap),
      aiBinding: active.aiBinding,
    };
  }
  return {
    envMap: new Map(runtimeEnv),
    aiBinding: runtimeAiBinding,
  };
}

export function runWithCapturedEnv<T>(snapshot: RequestEnvSnapshot, fn: () => T): T {
  if (requestEnvStorage) {
    return requestEnvStorage.run(snapshot, fn);
  }
  return fn();
}

export function setAiBindingForTests(binding: CloudflareAiRuntimeBinding | null): void {
  runtimeAiBinding = binding;
}

export function getAiBinding(): CloudflareAiRuntimeBinding | null {
  const scoped = requestEnvStorage?.getStore();
  if (scoped?.aiBinding) {
    return scoped.aiBinding;
  }
  return runtimeAiBinding;
}

export function clearRuntimeEnvForTests(): void {
  runtimeEnv.clear();
  runtimeAiBinding = null;
}

export function getEnvVar(key: string): string | undefined {
  let procVal: string | undefined;
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    const raw = proc?.env?.[key];
    if (typeof raw === 'string') {
      procVal = raw;
    }
  } catch {
    // process.env unavailable or proxy trap error
  }
  const scopedVal = requestEnvStorage?.getStore()?.envMap.get(key);
  const runtimeVal = runtimeEnv.get(key);

  if (isUsableEnvValue(scopedVal)) {
    return scopedVal;
  }
  if (isUsableEnvValue(procVal)) {
    return procVal;
  }
  if (isUsableEnvValue(runtimeVal)) {
    return runtimeVal;
  }
  return scopedVal !== undefined ? scopedVal : procVal !== undefined ? procVal : runtimeVal;
}

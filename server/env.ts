export interface CloudflareAiRuntimeBinding {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

const runtimeEnv = new Map<string, string>();
let runtimeAiBinding: CloudflareAiRuntimeBinding | null = null;

function isAiBinding(val: unknown): val is CloudflareAiRuntimeBinding {
  return (
    Boolean(val) &&
    typeof val === 'object' &&
    typeof (val as { run?: unknown }).run === 'function'
  );
}

export function syncRuntimeEnv(env?: Record<string, unknown>): void {
  if (!env) return;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') {
      runtimeEnv.set(key, value);
    }
  }
  if (isAiBinding(env.AI)) {
    runtimeAiBinding = env.AI;
  }
}

export function setAiBindingForTests(binding: CloudflareAiRuntimeBinding | null): void {
  runtimeAiBinding = binding;
}

export function getAiBinding(): CloudflareAiRuntimeBinding | null {
  return runtimeAiBinding;
}

const ENV_PLACEHOLDERS = new Set([
  'MY_GEMINI_API_KEY',
  'YOUR_GEMINI_API_KEY',
  'GEMINI_API_KEY',
  'MY_OPENAI_API_KEY',
  'YOUR_OPENAI_API_KEY',
  'OPENAI_API_KEY',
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

export function clearRuntimeEnvForTests(): void {
  runtimeEnv.clear();
  runtimeAiBinding = null;
}

export function getEnvVar(key: string): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  const procVal =
    proc?.env && Object.prototype.hasOwnProperty.call(proc.env, key)
      ? proc.env[key]
      : undefined;
  const runtimeVal = runtimeEnv.get(key);

  if (isUsableEnvValue(procVal)) {
    return procVal;
  }
  if (isUsableEnvValue(runtimeVal)) {
    return runtimeVal;
  }
  return procVal !== undefined ? procVal : runtimeVal;
}

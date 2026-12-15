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

export function getEnvVar(key: string): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  if (proc?.env && Object.prototype.hasOwnProperty.call(proc.env, key)) {
    return proc.env[key];
  }
  return runtimeEnv.get(key);
}

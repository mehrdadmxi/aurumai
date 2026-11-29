const runtimeEnv = new Map<string, string>();

export function syncRuntimeEnv(env?: Record<string, unknown>): void {
  if (!env) return;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') {
      runtimeEnv.set(key, value);
    }
  }
}

export function getEnvVar(key: string): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  if (proc?.env && Object.prototype.hasOwnProperty.call(proc.env, key)) {
    return proc.env[key];
  }
  return runtimeEnv.get(key);
}

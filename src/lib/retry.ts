export interface RetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  operationName?: string;
  shouldRetry?: (error: unknown, attempt: number) => boolean;
  onRetry?: (info: {
    operationName: string;
    attempt: number;
    maxAttempts: number;
    delayMs: number;
    error: unknown;
  }) => void;
  sleep?: (ms: number) => Promise<void>;
}

const NON_RETRYABLE_CODES = new Set([
  'auth/popup-closed-by-user',
  'auth/popup-blocked',
  'auth/cancelled-popup-request',
  'auth/unauthorized-domain',
  'auth/operation-not-allowed',
  'auth/operation-not-supported-in-this-environment',
  'auth/invalid-api-key',
  'auth/invalid-credential',
  'auth/user-disabled',
  'auth/unverified-email',
  'auth/account-exists-with-different-credential',
  'auth/web-storage-unsupported',
  'permission-denied',
  'invalid-argument',
  'already-exists',
  'not-found',
  'failed-precondition',
  'unauthenticated',
  'redirect_uri_mismatch',
  'access_denied',
  'org_internal',
  'admin_policy_enforced',
]);

const TRANSIENT_CODES = new Set([
  'auth/network-request-failed',
  'unavailable',
  'deadline-exceeded',
  'aborted',
  'resource-exhausted',
  'econnreset',
  'etimedout',
  'enotfound',
  'econnrefused',
  'eai_again',
  'epipe',
  'und_err_connect_timeout',
  'und_err_headers_timeout',
  'und_err_socket',
]);

const TRANSIENT_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

export class TransientHttpStatusError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'TransientHttpStatusError';
    this.status = status;
  }
}

export function extractErrorDiagnostics(error: unknown): {
  code: string | null;
  status: number | null;
  name: string;
  message: string;
} {
  if (!error || typeof error !== 'object') {
    const rawMsg = typeof error === 'string' ? error : String(error ?? '');
    const codeMatch = rawMsg.match(
      /auth\/[a-z0-9-]+|permission-denied|unavailable|deadline-exceeded|failed-precondition/i
    );
    return {
      code: codeMatch ? codeMatch[0].toLowerCase() : null,
      status: null,
      name: typeof error,
      message: rawMsg,
    };
  }

  const record = error as {
    code?: unknown;
    status?: unknown;
    name?: unknown;
    message?: unknown;
    cause?: unknown;
  };

  let code =
    typeof record.code === 'string' && record.code.trim()
      ? record.code.trim().toLowerCase()
      : null;

  const status =
    typeof record.status === 'number' && Number.isFinite(record.status) ? record.status : null;
  const name = typeof record.name === 'string' ? record.name : 'Error';
  const message = typeof record.message === 'string' ? record.message : String(error);

  if (!code && message) {
    try {
      const parsed = JSON.parse(message) as { error?: unknown };
      if (typeof parsed.error === 'string') {
        const innerMatch = parsed.error.match(
          /auth\/[a-z0-9-]+|permission-denied|unavailable|deadline-exceeded|failed-precondition/i
        );
        if (innerMatch) code = innerMatch[0].toLowerCase();
      }
    } catch {
      // Not a JSON-wrapped error
    }

    if (!code) {
      const msgMatch = message.match(
        /auth\/[a-z0-9-]+|permission-denied|unavailable|deadline-exceeded|failed-precondition/i
      );
      if (msgMatch) code = msgMatch[0].toLowerCase();
    }
  }

  if (!code && record.cause && typeof record.cause === 'object') {
    const causeCode = (record.cause as { code?: unknown }).code;
    if (typeof causeCode === 'string' && causeCode.trim()) {
      code = causeCode.trim().toLowerCase();
    }
  }

  return { code, status, name, message };
}

export function isTransientGoogleNetworkError(error: unknown): boolean {
  const { code, status, name, message } = extractErrorDiagnostics(error);

  if (code && NON_RETRYABLE_CODES.has(code)) {
    return false;
  }

  if (status !== null) {
    if (status >= 400 && status < 500 && !TRANSIENT_HTTP_STATUSES.has(status)) {
      return false;
    }
    if (TRANSIENT_HTTP_STATUSES.has(status)) {
      return true;
    }
  }

  if (code && TRANSIENT_CODES.has(code)) {
    return true;
  }

  if (name === 'TimeoutError' || name === 'AbortError') {
    return true;
  }

  const lowerMsg = message.toLowerCase();
  return (
    lowerMsg.includes('failed to fetch') ||
    lowerMsg.includes('fetch failed') ||
    lowerMsg.includes('networkerror') ||
    lowerMsg.includes('network request failed') ||
    lowerMsg.includes('network timeout') ||
    lowerMsg.includes('load failed') ||
    lowerMsg.includes('the client is offline') ||
    lowerMsg.includes('econnreset') ||
    lowerMsg.includes('etimedout') ||
    lowerMsg.includes('socket hang up')
  );
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function computeBackoffDelayMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  jitterRatio: number
): number {
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
  if (jitterRatio <= 0) return Math.round(exponential);
  const jitterOffset = (Math.random() * 2 - 1) * exponential * jitterRatio;
  return Math.max(25, Math.round(exponential + jitterOffset));
}

export async function retryWithBackoff<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryOptions = {}
): Promise<T> {
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 3));
  const baseDelayMs = Math.max(25, options.baseDelayMs ?? 350);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 4000);
  const jitterRatio = options.jitterRatio ?? 0.25;
  const operationName = options.operationName || 'google-api-call';
  const shouldRetry = options.shouldRetry ?? isTransientGoogleNetworkError;
  const sleep = options.sleep ?? defaultSleep;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      const canRetry = attempt < maxAttempts && shouldRetry(error, attempt);
      if (!canRetry) {
        throw error;
      }
      const delayMs = computeBackoffDelayMs(attempt, baseDelayMs, maxDelayMs, jitterRatio);
      options.onRetry?.({
        operationName,
        attempt,
        maxAttempts,
        delayMs,
        error,
      });
      await sleep(delayMs);
    }
  }

  throw lastError;
}

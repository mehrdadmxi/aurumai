import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractErrorDiagnostics,
  isTransientGoogleNetworkError,
  retryWithBackoff,
  TransientHttpStatusError,
} from './retry.ts';

test('isTransientGoogleNetworkError retries transient network/5xx/429 errors and fails fast on user/auth errors', () => {
  assert.equal(
    isTransientGoogleNetworkError(
      Object.assign(new Error('Network failed'), { code: 'auth/network-request-failed' })
    ),
    true
  );
  assert.equal(
    isTransientGoogleNetworkError(
      Object.assign(new Error('Service unavailable'), { code: 'unavailable' })
    ),
    true
  );
  assert.equal(isTransientGoogleNetworkError(new TypeError('Failed to fetch')), true);
  assert.equal(
    isTransientGoogleNetworkError(new TransientHttpStatusError('Upstream 503', 503)),
    true
  );
  assert.equal(
    isTransientGoogleNetworkError(Object.assign(new Error('Rate limit'), { status: 429 })),
    true
  );

  // Non-retryable user/permission/auth errors
  assert.equal(
    isTransientGoogleNetworkError(
      Object.assign(new Error('Popup closed'), { code: 'auth/popup-closed-by-user' })
    ),
    false
  );
  assert.equal(
    isTransientGoogleNetworkError(
      Object.assign(new Error('Domain unauthorized'), { code: 'auth/unauthorized-domain' })
    ),
    false
  );
  assert.equal(
    isTransientGoogleNetworkError(
      new Error(
        JSON.stringify({
          error: 'Missing or insufficient permissions (permission-denied)',
          operationType: 'get',
          path: 'users/abc',
        })
      )
    ),
    false
  );
  assert.equal(
    isTransientGoogleNetworkError(Object.assign(new Error('Unauthorized'), { status: 401 })),
    false
  );
});

test('extractErrorDiagnostics unwraps JSON FirestoreErrorInfo strings', () => {
  const err = new Error(
    JSON.stringify({
      error: 'Cloud Firestore backend unavailable (unavailable)',
      operationType: 'get',
      path: 'users/uid-1',
    })
  );
  const diag = extractErrorDiagnostics(err);
  assert.equal(diag.code, 'unavailable');
});

test('retryWithBackoff retries transient errors with exponential delays and succeeds', async () => {
  let attempts = 0;
  const delays: number[] = [];

  const result = await retryWithBackoff(
    async () => {
      attempts += 1;
      if (attempts < 3) {
        throw Object.assign(new Error('auth/network-request-failed'), {
          code: 'auth/network-request-failed',
        });
      }
      return 'ok';
    },
    {
      maxAttempts: 3,
      baseDelayMs: 100,
      maxDelayMs: 1000,
      jitterRatio: 0,
      sleep: async (ms) => {
        delays.push(ms);
      },
    }
  );

  assert.equal(result, 'ok');
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [100, 200]);
});

test('retryWithBackoff does not retry non-transient errors', async () => {
  let attempts = 0;
  await assert.rejects(
    retryWithBackoff(
      async () => {
        attempts += 1;
        throw Object.assign(new Error('User closed popup'), {
          code: 'auth/popup-closed-by-user',
        });
      },
      {
        maxAttempts: 3,
        sleep: async () => undefined,
      }
    ),
    /User closed popup/
  );
  assert.equal(attempts, 1);
});

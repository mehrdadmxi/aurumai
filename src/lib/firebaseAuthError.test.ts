import assert from 'node:assert/strict';
import test from 'node:test';
import { formatFirebaseAuthError } from './firebaseAuthError.ts';

test('formatFirebaseAuthError includes hostname for auth/unauthorized-domain', () => {
  const fa = formatFirebaseAuthError(
    { code: 'auth/unauthorized-domain', message: 'Firebase: Error (auth/unauthorized-domain).' },
    'fa',
    'ais-pre-tdyg6gbbsm7yopjpaayum3-67146333470.europe-west2.run.app'
  );
  assert.match(fa, /ais-pre-tdyg6gbbsm7yopjpaayum3-67146333470\.europe-west2\.run\.app/);
  assert.match(fa, /auth\/unauthorized-domain/);

  const en = formatFirebaseAuthError(
    { code: 'auth/unauthorized-domain' },
    'en',
    'example.com'
  );
  assert.match(en, /example\.com/);
  assert.match(en, /Authorized domains/);
});

test('formatFirebaseAuthError translates auth/operation-not-allowed and popup errors cleanly', () => {
  const disabledMsg = formatFirebaseAuthError({ code: 'auth/operation-not-allowed' }, 'fa');
  assert.match(disabledMsg, /auth\/operation-not-allowed/);
  assert.match(disabledMsg, /Sign-in method/);

  const blockedMsg = formatFirebaseAuthError(new Error('Firebase: Error (auth/popup-blocked).'), 'en');
  assert.match(blockedMsg, /allow popups/i);

  const closedMsg = formatFirebaseAuthError({ code: 'auth/popup-closed-by-user' }, 'fa');
  assert.match(closedMsg, /بسته شد/);

  const cancelledMsg = formatFirebaseAuthError({ code: 'auth/cancelled-popup-request' }, 'en');
  assert.match(cancelledMsg, /cancelled/i);
});

test('formatFirebaseAuthError detects Firestore permission-denied wrapped in JSON error', () => {
  const wrapped = new Error(
    JSON.stringify({
      error: '7 PERMISSION_DENIED: Missing or insufficient permissions.',
      operationType: 'create',
      path: 'users/abc',
    })
  );
  const msg = formatFirebaseAuthError(wrapped, 'fa');
  assert.match(msg, /permission-denied/);
  assert.match(msg, /Cloud Firestore/);
});

test('formatFirebaseAuthError handles web-storage-unsupported and internal-error', () => {
  const storageErr = formatFirebaseAuthError({ code: 'auth/web-storage-unsupported' }, 'fa');
  assert.match(storageErr, /auth\/web-storage-unsupported/);
  assert.match(storageErr, /تب جدید/);

  const internalErr = formatFirebaseAuthError({ code: 'auth/internal-error' }, 'en');
  assert.match(internalErr, /auth\/internal-error/);
  assert.match(internalErr, /try again/i);
});

test('formatFirebaseAuthError preserves unknown error code in fallback message', () => {
  const msg = formatFirebaseAuthError({ code: 'auth/user-disabled' }, 'en');
  assert.match(msg, /auth\/user-disabled/);
});

test('formatFirebaseAuthError formats redirect_uri_mismatch with exact /__/auth/handler URI', () => {
  const host = 'ais-pre-tdyg6gbbsm7yopjpaayum3-67146333470.europe-west2.run.app';
  const fa = formatFirebaseAuthError(
    new Error('Error 400: redirect_uri_mismatch'),
    'fa',
    host,
    host
  );
  assert.match(fa, /https:\/\/ais-pre-tdyg6gbbsm7yopjpaayum3-67146333470\.europe-west2\.run\.app\/__\/auth\/handler/);
  assert.match(fa, /redirect_uri_mismatch/);

  const en = formatFirebaseAuthError(
    'redirect_uri_mismatch',
    'en',
    host,
    host
  );
  assert.match(en, /https:\/\/ais-pre-tdyg6gbbsm7yopjpaayum3-67146333470\.europe-west2\.run\.app\/__\/auth\/handler/);
  assert.match(en, /https:\/\/ais-pre-tdyg6gbbsm7yopjpaayum3-67146333470\.europe-west2\.run\.app/);
});

test('formatFirebaseAuthError guides embedded frame errors to open in a new tab', () => {
  const fa = formatFirebaseAuthError(
    { code: 'auth/operation-not-supported-in-this-environment' },
    'fa'
  );
  assert.match(fa, /auth\/operation-not-supported-in-this-environment/);
  assert.match(fa, /تب جدید/);

  const en = formatFirebaseAuthError(
    { code: 'auth/operation-not-supported-in-this-environment' },
    'en'
  );
  assert.match(en, /auth\/operation-not-supported-in-this-environment/);
  assert.match(en, /new tab/i);
});

test('formatFirebaseAuthError explains auth/unverified-email clearly', () => {
  const fa = formatFirebaseAuthError({ code: 'auth/unverified-email' }, 'fa');
  assert.match(fa, /auth\/unverified-email/);
  assert.match(fa, /Cloud Firestore/);

  const en = formatFirebaseAuthError({ code: 'auth/unverified-email' }, 'en');
  assert.match(en, /auth\/unverified-email/);
  assert.match(en, /verified email/i);
});

test('formatFirebaseAuthError explains access_denied and org_internal for OAuth publishing', () => {
  const deniedFa = formatFirebaseAuthError(new Error('Error 403: access_denied'), 'fa');
  assert.match(deniedFa, /access_denied/);
  assert.match(deniedFa, /Publish app/);

  const internalEn = formatFirebaseAuthError('org_internal', 'en');
  assert.match(internalEn, /org_internal/);
  assert.match(internalEn, /Publish app/);
});



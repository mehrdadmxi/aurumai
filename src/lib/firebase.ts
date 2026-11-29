import { initializeApp } from 'firebase/app';
import {
  getAuth,
  getRedirectResult,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  type Unsubscribe,
  type User as FirebaseUser,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import { extractErrorDiagnostics, retryWithBackoff } from './retry.ts';
import { resolveFirebaseAuthDomain } from './tradingRules.ts';
import type { AnalysisReport, AppUser, Language, SubscriptionTier } from '../types.ts';

export const resolvedFirebaseAuthDomain = resolveFirebaseAuthDomain({
  hostname: typeof window !== 'undefined' ? window.location.hostname : undefined,
  configuredAuthDomain: firebaseConfig.authDomain,
  envAuthDomain:
    typeof import.meta !== 'undefined'
      ? (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_FIREBASE_AUTH_DOMAIN
      : undefined,
});

const app = initializeApp({
  ...firebaseConfig,
  authDomain: resolvedFirebaseAuthDomain,
});

export const isSameOriginFirestoreProxyActive =
  typeof window !== 'undefined' &&
  !window.location.hostname.endsWith('.firebaseapp.com') &&
  !window.location.hostname.endsWith('.web.app');

function createFirestoreInstance() {
  const firestoreSettings = isSameOriginFirestoreProxyActive
    ? {
        host: `${window.location.host}/__/firestore`,
        ssl: window.location.protocol === 'https:',
        experimentalForceLongPolling: true,
        useFetchStreams: false,
      }
    : { experimentalAutoDetectLongPolling: true };

  try {
    return initializeFirestore(
      app,
      firestoreSettings,
      firebaseConfig.firestoreDatabaseId || undefined
    );
  } catch {
    return firebaseConfig.firestoreDatabaseId
      ? getFirestore(app, firebaseConfig.firestoreDatabaseId)
      : getFirestore(app);
  }
}

export const db = createFirestoreInstance();

export const auth = getAuth(app);
auth.useDeviceLanguage();

export const isSameOriginAuthProxyActive =
  typeof window !== 'undefined' &&
  !resolvedFirebaseAuthDomain.endsWith('.firebaseapp.com') &&
  !resolvedFirebaseAuthDomain.endsWith('.web.app');

const shouldUseSameOriginAuthProxy = isSameOriginAuthProxyActive;

if (shouldUseSameOriginAuthProxy) {
  try {
    const authConfig = auth.config as {
      apiHost?: string;
      tokenApiHost?: string;
      apiScheme?: string;
    };
    authConfig.apiScheme = window.location.protocol.replace(':', '') || 'https';
    authConfig.apiHost = `${window.location.host}/__/idtk`;
    authConfig.tokenApiHost = `${window.location.host}/__/stkn`;
  } catch (err) {
    console.warn('[firebase-auth] Unable to apply same-origin auth.config overrides:', err);
  }
}

let sameOriginGapiPromise: Promise<void> | null = null;

function loadSameOriginGapiScriptOnce(): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const win = window as Window & { gapi?: { load?: unknown; iframes?: unknown } };
    if (win.gapi?.iframes || win.gapi?.load) {
      resolve();
      return;
    }

    const existing = document.querySelector<HTMLScriptElement>('script[data-aurum-gapi="1"]');
    if (existing) {
      existing.remove();
    }

    const script = document.createElement('script');
    let settled = false;
    const cleanup = () => {
      window.clearTimeout(timer);
      script.removeEventListener('load', onLoad);
      script.removeEventListener('error', onError);
    };
    const onLoad = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (win.gapi?.load || win.gapi?.iframes) {
        resolve();
      } else {
        reject(new Error('Failed to initialize same-origin GAPI loader (auth/network-request-failed)'));
      }
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      script.remove();
      reject(new Error('Network error loading /__/gapi/js/api.js (auth/network-request-failed)'));
    };

    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      script.remove();
      reject(new Error('Timed out loading /__/gapi/js/api.js (auth/network-request-failed)'));
    }, 4500);

    script.addEventListener('load', onLoad, { once: true });
    script.addEventListener('error', onError, { once: true });
    script.src = '/__/gapi/js/api.js';
    script.async = true;
    script.defer = true;
    script.dataset.aurumGapi = '1';
    document.head.appendChild(script);
  });
}

function ensureSameOriginGapiLoaded(): Promise<void> {
  if (!shouldUseSameOriginAuthProxy || typeof document === 'undefined') {
    return Promise.resolve();
  }
  const win = window as Window & { gapi?: { load?: unknown; iframes?: unknown } };
  if (win.gapi?.iframes || win.gapi?.load) {
    return Promise.resolve();
  }
  if (sameOriginGapiPromise) {
    return sameOriginGapiPromise;
  }
  sameOriginGapiPromise = retryWithBackoff(() => loadSameOriginGapiScriptOnce(), {
    maxAttempts: 2,
    baseDelayMs: 250,
    maxDelayMs: 1000,
    operationName: 'firebase-auth:loadSameOriginGapi',
    onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
      console.warn(
        `[firebase-auth] Retrying GAPI script load (${attempt}/${maxAttempts}) in ${delayMs}ms:`,
        extractErrorDiagnostics(error)
      );
    },
  }).catch((err) => {
    sameOriginGapiPromise = null;
    console.warn('[firebase-auth] GAPI preload did not complete cleanly:', extractErrorDiagnostics(err));
  });
  return sameOriginGapiPromise;
}

if (shouldUseSameOriginAuthProxy && typeof document !== 'undefined') {
  void ensureSameOriginGapiLoaded();
}

// Minimal Gmail scopes matching actual client calls in src/lib/gmail.ts
// (Sign-in in ProfilePage uses only non-sensitive 'profile' and 'email' scopes).
export const GMAIL_SCOPES: string[] = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.modify',
];

// Strictly in-memory OAuth access token cache (never stored in localStorage or sessionStorage).
let cachedAccessToken: string | null = null;
const tokenListeners = new Set<(token: string | null) => void>();

function setCachedAccessToken(token: string | null): void {
  cachedAccessToken = token;
  for (const listener of tokenListeners) {
    listener(token);
  }
}

export function getGmailAccessToken(): string | null {
  return cachedAccessToken;
}

export function clearGmailAccessToken(): void {
  setCachedAccessToken(null);
}

export function subscribeGmailAccessToken(
  listener: (token: string | null) => void
): () => void {
  tokenListeners.add(listener);
  return () => {
    tokenListeners.delete(listener);
  };
}

const REDIRECT_PENDING_KEY = 'aurum_google_redirect_pending';
const REDIRECT_RETURN_PAGE_KEY = 'aurum_google_redirect_return_page';

function consumeRedirectPendingFlag(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const pending = window.sessionStorage.getItem(REDIRECT_PENDING_KEY) === '1';
    window.sessionStorage.removeItem(REDIRECT_PENDING_KEY);
    return pending;
  } catch {
    return false;
  }
}

export function consumeRedirectReturnPage(): 'profile' | 'gmail' | null {
  if (typeof window === 'undefined') return null;
  try {
    const page = window.sessionStorage.getItem(REDIRECT_RETURN_PAGE_KEY);
    window.sessionStorage.removeItem(REDIRECT_RETURN_PAGE_KEY);
    return page === 'profile' || page === 'gmail' ? page : null;
  } catch {
    return null;
  }
}

function markRedirectPendingFlag(returnPage?: 'profile' | 'gmail'): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(REDIRECT_PENDING_KEY, '1');
    if (returnPage) {
      window.sessionStorage.setItem(REDIRECT_RETURN_PAGE_KEY, returnPage);
    }
  } catch {
    // Ignore storage restriction in embedded iframes
  }
}

export interface PendingGoogleRedirectResult {
  user: FirebaseUser | null;
  error: unknown | null;
  returnPage: 'profile' | 'gmail' | null;
  hadPendingRedirect: boolean;
  durationMs: number;
}

// Preserve any redirect result returned after an explicit signInWithRedirect flow,
// without surfacing passive third-party storage warnings on normal page load inside iframes.
const pendingRedirectPromise: Promise<PendingGoogleRedirectResult> =
  typeof window !== 'undefined'
    ? (() => {
        const startedAt = Date.now();
        const hadPendingRedirect = consumeRedirectPendingFlag();
        const returnPage = consumeRedirectReturnPage();
        return retryWithBackoff(() => getRedirectResult(auth), {
          maxAttempts: 3,
          baseDelayMs: 350,
          maxDelayMs: 2000,
          operationName: 'firebase-auth:getRedirectResult',
          onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
            console.warn(
              `[firebase-auth] Retrying getRedirectResult (${attempt}/${maxAttempts}) in ${delayMs}ms:`,
              extractErrorDiagnostics(error)
            );
          },
        })
          .then((res) => {
            if (res) {
              const cred = GoogleAuthProvider.credentialFromResult(res);
              if (cred?.accessToken) {
                setCachedAccessToken(cred.accessToken);
              }
            }
            return {
              user: res?.user ?? null,
              error: null,
              returnPage,
              hadPendingRedirect,
              durationMs: Date.now() - startedAt,
            };
          })
          .catch((err) => ({
            user: null,
            error: hadPendingRedirect ? err : null,
            returnPage,
            hadPendingRedirect,
            durationMs: Date.now() - startedAt,
          }));
      })()
    : Promise.resolve({
        user: null,
        error: null,
        returnPage: null,
        hadPendingRedirect: false,
        durationMs: 0,
      });

export async function resolvePendingGoogleRedirect(): Promise<PendingGoogleRedirectResult> {
  return pendingRedirectPromise;
}

export type { FirebaseUser };

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await retryWithBackoff(() => getDocFromServer(doc(db, 'test', 'connection')), {
      maxAttempts: 3,
      baseDelayMs: 300,
      maxDelayMs: 2000,
      operationName: 'firestore:testConnection',
    });
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
void testConnection();

function clampStr(value: string | null | undefined, maxLen: number, fallback = ''): string {
  const raw = (value ?? fallback).trim();
  if (!raw) return fallback;
  return raw.length > maxLen ? raw.slice(0, maxLen) : raw;
}

function sanitizeDocId(rawId: string): string {
  const cleaned = rawId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 128);
  return cleaned || `aurum-${Date.now()}`;
}

function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out as T;
  }
  return value;
}

function createGoogleProvider(includeGmailScopes = false, loginHint?: string | null): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  provider.addScope('profile');
  provider.addScope('email');
  if (includeGmailScopes) {
    for (const scope of GMAIL_SCOPES) {
      provider.addScope(scope);
    }
  }
  const params: Record<string, string> = { prompt: 'select_account' };
  if (loginHint && loginHint.trim()) {
    params.login_hint = loginHint.trim();
  }
  provider.setCustomParameters(params);
  return provider;
}

function isRetryableAuthNetworkError(error: unknown): boolean {
  const { code, message } = extractErrorDiagnostics(error);
  if (code === 'auth/network-request-failed') return true;
  const lower = message.toLowerCase();
  return lower.includes('network-request-failed') || lower.includes('failed to fetch');
}

export async function signInWithGoogle(): Promise<FirebaseUser> {
  await ensureSameOriginGapiLoaded();
  const result = await retryWithBackoff(
    () => signInWithPopup(auth, createGoogleProvider(false)),
    {
      maxAttempts: 2,
      baseDelayMs: 450,
      maxDelayMs: 1200,
      operationName: 'firebase-auth:signInWithPopup',
      shouldRetry: (err) => isRetryableAuthNetworkError(err),
      onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
        console.warn(
          `[firebase-auth] Retrying signInWithGoogle popup after transient network error (${attempt}/${maxAttempts}, delay ${delayMs}ms):`,
          extractErrorDiagnostics(error)
        );
      },
    }
  );
  return result.user;
}

export async function connectGmailWithGoogle(): Promise<{
  user: FirebaseUser;
  accessToken: string;
}> {
  await ensureSameOriginGapiLoaded();
  const result = await retryWithBackoff(
    () => signInWithPopup(auth, createGoogleProvider(true, auth.currentUser?.email)),
    {
      maxAttempts: 2,
      baseDelayMs: 450,
      maxDelayMs: 1200,
      operationName: 'firebase-auth:connectGmailPopup',
      shouldRetry: (err) => isRetryableAuthNetworkError(err),
      onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
        console.warn(
          `[firebase-auth] Retrying connectGmailWithGoogle popup after transient network error (${attempt}/${maxAttempts}, delay ${delayMs}ms):`,
          extractErrorDiagnostics(error)
        );
      },
    }
  );
  const credential = GoogleAuthProvider.credentialFromResult(result);
  if (!credential?.accessToken) {
    throw new Error('Failed to obtain Google OAuth access token for Gmail.');
  }
  setCachedAccessToken(credential.accessToken);
  return { user: result.user, accessToken: credential.accessToken };
}

export async function connectGmailWithGoogleRedirect(): Promise<void> {
  await ensureSameOriginGapiLoaded();
  markRedirectPendingFlag('gmail');
  await retryWithBackoff(
    () => signInWithRedirect(auth, createGoogleProvider(true, auth.currentUser?.email)),
    {
      maxAttempts: 2,
      baseDelayMs: 400,
      operationName: 'firebase-auth:connectGmailRedirect',
      shouldRetry: (err) => isRetryableAuthNetworkError(err),
    }
  );
}

export function getCurrentFirebaseUser(): FirebaseUser | null {
  return auth.currentUser;
}

export async function signInWithGoogleRedirect(): Promise<void> {
  await ensureSameOriginGapiLoaded();
  markRedirectPendingFlag('profile');
  await retryWithBackoff(() => signInWithRedirect(auth, createGoogleProvider(false)), {
    maxAttempts: 2,
    baseDelayMs: 400,
    operationName: 'firebase-auth:signInWithRedirect',
    shouldRetry: (err) => isRetryableAuthNetworkError(err),
  });
}

export function buildFallbackAppUser(
  fbUser: FirebaseUser,
  preferredLanguage: Language
): AppUser {
  const uid = fbUser.uid;
  const email = clampStr(fbUser.email, 200, `${uid}@users.aurum.local`);
  const displayName = clampStr(
    fbUser.displayName || email.split('@')[0],
    120,
    'Trader'
  );
  const rawPhoto = fbUser.photoURL ? clampStr(fbUser.photoURL, 500) : '';
  const photoURL = rawPhoto.startsWith('https://') ? rawPhoto : undefined;
  return {
    id: uid,
    uid,
    name: displayName,
    email,
    ...(photoURL ? { photoURL } : {}),
    emailVerified: Boolean(fbUser.emailVerified),
    tier: 'FREE',
    createdAt: new Date().toISOString(),
    language: preferredLanguage,
    authProvider: 'firebase',
  };
}

export async function signOutFirebase(): Promise<void> {
  setCachedAccessToken(null);
  await signOut(auth);
}

export function subscribeAuthState(
  callback: (firebaseUser: FirebaseUser | null) => void
): Unsubscribe {
  return onAuthStateChanged(auth, (fbUser) => {
    if (!fbUser) {
      setCachedAccessToken(null);
    }
    callback(fbUser);
  });
}

export async function ensureUserProfile(
  fbUser: FirebaseUser,
  preferredLanguage: Language
): Promise<AppUser> {
  if (!fbUser.emailVerified) {
    const err = new Error('Google account email is not verified (auth/unverified-email).') as Error & {
      code?: string;
    };
    err.code = 'auth/unverified-email';
    throw err;
  }

  const uid = fbUser.uid;
  const userPath = `users/${uid}`;
  const ref = doc(db, 'users', uid);

  const email = clampStr(fbUser.email, 200, `${uid}@users.aurum.local`);
  const displayName = clampStr(
    fbUser.displayName || email.split('@')[0],
    120,
    'Trader'
  );
  const rawPhoto = fbUser.photoURL ? clampStr(fbUser.photoURL, 500) : '';
  const photoURL = rawPhoto.startsWith('https://') ? rawPhoto : undefined;

  let existingTier: SubscriptionTier = 'FREE';
  let createdIso = new Date().toISOString();
  let existingLang: Language = preferredLanguage;

  let docExists = false;
  let storedData: Record<string, unknown> | null = null;
  try {
    const snap = await retryWithBackoff(() => getDoc(ref), {
      maxAttempts: 3,
      baseDelayMs: 350,
      maxDelayMs: 2500,
      operationName: `firestore:getDoc(${userPath})`,
      onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
        console.warn(
          `[firestore] Retrying profile read (${attempt}/${maxAttempts}) in ${delayMs}ms:`,
          extractErrorDiagnostics(error)
        );
      },
    });
    if (snap.exists()) {
      docExists = true;
      const data = snap.data() as Record<string, unknown>;
      storedData = data;
      if (data.tier === 'VIP' || data.tier === 'FREE') {
        existingTier = data.tier;
      }
      if (data.language === 'fa' || data.language === 'en') {
        existingLang = data.language;
      }
      if (data.createdAt && typeof (data.createdAt as { toDate?: () => Date }).toDate === 'function') {
        createdIso = (data.createdAt as { toDate: () => Date }).toDate().toISOString();
      }
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, userPath);
  }

  if (!docExists) {
    try {
      const createPayload: Record<string, unknown> = {
        uid,
        displayName,
        email,
        tier: 'FREE',
        language: preferredLanguage,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      if (photoURL) createPayload.photoURL = photoURL;
      await retryWithBackoff(() => setDoc(ref, createPayload), {
        maxAttempts: 3,
        baseDelayMs: 350,
        maxDelayMs: 2500,
        operationName: `firestore:setDoc(${userPath})`,
        onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
          console.warn(
            `[firestore] Retrying profile creation (${attempt}/${maxAttempts}) in ${delayMs}ms:`,
            extractErrorDiagnostics(error)
          );
        },
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, userPath);
    }
  } else {
    const needsProfileUpdate =
      !storedData ||
      storedData.displayName !== displayName ||
      storedData.email !== email ||
      storedData.language !== existingLang ||
      (Boolean(photoURL) && storedData.photoURL !== photoURL);

    if (needsProfileUpdate) {
      try {
        const updatePayload: Record<string, unknown> = {
          displayName,
          email,
          language: existingLang,
          updatedAt: serverTimestamp(),
        };
        if (photoURL) updatePayload.photoURL = photoURL;
        await retryWithBackoff(() => updateDoc(ref, updatePayload), {
          maxAttempts: 3,
          baseDelayMs: 350,
          maxDelayMs: 2500,
          operationName: `firestore:updateDoc(${userPath})`,
          onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
            console.warn(
              `[firestore] Retrying profile update (${attempt}/${maxAttempts}) in ${delayMs}ms:`,
              extractErrorDiagnostics(error)
            );
          },
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, userPath);
      }
    }
  }

  return {
    id: uid,
    uid,
    name: displayName,
    email,
    ...(photoURL ? { photoURL } : {}),
    emailVerified: Boolean(fbUser.emailVerified),
    tier: existingTier,
    createdAt: createdIso,
    language: existingLang,
    authProvider: 'firebase',
  };
}

export async function updateUserLanguagePreference(
  uid: string,
  language: Language
): Promise<void> {
  const path = `users/${uid}`;
  try {
    await retryWithBackoff(
      () =>
        updateDoc(doc(db, 'users', uid), {
          language,
          updatedAt: serverTimestamp(),
        }),
      {
        maxAttempts: 3,
        baseDelayMs: 350,
        maxDelayMs: 2500,
        operationName: `firestore:updateLanguage(${path})`,
      }
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function saveAnalysisToFirestore(
  uid: string,
  report: AnalysisReport
): Promise<void> {
  const safeId = sanitizeDocId(report.id);
  const path = `users/${uid}/analyses/${safeId}`;
  const cleanReport = stripUndefinedDeep({
    ...report,
    id: safeId,
    symbol: 'XAUUSD' as const,
    language: (report.language === 'en' ? 'en' : 'fa') as Language,
    createdAt: clampStr(report.createdAt, 40, new Date().toISOString()),
    marketDirection: clampStr(report.marketDirection, 600, 'Neutral / Unclear'),
    setupInvalidation: clampStr(report.setupInvalidation, 4000, ''),
    chartInspections: Array.isArray(report.chartInspections) ? report.chartInspections.slice(0, 5) : [],
    validationOverrides: Array.isArray(report.validationOverrides)
      ? report.validationOverrides.slice(0, 20).map((item) => clampStr(String(item), 300))
      : [],
  });
  const summaryText = clampStr(report.detailedExplanation?.decisionReason, 4000, report.marketDirection);

  try {
    await retryWithBackoff(
      () =>
        setDoc(doc(db, 'users', uid, 'analyses', safeId), {
          id: safeId,
          userId: uid,
          symbol: 'XAUUSD',
          language: cleanReport.language,
          decision: cleanReport.decision,
          signalStatus: clampStr(cleanReport.signalStatus, 32, 'ACTIVE'),
          analysisStatus: cleanReport.analysisStatus,
          createdAt: cleanReport.createdAt,
          serverCreatedAt: serverTimestamp(),
          ...(summaryText ? { summary: summaryText } : {}),
          reportPayload: cleanReport,
        }),
      {
        maxAttempts: 3,
        baseDelayMs: 350,
        maxDelayMs: 2500,
        operationName: `firestore:saveAnalysis(${path})`,
      }
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function deleteAnalysisFromFirestore(
  uid: string,
  analysisId: string
): Promise<void> {
  const safeId = sanitizeDocId(analysisId);
  const path = `users/${uid}/analyses/${safeId}`;
  try {
    await retryWithBackoff(() => deleteDoc(doc(db, 'users', uid, 'analyses', safeId)), {
      maxAttempts: 3,
      baseDelayMs: 350,
      maxDelayMs: 2500,
      operationName: `firestore:deleteAnalysis(${path})`,
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export function subscribeUserAnalyses(
  uid: string,
  onData: (reports: AnalysisReport[]) => void,
  onError?: (err: Error) => void
): Unsubscribe {
  const colPath = `users/${uid}/analyses`;
  const q = query(
    collection(db, 'users', uid, 'analyses'),
    where('userId', '==', uid),
    limit(100)
  );

  return onSnapshot(
    q,
    (snapshot) => {
      const items: AnalysisReport[] = [];
      for (const docSnap of snapshot.docs) {
        const data = docSnap.data() as { reportPayload?: AnalysisReport };
        if (data?.reportPayload && typeof data.reportPayload === 'object') {
          items.push(data.reportPayload);
        }
      }
      items.sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
      onData(items.slice(0, 50));
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, colPath);
      } catch (wrapped) {
        if (onError) {
          onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
        }
      }
    }
  );
}

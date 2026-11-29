import firebaseConfig from '../../firebase-applet-config.json';
import { retryWithBackoff, TransientHttpStatusError } from '../../src/lib/retry.ts';
import type { PagesEnv } from './types.ts';

const HOP_BY_HOP_REQ_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'accept-encoding',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-for',
  'x-real-ip',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'cf-ew-via',
  'cdn-loop',
]);

const HOP_BY_HOP_RES_HEADERS = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'transfer-encoding',
]);

export function resolveFirebaseProxyUpstream(env?: PagesEnv): string {
  const explicit = typeof env?.FIREBASE_AUTH_UPSTREAM === 'string' ? env.FIREBASE_AUTH_UPSTREAM.trim() : '';
  if (explicit) {
    return explicit.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  }
  const cfg = firebaseConfig as { projectId?: string; authDomain?: string };
  const authDomain = (cfg.authDomain || '').trim();
  if (authDomain.endsWith('.firebaseapp.com') || authDomain.endsWith('.web.app')) {
    return authDomain;
  }
  if (cfg.projectId) {
    return `${cfg.projectId}.firebaseapp.com`;
  }
  return 'aurumai-8f355.firebaseapp.com';
}

export function rewriteGoogleProxyScript(
  script: string,
  origin: string,
  mode: 'firebase-auth' | 'gapi'
): string {
  if (mode === 'gapi') {
    return script.replace(/https:\/\/apis\.google\.com/g, `${origin}/__/gapi`);
  }
  return script
    .replace(
      /https:\/\/www\.googleapis\.com\/identitytoolkit\//g,
      `${origin}/__/gapis/identitytoolkit/`
    )
    .replace(/https:\/\/identitytoolkit\.googleapis\.com\//g, `${origin}/__/idtk/`)
    .replace(/https:\/\/securetoken\.googleapis\.com\//g, `${origin}/__/stkn/`)
    .replace(/https:\/\/apis\.google\.com/g, `${origin}/__/gapi`);
}

function buildFilteredRequestHeaders(source: Headers, stripCookies: boolean): Headers {
  const headers = new Headers();
  source.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_REQ_HEADERS.has(lower) || lower.startsWith('cf-')) return;
    if (stripCookies && lower === 'cookie') return;
    headers.set(key, value);
  });
  return headers;
}

function copyFilteredResponseHeaders(
  upstreamHeaders: Headers,
  stripSetCookie: boolean
): Headers {
  const headers = new Headers();
  const getSetCookieFn = (upstreamHeaders as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const setCookies =
    !stripSetCookie && typeof getSetCookieFn === 'function'
      ? getSetCookieFn.call(upstreamHeaders)
      : [];

  upstreamHeaders.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_RES_HEADERS.has(lower)) return;
    if (lower === 'set-cookie' && (stripSetCookie || setCookies.length > 0)) return;
    headers.set(key, value);
  });

  if (!stripSetCookie) {
    for (const cookie of setCookies) {
      headers.append('Set-Cookie', cookie);
    }
  }
  return headers;
}

async function proxyAuthUpstream(
  request: Request,
  targetUrl: URL,
  scriptRewriteMode: 'firebase-auth' | 'gapi' | undefined,
  errorLabel: string
): Promise<Response> {
  try {
    const headers = buildFilteredRequestHeaders(request.headers, false);
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const rawBody = hasBody ? await request.arrayBuffer() : undefined;
    const isIdempotentMethod = request.method === 'GET' || request.method === 'HEAD';

    const { upstreamRes, buffer } = await retryWithBackoff(
      async () => {
        const response = await fetch(targetUrl.toString(), {
          method: request.method,
          headers,
          body: rawBody && rawBody.byteLength > 0 ? rawBody : undefined,
          redirect: 'manual',
          signal: AbortSignal.timeout(15_000),
        });
        if (response.status === 502 || response.status === 503 || response.status === 504) {
          await response.arrayBuffer().catch(() => undefined);
          throw new TransientHttpStatusError(
            `${errorLabel} returned HTTP ${response.status}`,
            response.status
          );
        }
        const payloadBuffer = await response.arrayBuffer();
        return { upstreamRes: response, buffer: payloadBuffer };
      },
      {
        maxAttempts: isIdempotentMethod ? 3 : 2,
        baseDelayMs: 220,
        maxDelayMs: 1200,
        operationName: `cf-proxy:${errorLabel}`,
      }
    );

    const resHeaders = copyFilteredResponseHeaders(upstreamRes.headers, false);
    const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('text/html')) {
      resHeaders.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    }

    if (scriptRewriteMode && contentType.includes('javascript')) {
      const origin = new URL(request.url).origin;
      const decoded = new TextDecoder().decode(buffer);
      const rewritten = rewriteGoogleProxyScript(decoded, origin, scriptRewriteMode);
      resHeaders.set('Cache-Control', 'private, max-age=300');
      resHeaders.set('Vary', 'Host, X-Forwarded-Host, X-Forwarded-Proto');
      return new Response(rewritten, {
        status: upstreamRes.status,
        headers: resHeaders,
      });
    }

    return new Response(buffer, {
      status: upstreamRes.status,
      headers: resHeaders,
    });
  } catch (error) {
    if (error instanceof TransientHttpStatusError) {
      return new Response(`Bad Gateway: ${errorLabel} returned HTTP ${error.status}.`, {
        status: error.status,
      });
    }
    return new Response(`Bad Gateway: failed to reach ${errorLabel}.`, { status: 502 });
  }
}

async function proxyFirestoreStream(request: Request, targetUrl: URL): Promise<Response> {
  try {
    const headers = buildFilteredRequestHeaders(request.headers, true);
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const rawBody = hasBody ? await request.arrayBuffer() : undefined;
    const isIdempotentMethod = request.method === 'GET' || request.method === 'HEAD';

    const upstreamRes = await retryWithBackoff(
      async () => {
        const response = await fetch(targetUrl.toString(), {
          method: request.method,
          headers,
          body: rawBody && rawBody.byteLength > 0 ? rawBody : undefined,
          redirect: 'manual',
          signal: AbortSignal.timeout(45_000),
        });
        if (response.status === 502 || response.status === 503 || response.status === 504) {
          await response.arrayBuffer().catch(() => undefined);
          throw new TransientHttpStatusError(
            `Cloud Firestore returned HTTP ${response.status}`,
            response.status
          );
        }
        return response;
      },
      {
        maxAttempts: isIdempotentMethod ? 3 : 2,
        baseDelayMs: 250,
        maxDelayMs: 1200,
        operationName: 'cf-proxy:firestore',
      }
    );

    const resHeaders = copyFilteredResponseHeaders(upstreamRes.headers, true);
    resHeaders.set('Cache-Control', 'no-cache, no-transform');
    resHeaders.set('X-Accel-Buffering', 'no');
    resHeaders.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');

    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      headers: resHeaders,
    });
  } catch (error) {
    const status = error instanceof TransientHttpStatusError ? error.status : 502;
    return Response.json(
      {
        error: {
          code: status,
          status: 'UNAVAILABLE',
          message:
            error instanceof TransientHttpStatusError
              ? `Cloud Firestore proxy upstream returned HTTP ${status}.`
              : 'Bad Gateway: failed to reach Cloud Firestore upstream.',
        },
      },
      { status }
    );
  }
}

const GOOGLE_ENDPOINT_PROXIES: Array<{
  prefix: string;
  upstreamOrigin: string;
  label: string;
  scriptRewriteMode?: 'gapi';
}> = [
  {
    prefix: '/__/idtk',
    upstreamOrigin: 'https://identitytoolkit.googleapis.com',
    label: 'Google Identity Toolkit API',
  },
  {
    prefix: '/__/stkn',
    upstreamOrigin: 'https://securetoken.googleapis.com',
    label: 'Google Secure Token API',
  },
  {
    prefix: '/__/gapis',
    upstreamOrigin: 'https://www.googleapis.com',
    label: 'Google APIs Identity Endpoint',
  },
  {
    prefix: '/__/gapi',
    upstreamOrigin: 'https://apis.google.com',
    label: 'Google API Loader',
    scriptRewriteMode: 'gapi',
  },
];

export async function handleGoogleProxyRoute(
  request: Request,
  env?: PagesEnv
): Promise<Response> {
  const reqUrl = new URL(request.url);
  const pathAndQuery = `${reqUrl.pathname}${reqUrl.search}`;

  if (
    reqUrl.pathname === '/__/auth' ||
    reqUrl.pathname.startsWith('/__/auth/') ||
    reqUrl.pathname === '/__/firebase' ||
    reqUrl.pathname.startsWith('/__/firebase/')
  ) {
    try {
      const upstream = resolveFirebaseProxyUpstream(env);
      const targetUrl = new URL(pathAndQuery, `https://${upstream}`);
      const scriptMode = reqUrl.pathname.startsWith('/__/auth') ? 'firebase-auth' : undefined;
      return await proxyAuthUpstream(request, targetUrl, scriptMode, 'Firebase auth helper upstream');
    } catch {
      return new Response('Bad Request: invalid Firebase proxy path.', { status: 400 });
    }
  }

  for (const cfg of GOOGLE_ENDPOINT_PROXIES) {
    if (reqUrl.pathname === cfg.prefix || reqUrl.pathname.startsWith(`${cfg.prefix}/`)) {
      try {
        const stripped = pathAndQuery.slice(cfg.prefix.length) || '/';
        const targetUrl = new URL(stripped, cfg.upstreamOrigin);
        return await proxyAuthUpstream(request, targetUrl, cfg.scriptRewriteMode, cfg.label);
      } catch {
        return new Response(`Bad Request: invalid proxy path for ${cfg.label}.`, { status: 400 });
      }
    }
  }

  if (reqUrl.pathname === '/__/firestore' || reqUrl.pathname.startsWith('/__/firestore/')) {
    try {
      const stripped = pathAndQuery.slice('/__/firestore'.length) || '/';
      const targetUrl = new URL(stripped, 'https://firestore.googleapis.com');
      return await proxyFirestoreStream(request, targetUrl);
    } catch {
      return Response.json(
        {
          error: {
            code: 400,
            status: 'INVALID_ARGUMENT',
            message: 'Bad Request: invalid Firestore proxy path.',
          },
        },
        { status: 400 }
      );
    }
  }

  return new Response('Not Found', { status: 404 });
}

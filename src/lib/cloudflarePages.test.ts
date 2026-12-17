import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest as onApiRequest } from '../../functions/api/[[path]].ts';
import { onRequest as onProxyRequest } from '../../functions/__/[[path]].ts';
import { onRequestGet as onDownloadLogo } from '../../functions/download-logo.ts';
import type { PagesContext, PagesEnv } from '../../functions/_shared/types.ts';

function createContext(url: string, init?: RequestInit, env: PagesEnv = {}): PagesContext {
  const pending: Promise<unknown>[] = [];
  return {
    request: new Request(url, init),
    env,
    params: {},
    waitUntil(p) {
      pending.push(p);
    },
    async next() {
      return new Response('next', { status: 200 });
    },
  };
}

test('Cloudflare Pages /api/* function serves health, subscription, GPT status, admin auth, and JSON errors', async () => {
  const healthRes = await onApiRequest(createContext('https://aurum.pages.dev/api/health'));
  assert.equal(healthRes.status, 200);
  const health = (await healthRes.json()) as { ok: boolean; runtime: string };
  assert.equal(health.ok, true);
  assert.equal(health.runtime, 'cloudflare-pages');
  assert.equal(healthRes.headers.get('cross-origin-opener-policy'), 'same-origin-allow-popups');
  assert.match(healthRes.headers.get('cache-control') || '', /no-store/);

  const subRes = await onApiRequest(
    createContext('https://aurum.pages.dev/api/subscription/status', {
      headers: { 'x-client-id': 'cf-test-client' },
    })
  );
  assert.equal(subRes.status, 200);
  const sub = (await subRes.json()) as { tier: string; dailyLimit: number };
  assert.ok(sub.tier === 'FREE' || sub.tier === 'VIP');
  assert.ok(sub.dailyLimit >= 1);

  const gptRes = await onApiRequest(
    createContext('https://aurum.pages.dev/api/analyze/gpt-status')
  );
  assert.equal(gptRes.status, 200);

  const badJsonRes = await onApiRequest(
    createContext('https://aurum.pages.dev/api/analyze/gpt-validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad-json',
    })
  );
  assert.equal(badJsonRes.status, 400);
  assert.equal(((await badJsonRes.json()) as { code: string }).code, 'INVALID_JSON');

  const notFoundRes = await onApiRequest(createContext('https://aurum.pages.dev/api/missing'));
  assert.equal(notFoundRes.status, 404);
  assert.equal(((await notFoundRes.json()) as { code: string }).code, 'API_NOT_FOUND');

  const unauthAdmin = await onApiRequest(
    createContext('https://aurum.pages.dev/api/admin/overview')
  );
  assert.equal(unauthAdmin.status, 401);

  const adminEnv: PagesEnv = {
    ADMIN_USERNAME: 'cf-admin',
    ADMIN_PASSWORD: 'cf-strong-password',
    ADMIN_SECRET: 'cf-hmac-secret',
  };
  const loginRes = await onApiRequest(
    createContext(
      'https://aurum.pages.dev/api/admin/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'cf-admin', password: 'cf-strong-password' }),
      },
      adminEnv
    )
  );
  assert.equal(loginRes.status, 200);
  const loginJson = (await loginRes.json()) as { ok: boolean; token: string };
  assert.equal(loginJson.ok, true);

  const overviewRes = await onApiRequest(
    createContext(
      'https://aurum.pages.dev/api/admin/overview',
      {
        headers: { Authorization: `Bearer ${loginJson.token}` },
      },
      adminEnv
    )
  );
  assert.equal(overviewRes.status, 200);

  const unauthCheck = await onApiRequest(
    createContext('https://aurum.pages.dev/api/admin/apis/check', { method: 'POST' }, adminEnv)
  );
  assert.equal(unauthCheck.status, 401);
});

test('Cloudflare Pages /__/* proxy rewrites auth scripts, retries transient 503s, and proxies Firestore streams safely', async () => {
  const originalFetch = globalThis.fetch;
  let attempts = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const target = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    attempts += 1;

    if (target.startsWith('https://aurumai-8f355.firebaseapp.com/__/auth/handler')) {
      return new Response(
        'var a="https://identitytoolkit.googleapis.com/v2/projects";var b="https://apis.google.com/js/api.js";',
        { status: 200, headers: { 'Content-Type': 'application/javascript; charset=utf-8' } }
      );
    }

    if (target.startsWith('https://firestore.googleapis.com/google.firestore.v1.Firestore/Listen/channel')) {
      const headers = new Headers(init?.headers);
      assert.equal(headers.has('cookie'), false);
      if (attempts === 2) {
        return new Response('unavailable', { status: 503 });
      }
      return new Response('[[0,["c","cf-session","",8,15,30000]]]', {
        status: 200,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Set-Cookie': 'blocked=1',
        },
      });
    }

    throw new Error(`Unexpected upstream URL: ${target}`);
  }) as typeof fetch;

  try {
    const handlerRes = await onProxyRequest(
      createContext('https://aurum.pages.dev/__/auth/handler?apiKey=test')
    );
    assert.equal(handlerRes.status, 200);
    const js = await handlerRes.text();
    assert.match(js, /https:\/\/aurum\.pages\.dev\/__\/idtk\/v2\/projects/);
    assert.match(js, /https:\/\/aurum\.pages\.dev\/__\/gapi\/js\/api\.js/);

    const fsRes = await onProxyRequest(
      createContext(
        'https://aurum.pages.dev/__/firestore/google.firestore.v1.Firestore/Listen/channel?VER=8',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'text/plain',
            Cookie: 'session=secret',
          },
          body: 'count=0',
        }
      )
    );
    assert.equal(fsRes.status, 200);
    assert.equal(fsRes.headers.get('set-cookie'), null);
    assert.equal(fsRes.headers.get('cache-control'), 'no-cache, no-transform');
    assert.match(await fsRes.text(), /cf-session/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Cloudflare Pages /download-logo serves attachment header from ASSETS', async () => {
  const res = await onDownloadLogo(
    createContext(
      'https://aurum.pages.dev/download-logo',
      {},
      {
        ASSETS: {
          async fetch() {
            return new Response(new Uint8Array([137, 80, 78, 71]), {
              status: 200,
              headers: { 'Content-Type': 'image/png' },
            });
          },
        },
      }
    )
  );
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition') || '', /aurum-logo-120\.png/);
});

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createExpressApp } from '../../server.ts';

async function withServer<T>(fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const app = await createExpressApp({ mountVite: false });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

test('Express server serves /api/health, /api/subscription/status, legal routes, logo download, and JSON 404', async () => {
  await withServer(async (baseUrl) => {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { ok: boolean; service: string };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.service, 'Aurum AI');
    assert.equal(
      healthRes.headers.get('cross-origin-opener-policy'),
      'same-origin-allow-popups'
    );

    const subRes = await fetch(`${baseUrl}/api/subscription/status`);
    assert.equal(subRes.status, 200);
    const subJson = (await subRes.json()) as { tier: string; dailyLimit: number };
    assert.ok(subJson.tier === 'FREE' || subJson.tier === 'VIP');
    assert.ok(subJson.dailyLimit >= 1);

    const privacyRes = await fetch(`${baseUrl}/privacy`);
    assert.equal(privacyRes.status, 200);
    assert.match(await privacyRes.text(), /Privacy Policy/i);

    const termsRes = await fetch(`${baseUrl}/terms`);
    assert.equal(termsRes.status, 200);
    assert.match(await termsRes.text(), /Terms of Service/i);

    const logoRes = await fetch(`${baseUrl}/download-logo`);
    assert.equal(logoRes.status, 200);
    assert.match(logoRes.headers.get('content-type') || '', /image\/png/i);

    const missingApiRes = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(missingApiRes.status, 404);
    const missingJson = (await missingApiRes.json()) as { code: string };
    assert.equal(missingJson.code, 'API_NOT_FOUND');
  });
});

test('Express server /__/auth/* reverse proxy forwards to Firebase Hosting with manual redirects and COOP header', async () => {
  const originalFetch = globalThis.fetch;
  let capturedUpstreamUrl = '';
  let capturedRedirect = '';

  await withServer(async (baseUrl) => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const target =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (target.startsWith('http://127.0.0.1:')) {
        return originalFetch(input, init);
      }

      capturedUpstreamUrl = target;
      capturedRedirect = init?.redirect || '';
      return new Response('<html><body>Auth Handler OK</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }) as typeof fetch;

    try {
      const res = await originalFetch(`${baseUrl}/__/auth/handler?apiKey=test&providerId=google.com`);
      assert.equal(res.status, 200);
      assert.equal(
        capturedUpstreamUrl,
        'https://aurumai-8f355.firebaseapp.com/__/auth/handler?apiKey=test&providerId=google.com'
      );
      assert.equal(capturedRedirect, 'manual');
      assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin-allow-popups');
      assert.match(await res.text(), /Auth Handler OK/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('Express server proxies /__/idtk, /__/stkn, /__/gapi and rewrites Google Auth/GAPI URLs in JS responses using https forwarded proto', async () => {
  const originalFetch = globalThis.fetch;
  const capturedUrls: string[] = [];

  await withServer(async (baseUrl) => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const target =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (target.startsWith('http://127.0.0.1:')) {
        return originalFetch(input, init);
      }

      capturedUrls.push(target);

      if (target.includes('/__/auth/handler.js')) {
        return new Response(
          [
            'const a = "https://identitytoolkit.googleapis.com/v2/projects";',
            'const b = "https://securetoken.googleapis.com/v1/token";',
            'const c = "https://www.googleapis.com/identitytoolkit/v3/relyingparty/";',
            'const d = "https://apis.google.com/js/api.js";',
            'const e = "https://accounts.google.com/o/oauth2/auth";',
          ].join('\n'),
          { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } }
        );
      }

      if (target.startsWith('https://apis.google.com/')) {
        return new Response(
          'const g="https://apis.google.com/_/scs/abc";const o="https://accounts.google.com/o/oauth2/auth";',
          { status: 200, headers: { 'Content-Type': 'application/javascript; charset=utf-8' } }
        );
      }

      return new Response(JSON.stringify({ ok: true, proxiedTarget: target }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const idtkRes = await originalFetch(`${baseUrl}/__/idtk/v1/projects?key=abc`);
      assert.equal(idtkRes.status, 200);
      assert.deepEqual(await idtkRes.json(), {
        ok: true,
        proxiedTarget: 'https://identitytoolkit.googleapis.com/v1/projects?key=abc',
      });

      const stknRes = await originalFetch(`${baseUrl}/__/stkn/v1/token?key=abc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=refresh_token',
      });
      assert.equal(stknRes.status, 200);
      assert.deepEqual(await stknRes.json(), {
        ok: true,
        proxiedTarget: 'https://securetoken.googleapis.com/v1/token?key=abc',
      });

      const handlerJsRes = await originalFetch(`${baseUrl}/__/auth/handler.js`, {
        headers: {
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'ais-pre-example.europe-west2.run.app',
        },
      });
      assert.equal(handlerJsRes.status, 200);
      const rewrittenHandler = await handlerJsRes.text();
      assert.match(rewrittenHandler, /https:\/\/ais-pre-example\.europe-west2\.run\.app\/__\/idtk\/v2\/projects/);
      assert.match(rewrittenHandler, /https:\/\/ais-pre-example\.europe-west2\.run\.app\/__\/stkn\/v1\/token/);
      assert.match(
        rewrittenHandler,
        /https:\/\/ais-pre-example\.europe-west2\.run\.app\/__\/gapis\/identitytoolkit\/v3\/relyingparty\//
      );
      assert.match(rewrittenHandler, /https:\/\/ais-pre-example\.europe-west2\.run\.app\/__\/gapi\/js\/api\.js/);
      assert.match(rewrittenHandler, /https:\/\/accounts\.google\.com\/o\/oauth2\/auth/);

      const gapiRes = await originalFetch(`${baseUrl}/__/gapi/js/api.js`, {
        headers: {
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'ais-pre-example.europe-west2.run.app',
        },
      });
      assert.equal(gapiRes.status, 200);
      const rewrittenGapi = await gapiRes.text();
      assert.match(rewrittenGapi, /https:\/\/ais-pre-example\.europe-west2\.run\.app\/__\/gapi\/_\/scs\/abc/);
      assert.match(rewrittenGapi, /https:\/\/accounts\.google\.com\/o\/oauth2\/auth/);
      assert.ok(capturedUrls.includes('https://apis.google.com/js/api.js'));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('Express server protects admin endpoints and validates admin login credentials', async () => {
  const prevUser = process.env.ADMIN_USERNAME;
  const prevPass = process.env.ADMIN_PASSWORD;
  const prevSecret = process.env.ADMIN_SECRET;
  process.env.ADMIN_USERNAME = 'test-admin';
  process.env.ADMIN_PASSWORD = 'StrongTestPassword123!';
  process.env.ADMIN_SECRET = 'signing-secret-xyz';

  try {
    await withServer(async (baseUrl) => {
      const unauth = await fetch(`${baseUrl}/api/admin/overview`);
      assert.equal(unauth.status, 401);

      const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'test-admin',
          password: 'StrongTestPassword123!',
        }),
      });
      assert.equal(loginRes.status, 200);
      const { token } = (await loginRes.json()) as { token: string };
      assert.ok(token);

      const overviewRes = await fetch(`${baseUrl}/api/admin/overview`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(overviewRes.status, 200);
      const overviewJson = (await overviewRes.json()) as {
        persistentAuthConfigured: boolean;
        apis: Array<{ name: string }>;
      };
      assert.equal(overviewJson.persistentAuthConfigured, true);
      assert.ok(overviewJson.apis.length >= 4);
    });
  } finally {
    if (prevUser === undefined) delete process.env.ADMIN_USERNAME;
    else process.env.ADMIN_USERNAME = prevUser;
    if (prevPass === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevPass;
    if (prevSecret === undefined) delete process.env.ADMIN_SECRET;
    else process.env.ADMIN_SECRET = prevSecret;
  }
});

test('Express server /__/idtk proxy retries transient HTTP 503 upstream failures and succeeds', async () => {
  const originalFetch = globalThis.fetch;
  let upstreamCalls = 0;

  await withServer(async (baseUrl) => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const target =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (target.startsWith('http://127.0.0.1:')) {
        return originalFetch(input, init);
      }

      upstreamCalls += 1;
      if (upstreamCalls === 1) {
        return new Response('Transient Upstream Error', { status: 503 });
      }
      return new Response(JSON.stringify({ recovered: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const res = await originalFetch(`${baseUrl}/__/idtk/v1/projects?key=abc`);
      assert.equal(res.status, 200);
      assert.equal(upstreamCalls, 2);
      assert.deepEqual(await res.json(), { recovered: true });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('Express server exposes /api/analyze/gpt-status and /api/analyze/gpt-validate safely', async () => {
  const prevKey = process.env.OPENAI_API_KEY;
  const originalFetch = globalThis.fetch;

  try {
    delete process.env.OPENAI_API_KEY;
    await withServer(async (baseUrl) => {
      const statusUnconf = await fetch(`${baseUrl}/api/analyze/gpt-status`);
      assert.equal(statusUnconf.status, 200);
      const statusJson = (await statusUnconf.json()) as { configured: boolean; model: string };
      assert.equal(statusJson.configured, false);

      const badPayload = await fetch(`${baseUrl}/api/analyze/gpt-validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(badPayload.status, 400);

      process.env.OPENAI_API_KEY = 'sk-test-validation-key';
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const target =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;

        if (target.startsWith('http://127.0.0.1:')) {
          return originalFetch(input, init);
        }

        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    alignmentConfirmed: true,
                    verificationNote: 'Multi-timeframe setup verified.',
                    riskAdvisory: 'Keep SL strict.',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch;

      const validateRes = await originalFetch(`${baseUrl}/api/analyze/gpt-validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          language: 'en',
          report: {
            decision: 'BUY',
            marketDirection: 'Bullish',
            goldReferencePrice: 2650,
            tradingPlan: {
              entryPrice: 2650,
              stopLoss: 2642,
              takeProfit1: 2666,
              riskToRewardRatio: 2.0,
            },
          },
        }),
      });
      assert.equal(validateRes.status, 200);
      const validateJson = (await validateRes.json()) as {
        ok: boolean;
        configured: boolean;
        alignmentConfirmed: boolean;
        verificationNote: string;
      };
      assert.equal(validateJson.ok, true);
      assert.equal(validateJson.configured, true);
      assert.equal(validateJson.alignmentConfirmed, true);
      assert.equal(validateJson.verificationNote, 'Multi-timeframe setup verified.');
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
  }
});

test('Express server /__/firestore/* streaming proxy forwards WebChannel channels and retries transient 503s', async () => {
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  let capturedUrl = '';

  await withServer(async (baseUrl) => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const target =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (target.startsWith('http://127.0.0.1:')) {
        return originalFetch(input, init);
      }

      attempts += 1;
      capturedUrl = target;
      if (attempts === 1) {
        return new Response('Transient Firestore Gateway Error', { status: 503 });
      }

      return new Response('12\n[[0,["c"]]]\n', {
        status: 200,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-HTTP-Session-Id': 'session-xyz-123',
        },
      });
    }) as typeof fetch;

    try {
      const res = await originalFetch(
        `${baseUrl}/__/firestore/google.firestore.v1.Firestore/Listen/channel?VER=8&RID=1234`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: 'count=1',
        }
      );
      assert.equal(res.status, 200);
      assert.equal(attempts, 2);
      assert.equal(
        capturedUrl,
        'https://firestore.googleapis.com/google.firestore.v1.Firestore/Listen/channel?VER=8&RID=1234'
      );
      assert.equal(res.headers.get('x-http-session-id'), 'session-xyz-123');
      assert.equal(res.headers.get('x-accel-buffering'), 'no');
      assert.match(await res.text(), /\[\[0,\["c"\]\]\]/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});



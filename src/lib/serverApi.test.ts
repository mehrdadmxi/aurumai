import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createExpressApp } from '../../server.ts';
import { clearNewsCacheForTests } from '../../server/newsService.ts';

process.env.AURUM_SKIP_DISK_TRANSLATION_CACHE = '1';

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
  const envKeys = [
    'OPENAI_API_KEY',
    'OPENAI_API_KEYS',
    'GENSPARK_API_KEY',
    'GENSPARK_API_KEYS',
    'EXPERIENTIALLABS_API_KEY',
    'EXPERIENTIALLABS_API_KEYS',
    'EXPLABS_API_KEY',
    'EXPLABS_API_KEYS',
    'XPL_API_KEY',
    'XPL_API_KEYS',
  ] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;

  try {
    for (const k of envKeys) delete process.env[k];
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
        provider?: string;
        alignmentConfirmed: boolean;
        verificationNote: string;
      };
      assert.equal(validateJson.ok, true);
      assert.equal(validateJson.configured, true);
      assert.equal(validateJson.provider, 'GPT');
      assert.equal(validateJson.alignmentConfirmed, true);
      assert.equal(validateJson.verificationNote, 'Multi-timeframe setup verified.');

      delete process.env.OPENAI_API_KEY;
      process.env.GENSPARK_API_KEY = 'gsk-test-validation-key';
      const gsStatusRes = await originalFetch(`${baseUrl}/api/analyze/gpt-status`);
      const gsStatusJson = (await gsStatusRes.json()) as { configured: boolean; model: string };
      assert.equal(gsStatusJson.configured, true);

      const gsValidateRes = await originalFetch(`${baseUrl}/api/analyze/gpt-validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          language: 'en',
          report: {
            decision: 'SELL',
            marketDirection: 'Bearish',
            goldReferencePrice: 2650,
            tradingPlan: {
              entryPrice: 2650,
              stopLoss: 2658,
              takeProfit1: 2634,
              riskToRewardRatio: 2.0,
            },
          },
        }),
      });
      const gsValidateJson = (await gsValidateRes.json()) as {
        ok: boolean;
        configured: boolean;
        provider?: string;
        alignmentConfirmed: boolean;
      };
      assert.equal(gsValidateJson.ok, true);
      assert.equal(gsValidateJson.configured, true);
      assert.equal(gsValidateJson.provider, 'Genspark');
      assert.equal(gsValidateJson.alignmentConfirmed, true);

      delete process.env.GENSPARK_API_KEY;
      process.env.EXPERIENTIALLABS_API_KEY = 'xpl_test_validation_key';
      const xplStatusRes = await originalFetch(`${baseUrl}/api/analyze/gpt-status`);
      const xplStatusJson = (await xplStatusRes.json()) as { configured: boolean; model: string };
      assert.equal(xplStatusJson.configured, true);

      const xplValidateRes = await originalFetch(`${baseUrl}/api/analyze/gpt-validate`, {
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
      const xplValidateJson = (await xplValidateRes.json()) as {
        ok: boolean;
        configured: boolean;
        provider?: string;
        alignmentConfirmed: boolean;
      };
      assert.equal(xplValidateJson.ok, true);
      assert.equal(xplValidateJson.configured, true);
      assert.equal(xplValidateJson.provider, 'ExperientialLabs');
      assert.equal(xplValidateJson.alignmentConfirmed, true);
    });
  } finally {
    globalThis.fetch = originalFetch;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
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

test('Express server fetches live gold from xaus.com/api/v1/spot and news from Marketaux API', async () => {
  const envKeys = [
    'GOLDAPI_API_KEY',
    'XAUS_SPOT_URL',
    'MARKETAUX_API_KEY',
    'MARKETAUX_API_KEYS',
    'NEWS_API_KEY',
  ] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;

  delete process.env.GOLDAPI_API_KEY;
  delete process.env.XAUS_SPOT_URL;
  delete process.env.MARKETAUX_API_KEYS;
  delete process.env.NEWS_API_KEY;
  process.env.MARKETAUX_API_KEY = 'FixtureMarketauxTestToken1234567890ABCDEF';

  const seenUrls: string[] = [];

  try {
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

        seenUrls.push(target);

        if (target.startsWith('https://xaus.com/api/v1/spot')) {
          return new Response(
            JSON.stringify({
              xau: { price: 3795.42, currency: 'USD', unit: 'troy_oz' },
              spot_usd_oz: 3795.42,
              updated_at: '2026-12-05T13:05:00.000Z',
              data_state: { status: 'fresh', as_of: '2026-12-05T13:04:58.000Z' },
              stale: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (target.startsWith('https://scanner.tradingview.com/')) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  s: 'OANDA:XAUUSD',
                  d: [3795.0, 3780.0, 3802.5, 3772.0, 0.4, 15.0],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (target.startsWith('https://api.marketaux.com/v1/news/all')) {
          return new Response(
            JSON.stringify({
              meta: { found: 1, returned: 1, limit: 12, page: 1 },
              data: [
                {
                  uuid: 'mx-1',
                  title: 'Gold steady as markets watch US inflation data',
                  description: 'Spot XAUUSD trades near session highs ahead of CPI.',
                  source: 'reuters.com',
                  published_at: new Date().toISOString(),
                  url: 'https://www.reuters.com/markets/gold-steady',
                  entities: [{ sentiment_score: 0.45 }],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        return new Response('{}', { status: 404 });
      }) as typeof fetch;

      const goldRes = await originalFetch(`${baseUrl}/api/market/gold?refresh=1`);
      assert.equal(goldRes.status, 200);
      const goldJson = (await goldRes.json()) as {
        market: { price: number; high: number; source: string; status: string };
      };
      assert.equal(goldJson.market.price, 3795.42);
      assert.equal(goldJson.market.high, 3802.5);
      assert.equal(goldJson.market.status, 'connected');
      assert.match(goldJson.market.source, /XAUS\.com/i);

      const newsRes = await originalFetch(`${baseUrl}/api/news?lang=en&refresh=1`);
      assert.equal(newsRes.status, 200);
      const newsJson = (await newsRes.json()) as {
        providerConfigured: boolean;
        providerName: string;
        status: string;
        items: Array<{ id: string; headline: string; goldImpact: string }>;
      };
      assert.equal(newsJson.providerConfigured, true);
      assert.equal(newsJson.providerName, 'Marketaux');
      assert.equal(newsJson.status, 'connected');
      assert.equal(newsJson.items.length, 1);
      assert.equal(newsJson.items[0].id, 'mx-1');
      assert.equal(newsJson.items[0].goldImpact, 'Bullish');

      const marketauxReqUrl = seenUrls.find((u) =>
        u.startsWith('https://api.marketaux.com/v1/news/all')
      );
      assert.ok(marketauxReqUrl);
      assert.ok(marketauxReqUrl.includes('api_token=FixtureMarketauxTestToken1234567890ABCDEF'));
      const decodedMarketauxSearch = decodeURIComponent(
        new URL(marketauxReqUrl).searchParams.get('search') || ''
      );
      for (const kw of [
        'XAUUSD',
        'Gold',
        'Gold Price',
        'Gold Market',
        'Federal Reserve',
        'US Dollar',
        'Inflation',
        'Interest Rates',
        'Geopolitical Risk',
      ]) {
        assert.ok(
          decodedMarketauxSearch.includes(kw),
          `Expected Marketaux query to include ${kw}`
        );
      }
    });
  } finally {
    globalThis.fetch = originalFetch;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});

test('Express server /api/news merges working RSS URLs even without API keys and filters out non-gold articles', async () => {
  const envKeys = [
    'MARKETAUX_API_KEY',
    'MARKETAUX_API_KEYS',
    'NEWS_API_KEY',
    'NEWS_RSS_URLS',
  ] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;

  for (const k of envKeys) delete process.env[k];

  const recentRfc = new Date(Date.now() - 30 * 60_000).toUTCString();
  const olderRfc = new Date(Date.now() - 90 * 60_000).toUTCString();
  const seenRssUrls: string[] = [];

  try {
    process.env.NEWS_RSS_URLS2 = 'https://custom-rss.example.com/gold.xml';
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

        seenRssUrls.push(target);

        if (target.startsWith('https://www.investing.com/rss/news_11.rss')) {
          return new Response(
            `<?xml version="1.0"?><rss version="2.0"><channel>
              <item><title>Gold surges as Federal Reserve signals rate pause</title><link>https://www.investing.com/news/gold-surges</link><pubDate>${recentRfc}</pubDate></item>
              <item><title>Crude oil inventories rise slightly</title><link>https://www.investing.com/news/oil</link><pubDate>${olderRfc}</pubDate></item>
            </channel></rss>`,
            { status: 200, headers: { 'Content-Type': 'application/xml' } }
          );
        }

        if (target.startsWith('https://news.google.com/rss/search')) {
          return new Response(
            `<?xml version="1.0"?><rss version="2.0"><channel>
              <item><title>US Dollar slips after soft CPI inflation report - Reuters</title><link>https://news.google.com/rss/articles/reuters-1</link><pubDate>${olderRfc}</pubDate><source>Reuters</source></item>
              <item><title>Residential fire breaks out near Gold Beach</title><link>https://news.google.com/rss/articles/noise-1</link><pubDate>${recentRfc}</pubDate><source>Local</source></item>
            </channel></rss>`,
            { status: 200, headers: { 'Content-Type': 'application/xml' } }
          );
        }

        return new Response('Unavailable', { status: 503 });
      }) as typeof fetch;

      const res = await originalFetch(`${baseUrl}/api/news?lang=en&refresh=1`);
      assert.equal(res.status, 200);
      const json = (await res.json()) as {
        providerConfigured: boolean;
        providerName: string;
        status: string;
        error: string | null;
        items: Array<{ headline: string; source: string }>;
      };
      assert.equal(json.providerConfigured, true);
      assert.equal(json.status, 'connected');
      assert.equal(json.error, null);
      assert.match(json.providerName, /Google News/);
      assert.match(json.providerName, /Investing\.com/);
      assert.equal(json.items.length, 2);
      assert.equal(json.items[0].headline, 'Gold surges as Federal Reserve signals rate pause');
      assert.equal(json.items[1].headline, 'US Dollar slips after soft CPI inflation report');
      assert.ok(seenRssUrls.some((u) => u.includes('q=gold+market+analysis')));
      assert.ok(seenRssUrls.some((u) => u.includes('q=Federal+Reserve+interest+rates')));
      assert.ok(seenRssUrls.some((u) => u.includes('q=global+economic+news')));
      assert.ok(seenRssUrls.includes('https://custom-rss.example.com/gold.xml'));
    });
  } finally {
    delete process.env.NEWS_RSS_URLS2;
    globalThis.fetch = originalFetch;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});

test('Express server /api/news?lang=fa translates long-ID RSS headlines into Persian', async () => {
  const envKeys = [
    'GEMINI_API_KEY',
    'GEMINI_API_KEYS',
    'OPENAI_API_KEY',
    'GENSPARK_API_KEY',
    'MARKETAUX_API_KEY',
    'MARKETAUX_API_KEYS',
    'NEWS_API_KEY',
  ] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;

  for (const k of envKeys) delete process.env[k];
  process.env.OPENAI_API_KEY = 'sk-test-fa-translation';
  clearNewsCacheForTests();

  const recentRfc = new Date(Date.now() - 15 * 60_000).toUTCString();
  const longGuid = 'CBMi' + 'A'.repeat(240);

  try {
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

        if (target.startsWith('https://news.google.com/rss/search')) {
          return new Response(
            `<?xml version="1.0"?><rss version="2.0"><channel>
              <item><title>Gold rises as Fed signals rate pause - Reuters</title><link>https://news.google.com/rss/articles/${longGuid}</link><guid>${longGuid}</guid><pubDate>${recentRfc}</pubDate><source>Reuters</source></item>
            </channel></rss>`,
            { status: 200, headers: { 'Content-Type': 'application/xml' } }
          );
        }

        if (target.includes('/chat/completions')) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      translations: [
                        {
                          id: '1',
                          headlineFa: 'افزایش قیمت طلا همزمان با سیگنال توقف نرخ بهره توسط فدرال رزرو',
                        },
                      ],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        return new Response('Unavailable', { status: 503 });
      }) as typeof fetch;

      const res = await originalFetch(`${baseUrl}/api/news?lang=fa&refresh=1`);
      assert.equal(res.status, 200);
      const json = (await res.json()) as {
        status: string;
        items: Array<{ id: string; headline: string; headlineFa?: string }>;
      };
      assert.equal(json.status, 'connected');
      assert.equal(json.items.length, 1);
      assert.equal(json.items[0].id, longGuid);
      assert.match(json.items[0].headlineFa || '', /فدرال رزرو/);
    });
  } finally {
    globalThis.fetch = originalFetch;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});

test('Express server /api/analyze uses Cloudflare Vision specialists and convenes Entry-Point AI Council on BUY setup', async () => {
  const envKeys = [
    'GEMINI_API_KEY',
    'GEMINI_API_KEYS',
    'OPENAI_API_KEY',
    'OPENAI_API_KEYS',
    'GENSPARK_API_KEY',
    'EXPERIENTIALLABS_API_KEY',
    'CLOUDFLARE_ACCOUNT_ID',
    'CLOUDFLARE_API_TOKEN',
  ] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;

  for (const k of envKeys) delete process.env[k];
  process.env.CLOUDFLARE_ACCOUNT_ID = 'cf-acct-test-1234';
  process.env.CLOUDFLARE_API_TOKEN = 'cf-token-test-abcd';

  const seenModels: string[] = [];
  const tinyPngBase64 =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO2nX4oAAAAASUVORK5CYII=';

  try {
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

        if (target.startsWith('https://xaus.com/api/v1/spot')) {
          return new Response(
            JSON.stringify({ spot_usd_oz: 2652.0, stale: false }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (target.startsWith('https://scanner.tradingview.com/')) {
          return new Response(
            JSON.stringify({ data: [{ s: 'OANDA:XAUUSD', d: [2652, 2645, 2660, 2640, 0.2, 5.0] }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (target.includes('/ai/v1/chat/completions')) {
          const parsedBody = JSON.parse(String(init?.body || '{}')) as { model?: string };
          const model = parsedBody.model || '';
          seenModels.push(model);

          if (model === '@cf/google/gemma-4-26b-a4b-it') {
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        finalDecision: 'BUY',
                        marketDirection: 'Bullish XAUUSD after 15M liquidity sweep',
                        chartInspections: [
                          {
                            timeframeSlot: '1H',
                            isFinancialChart: true,
                            detectedSymbol: 'XAUUSD',
                            isXauusdOrGold: true,
                            detectedTimeframe: '1H',
                            matchesSelectedSlot: true,
                            isReadable: true,
                            priceAxisVisible: true,
                            timeAxisVisible: true,
                            visibleIndicators: ['EMA 50'],
                            appearsIncompleteOrStale: false,
                            extractedCurrentPrice: 2652,
                            notes: '1H bullish structure',
                          },
                        ],
                        analysis1H: {
                          mainTrend: 'Bullish',
                          marketStructure: 'Higher highs & higher lows',
                          importantLevels: '2640 demand, 2670 supply',
                          technicalObservations: 'Strong momentum above 2645',
                        },
                        analysis15M: {
                          marketStructure: 'BOS upward',
                          liquidity: 'Swept SSL at 2646',
                          bosChochMss: 'Bullish BOS at 2650',
                          fvgOrderBlocks: '15M FVG 2648-2652',
                          importantLevels: '2646 / 2668',
                        },
                        analysis5M: {
                          entryConfirmation: 'Bullish engulfing from 5M FVG',
                          candlestickConfirmation: 'Strong rejection wick + engulfing',
                          entryZone: '2650 - 2652',
                          setupValidity: 'Valid at current market',
                        },
                        tradingPlan: {
                          entryZone: '2650 - 2652',
                          entryPrice: 2651,
                          stopLoss: 2643,
                          takeProfit1: 2667,
                          takeProfit2: 2675,
                          takeProfit3: 2683,
                          entryTimeframe: '5M',
                          invalidationLevel: '2642',
                          invalidationPrice: 2642,
                          plannedVsCurrentNote: 'Aligned with live reference price',
                        },
                        scores: {
                          priceAction: 8,
                          marketStructure: 8,
                          volume: null,
                          candlestickConfirmation: 8,
                          multiTimeframeAlignment: 9,
                          fundamentalContext: null,
                          explanations: {
                            priceAction: 'Clean impulse',
                            marketStructure: 'Aligned BOS',
                            volume: 'N/A',
                            candlestickConfirmation: '5M engulfing',
                            multiTimeframeAlignment: '1H+15M+5M bullish',
                            fundamentalContext: 'N/A',
                          },
                        },
                        fundamentalContext: {
                          relevantEvents: 'Unavailable',
                          newsImpact: 'N/A',
                          usdContext: 'Neutral',
                          riskConditions: 'Standard SL risk',
                        },
                        setupInvalidation: '5M close below 2643 invalidates setup',
                        detailedExplanation: {
                          decisionReason: '1H bullish trend + 15M sweep + 5M trigger',
                          supportingConfirmations: 'FVG + engulfing trigger',
                          timeframeAlignment: 'Aligned across 1H, 15M, 5M',
                          invalidationConditions: 'Break below 2643',
                          priceProximityCheck: 'Entry sits 1 USD from live price',
                        },
                      }),
                    },
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }

          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      stance: model.includes('glm') ? 'CAUTION' : 'APPROVE',
                      confidence: model.includes('glm') ? 72 : 85,
                      summary: `Specialist ${model} verified BUY entry near 2651 with 1:2 RR.`,
                      keyRisk: 'Watch US session volatility around 2655.',
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        return new Response('Unavailable', { status: 503 });
      }) as typeof fetch;

      const statusRes = await originalFetch(`${baseUrl}/api/analyze/gpt-status`);
      const statusJson = (await statusRes.json()) as {
        cloudflareAiConfigured?: boolean;
        cloudflareAiMode?: string;
        cloudflareModelCount?: number;
      };
      assert.equal(statusJson.cloudflareAiConfigured, true);
      assert.equal(statusJson.cloudflareAiMode, 'rest');
      assert.equal(statusJson.cloudflareModelCount, 9);

      const analyzeRes = await originalFetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-client-id': 'cf-test-client' },
        body: JSON.stringify({
          language: 'en',
          skipGptReview: true,
          charts: [
            { timeframe: '1H', fileName: '1h.png', mimeType: 'image/png', sizeBytes: 120, base64: tinyPngBase64 },
            { timeframe: '15M', fileName: '15m.png', mimeType: 'image/png', sizeBytes: 120, base64: tinyPngBase64 },
            { timeframe: '5M', fileName: '5m.png', mimeType: 'image/png', sizeBytes: 120, base64: tinyPngBase64 },
          ],
        }),
      });
      assert.equal(analyzeRes.status, 200);
      const ndjson = await analyzeRes.text();
      const lines = ndjson
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { type: string; report?: { decision: string; visionProvider?: string; aiCouncil?: { triggered: boolean; totalModels: number; approveCount: number; verdicts: Array<{ modelId: string }> } } });

      const completeEvt = lines.find((e) => e.type === 'complete');
      assert.ok(completeEvt?.report);
      assert.equal(completeEvt.report.decision, 'BUY');
      assert.equal(completeEvt.report.visionProvider, '@cf/google/gemma-4-26b-a4b-it');
      assert.ok(completeEvt.report.aiCouncil?.triggered);
      assert.ok((completeEvt.report.aiCouncil?.totalModels || 0) >= 5);
      assert.ok(seenModels.includes('@cf/qwen/qwen3.8-27b'));
      assert.ok(seenModels.includes('@cf/meta/llama-3.3-70b-instruct-fp8-fast'));
      assert.ok(seenModels.includes('@cf/openai/gpt-oss-20b'));
      assert.ok(seenModels.includes('@cf/qwen/qwen2.5-coder-32b-instruct'));
      assert.ok(seenModels.includes('@cf/zai-org/glm-4.7-flash'));
      assert.ok(seenModels.includes('@cf/moondream/moondream3.1-9B-A2B'));
    });
  } finally {
    globalThis.fetch = originalFetch;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});

test('Express server /api/news?lang=fa falls back to Cloudflare Llama 3.1 8B Ultra-Fast when Gemini and GPT are unavailable', async () => {
  const envKeys = [
    'GEMINI_API_KEY',
    'GEMINI_API_KEYS',
    'OPENAI_API_KEY',
    'OPENAI_API_KEYS',
    'GENSPARK_API_KEY',
    'GENSPARK_API_KEYS',
    'EXPERIENTIALLABS_API_KEY',
    'EXPERIENTIALLABS_API_KEYS',
    'EXPLABS_API_KEY',
    'EXPLABS_API_KEYS',
    'XPL_API_KEY',
    'XPL_API_KEYS',
    'MARKETAUX_API_KEY',
    'MARKETAUX_API_KEYS',
    'NEWS_API_KEY',
    'CLOUDFLARE_ACCOUNT_ID',
    'CLOUDFLARE_API_TOKEN',
  ] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;

  for (const k of envKeys) delete process.env[k];
  process.env.CLOUDFLARE_ACCOUNT_ID = 'cf-news-acct';
  process.env.CLOUDFLARE_API_TOKEN = 'cf-news-token';
  clearNewsCacheForTests();

  const recentRfc = new Date(Date.now() - 10 * 60_000).toUTCString();
  let usedCfFastModel = '';

  try {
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

        if (target.startsWith('https://news.google.com/rss/search')) {
          return new Response(
            `<?xml version="1.0"?><rss version="2.0"><channel>
              <item><title>Gold holds gains ahead of US CPI inflation report - Reuters</title><link>https://news.google.com/rss/articles/cf-news-1</link><guid>cf-news-1</guid><pubDate>${recentRfc}</pubDate><source>Reuters</source></item>
            </channel></rss>`,
            { status: 200, headers: { 'Content-Type': 'application/xml' } }
          );
        }

        if (target.includes('/ai/v1/chat/completions')) {
          const parsedBody = JSON.parse(String(init?.body || '{}')) as { model?: string };
          usedCfFastModel = parsedBody.model || '';
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      translations: [
                        {
                          id: '1',
                          headlineFa: 'تثبیت رشد قیمت طلا پیش از انتشار گزارش تورم CPI آمریکا',
                        },
                      ],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        return new Response('Unavailable', { status: 503 });
      }) as typeof fetch;

      const res = await originalFetch(`${baseUrl}/api/news?lang=fa&refresh=1`);
      assert.equal(res.status, 200);
      const json = (await res.json()) as {
        status: string;
        items: Array<{ id: string; headlineFa?: string }>;
      };
      assert.equal(json.status, 'connected');
      assert.equal(usedCfFastModel, '@cf/meta/llama-3.1-8b-instruct-fast');
      assert.match(json.items[0]?.headlineFa || '', /تورم CPI/);
    });
  } finally {
    globalThis.fetch = originalFetch;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});

test('Express server /api/admin/apis/check requires auth, verifies live endpoints without leaking secrets, and /api/analyze/gpt-status includes Gemini readiness', async () => {
  const prevUser = process.env.ADMIN_USERNAME;
  const prevPass = process.env.ADMIN_PASSWORD;
  const prevSecret = process.env.ADMIN_SECRET;
  const prevCfAcct = process.env.CLOUDFLARE_ACCOUNT_ID;
  const prevCfTok = process.env.CLOUDFLARE_API_TOKEN;
  const prevGemKey = process.env.GEMINI_API_KEY;
  const prevGemKeys = process.env.GEMINI_API_KEYS;
  const originalFetch = globalThis.fetch;

  process.env.ADMIN_USERNAME = 'diag-admin';
  process.env.ADMIN_PASSWORD = 'DiagPassword123!';
  process.env.ADMIN_SECRET = 'diag-secret-xyz';
  process.env.CLOUDFLARE_ACCOUNT_ID = 'cf-acct-diag';
  process.env.CLOUDFLARE_API_TOKEN = 'cf-token-diag';
  delete process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEYS;

  const recentRfc = new Date(Date.now() - 10 * 60_000).toUTCString();

  try {
    await withServer(async (baseUrl) => {
      const unauthCheck = await fetch(`${baseUrl}/api/admin/apis/check`, { method: 'POST' });
      assert.equal(unauthCheck.status, 401);

      const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'diag-admin', password: 'DiagPassword123!' }),
      });
      assert.equal(loginRes.status, 200);
      const { token } = (await loginRes.json()) as { token: string };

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
        if (target.startsWith('https://xaus.com/api/v1/spot')) {
          return new Response(JSON.stringify({ spot_usd_oz: 2660.5, stale: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (target.startsWith('https://scanner.tradingview.com/')) {
          return new Response(
            JSON.stringify({ data: [{ s: 'OANDA:XAUUSD', d: [2660.5, 2650, 2670, 2645, 0.3, 8] }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (target.startsWith('https://news.google.com/rss/search')) {
          return new Response(
            `<?xml version="1.0"?><rss version="2.0"><channel><item><title>Gold rises on soft USD - Reuters</title><link>https://news.google.com/rss/articles/diag1</link><pubDate>${recentRfc}</pubDate><source>Reuters</source></item></channel></rss>`,
            { status: 200, headers: { 'Content-Type': 'application/xml' } }
          );
        }
        if (target.includes('/ai/v1/chat/completions')) {
          return new Response(
            JSON.stringify({ choices: [{ message: { content: 'OK' } }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('Unavailable', { status: 503 });
      }) as typeof fetch;

      const checkRes = await originalFetch(`${baseUrl}/api/admin/apis/check`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(checkRes.status, 200);
      const rawText = await checkRes.text();
      assert.ok(!rawText.includes('cf-token-diag'), 'Response must never leak raw CF token');

      const diag = JSON.parse(rawText) as {
        anyAiReady: boolean;
        results: Array<{ name: string; ok: boolean; detail: string }>;
        apis: Array<{ name: string; status: string }>;
      };
      assert.equal(diag.anyAiReady, true);
      const cfProbe = diag.results.find((r) => r.name === 'CloudflareAI');
      assert.equal(cfProbe?.ok, true);
      const goldProbe = diag.results.find((r) => r.name === 'GoldAPI');
      assert.equal(goldProbe?.ok, true);

      const statusRes = await originalFetch(`${baseUrl}/api/analyze/gpt-status`);
      assert.equal(statusRes.status, 200);
      const statusJson = (await statusRes.json()) as {
        geminiConfigured?: boolean;
        geminiHealthyKeys?: number;
        geminiTotalKeys?: number;
      };
      assert.equal(statusJson.geminiConfigured, false);
      assert.equal(statusJson.geminiHealthyKeys, 0);
      assert.equal(statusJson.geminiTotalKeys, 0);
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (prevUser === undefined) delete process.env.ADMIN_USERNAME;
    else process.env.ADMIN_USERNAME = prevUser;
    if (prevPass === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevPass;
    if (prevSecret === undefined) delete process.env.ADMIN_SECRET;
    else process.env.ADMIN_SECRET = prevSecret;
    if (prevCfAcct === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID;
    else process.env.CLOUDFLARE_ACCOUNT_ID = prevCfAcct;
    if (prevCfTok === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = prevCfTok;
    if (prevGemKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGemKey;
    if (prevGemKeys === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = prevGemKeys;
  }
});

test('Cloudflare Moondream 3.1 sends native { task: "query", image, question } schema via /ai/run endpoint', async () => {
  const prevAcct = process.env.CLOUDFLARE_ACCOUNT_ID;
  const prevTok = process.env.CLOUDFLARE_API_TOKEN;
  const originalFetch = globalThis.fetch;
  process.env.CLOUDFLARE_ACCOUNT_ID = 'cf-md-acct';
  process.env.CLOUDFLARE_API_TOKEN = 'cf-md-token';

  const captured: { url: string; payload: Record<string, unknown> | null } = {
    url: '',
    payload: null,
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const target =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    captured.url = target;
    captured.payload = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    return new Response(
      JSON.stringify({ result: { answer: 'Price sits near 2651 with bullish engulfing candle.' } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const { scoutChartWithMoondream } = await import('../../server/cloudflareAiService.ts');
    const note = await scoutChartWithMoondream({
      chart5mDataUrl: 'data:image/png;base64,AAAA',
    });
    assert.match(captured.url, /\/ai\/run\/@cf\/moondream\/moondream3\.1-9B-A2B$/);
    assert.equal(captured.payload?.task, 'query');
    assert.equal(captured.payload?.image, 'data:image/png;base64,AAAA');
    assert.equal(typeof captured.payload?.question, 'string');
    assert.match(note, /2651/);
  } finally {
    globalThis.fetch = originalFetch;
    if (prevAcct === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID;
    else process.env.CLOUDFLARE_ACCOUNT_ID = prevAcct;
    if (prevTok === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = prevTok;
  }
});

test('OpenAI-compatible providers sanitize "GPT" placeholder model and auto-discover granted aliases on 403 model_not_granted', async () => {
  const prevModel = process.env.OPENAI_MODEL;
  const prevGensparkModel = process.env.GENSPARK_MODEL;
  const prevXpl = process.env.EXPERIENTIALLABS_API_KEY;
  const originalFetch = globalThis.fetch;

  process.env.OPENAI_MODEL = 'GPT';
  process.env.GENSPARK_MODEL = 'https://www.genspark.ai/api/v1';
  process.env.EXPERIENTIALLABS_API_KEY = 'xpl_test_discovery_key';

  const { clearGptCooldownsForTests, getGensparkModelName, getGptModelName, reviewAnalysisWithGpt } =
    await import('../../server/openaiService.ts');
  clearGptCooldownsForTests();
  assert.equal(getGptModelName(), 'gpt-4o-mini');
  assert.equal(getGensparkModelName(), 'gpt-4o');

  const seenModels: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/models')) {
      return new Response(
        JSON.stringify({
          data: [{ id: 'xpl-fast-chat' }, { id: 'gpt-4.1-mini' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/chat/completions')) {
      const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
      seenModels.push(String(body.model || ''));
      if (body.model === 'gpt-4o') {
        return new Response(
          JSON.stringify({
            error: {
              message: 'The requested model alias is not granted to this identity.',
              code: 'model_not_granted',
            },
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (body.model === 'gpt-4.1-mini') {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    alignmentConfirmed: true,
                    verificationNote: 'Auto-discovered granted alias succeeded.',
                    riskAdvisory: 'Maintain 1:2 RR.',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const result = await reviewAnalysisWithGpt({
      language: 'en',
      decision: 'BUY',
      marketDirection: 'Bullish',
      entryPrice: 3620,
      stopLoss: 3610,
      takeProfit1: 3640,
      rrRatio: 2,
      goldReferencePrice: 3620,
      newsSummary: 'Quiet',
      timeframeSummary: 'Bullish 1H/15M/5M',
    });
    assert.deepEqual(seenModels, ['gpt-4o', 'gpt-4.1-mini']);
    assert.equal(result.alignmentConfirmed, true);
    assert.match(result.verificationNote, /Auto-discovered/);
  } finally {
    globalThis.fetch = originalFetch;
    clearGptCooldownsForTests();
    if (prevModel === undefined) delete process.env.OPENAI_MODEL;
    else process.env.OPENAI_MODEL = prevModel;
    if (prevGensparkModel === undefined) delete process.env.GENSPARK_MODEL;
    else process.env.GENSPARK_MODEL = prevGensparkModel;
    if (prevXpl === undefined) delete process.env.EXPERIENTIALLABS_API_KEY;
    else process.env.EXPERIENTIALLABS_API_KEY = prevXpl;
  }
});

test('/api/analyze emits 5M entry stage after confirmations/RR, falls back from Gemini 403 to free Cloudflare models, and uses GPT only inside Entry-Point Council on BUY/SELL', async () => {
  const envKeys = [
    'GEMINI_API_KEY',
    'GEMINI_API_KEYS',
    'OPENAI_API_KEY',
    'OPENAI_API_KEYS',
    'GENSPARK_API_KEY',
    'EXPERIENTIALLABS_API_KEY',
    'CLOUDFLARE_ACCOUNT_ID',
    'CLOUDFLARE_API_TOKEN',
  ] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;
  const { clearGeminiCooldownsForTests } = await import('../../server/geminiPool.ts');
  const { clearGptCooldownsForTests } = await import('../../server/openaiService.ts');
  const { extractJsonObjectFromModelText } = await import('./aiCouncil.ts');

  // Verify thinking tags & extra braces do not break JSON extraction
  const extracted = extractJsonObjectFromModelText(
    '<thought>Checking levels {2650} first...</thought>\n```json\n{"finalDecision":"BUY","score":8}\n```'
  );
  assert.equal(extracted.finalDecision, 'BUY');

  for (const k of envKeys) delete process.env[k];
  clearGeminiCooldownsForTests();
  clearGptCooldownsForTests();
  process.env.GEMINI_API_KEY = 'invalid-gemini-key-403';
  process.env.OPENAI_API_KEY = 'sk-council-only-key';
  process.env.CLOUDFLARE_ACCOUNT_ID = 'cf-acct-fb';
  process.env.CLOUDFLARE_API_TOKEN = 'cf-tok-fb';

  const tinyPngBase64 =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO2nX4oAAAAASUVORK5CYII=';

  let openaiVisionCalled = false;
  let openaiCouncilCalled = false;
  let geminiCalls = 0;

  try {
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

        if (target.includes('generativelanguage.googleapis.com')) {
          geminiCalls += 1;
          return new Response(
            JSON.stringify({
              error: { code: 403, message: 'API_KEY_INVALID', status: 'PERMISSION_DENIED' },
            }),
            { status: 403, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (target.startsWith('https://api.openai.com/')) {
          const bodyStr = String(init?.body || '');
          if (bodyStr.includes('image_url')) {
            openaiVisionCalled = true;
          } else {
            openaiCouncilCalled = true;
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      alignmentConfirmed: true,
                      verificationNote: 'GPT Entry-Point Council agrees on 1:2 RR BUY.',
                      riskAdvisory: 'Respect 2643 invalidation.',
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (target.startsWith('https://xaus.com/api/v1/spot')) {
          return new Response(JSON.stringify({ spot_usd_oz: 2652.0, stale: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (target.startsWith('https://scanner.tradingview.com/')) {
          return new Response(
            JSON.stringify({ data: [{ s: 'OANDA:XAUUSD', d: [2652, 2645, 2660, 2640, 0.2, 5.0] }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (target.includes('/ai/v1/chat/completions')) {
          const parsedBody = JSON.parse(String(init?.body || '{}')) as { model?: string };
          const model = parsedBody.model || '';
          if (model === '@cf/google/gemma-4-26b-a4b-it') {
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: [
                        { type: 'thinking', text: 'Inspecting charts...' },
                        {
                          type: 'text',
                          text: JSON.stringify({
                            finalDecision: 'BUY',
                            marketDirection: 'Bullish continuation',
                            chartInspections: [
                              {
                                timeframeSlot: '1H',
                                isFinancialChart: true,
                                detectedSymbol: 'XAUUSD',
                                isXauusdOrGold: true,
                                detectedTimeframe: '1H',
                                matchesSelectedSlot: true,
                                isReadable: true,
                                priceAxisVisible: true,
                                timeAxisVisible: true,
                                visibleIndicators: [],
                                appearsIncompleteOrStale: false,
                                extractedCurrentPrice: 2652,
                                notes: 'Readable',
                              },
                            ],
                            analysis1H: {
                              mainTrend: 'Bullish',
                              marketStructure: 'HH/HL',
                              importantLevels: '2640-2675',
                              technicalObservations: 'Clean order flow',
                            },
                            analysis15M: {
                              marketStructure: 'BOS',
                              liquidity: 'SSL swept',
                              bosChochMss: 'BOS 2650',
                              fvgOrderBlocks: 'FVG 2648-2652',
                              importantLevels: '2646 / 2668',
                            },
                            analysis5M: {
                              entryConfirmation: 'Bullish engulfing',
                              candlestickConfirmation: 'Rejection wick',
                              entryZone: '2650-2652',
                              setupValidity: 'Valid',
                            },
                            tradingPlan: {
                              entryZone: '2650-2652',
                              entryPrice: 2651,
                              stopLoss: 2643,
                              takeProfit1: 2667,
                              takeProfit2: 2675,
                              takeProfit3: 2683,
                              entryTimeframe: '5M',
                              invalidationLevel: '2642',
                              invalidationPrice: 2642,
                              plannedVsCurrentNote: 'Aligned',
                            },
                            scores: {
                              priceAction: 8,
                              marketStructure: 8,
                              volume: null,
                              candlestickConfirmation: 8,
                              multiTimeframeAlignment: 9,
                              fundamentalContext: null,
                              explanations: {
                                priceAction: 'Strong',
                                marketStructure: 'Aligned',
                                volume: 'N/A',
                                candlestickConfirmation: 'Engulfing',
                                multiTimeframeAlignment: 'Aligned',
                                fundamentalContext: 'N/A',
                              },
                            },
                            fundamentalContext: {
                              relevantEvents: 'Unavailable',
                              newsImpact: 'N/A',
                              usdContext: 'Neutral',
                              riskConditions: 'Normal',
                            },
                            setupInvalidation: 'Close below 2643',
                            detailedExplanation: {
                              decisionReason: '1H/15M/5M aligned',
                              supportingConfirmations: 'FVG + sweep',
                              timeframeAlignment: 'Aligned',
                              invalidationConditions: 'Below 2643',
                              priceProximityCheck: 'Spot aligned',
                            },
                          }),
                        },
                      ],
                    },
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }

          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      stance: 'APPROVE',
                      confidence: 86,
                      summary: `Council member ${model} approves setup.`,
                      keyRisk: 'None',
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        return new Response('Unavailable', { status: 503 });
      }) as typeof fetch;

      const analyzeRes = await originalFetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-client-id': 'fallback-order-client' },
        body: JSON.stringify({
          language: 'fa',
          charts: [
            { timeframe: '1H', fileName: '1h.png', mimeType: 'image/png', sizeBytes: 120, base64: tinyPngBase64 },
            { timeframe: '15M', fileName: '15m.png', mimeType: 'image/png', sizeBytes: 120, base64: tinyPngBase64 },
            { timeframe: '5M', fileName: '5m.png', mimeType: 'image/png', sizeBytes: 120, base64: tinyPngBase64 },
          ],
        }),
      });
      assert.equal(analyzeRes.status, 200);
      const events = (await analyzeRes.text())
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) =>
          JSON.parse(l) as {
            type: string;
            stage?: number;
            stageKey?: string;
            report?: {
              decision: string;
              visionProvider?: string;
              detailedExplanation?: { supportingConfirmations: string };
              aiCouncil?: { verdicts: Array<{ provider: string }> };
            };
          }
        );

      const stageKeys = events.filter((e) => e.type === 'stage').map((e) => e.stageKey);
      const evalIdx = stageKeys.indexOf('evaluating_confirmations');
      const entryIdx = stageKeys.indexOf('finding_5m_entry');
      assert.ok(evalIdx >= 0 && entryIdx > evalIdx, `Expected finding_5m_entry after evaluating_confirmations, got: ${stageKeys.join(' -> ')}`);

      // Should break immediately on first 403 without looping all 3 Gemini models
      assert.equal(geminiCalls, 1);
      assert.equal(openaiVisionCalled, false, 'GPT must never be used for chart Vision outside council');
      assert.equal(openaiCouncilCalled, true, 'Working GPT must participate inside Entry-Point Council');

      const completeEvt = events.find((e) => e.type === 'complete');
      assert.ok(completeEvt?.report);
      assert.equal(completeEvt.report.decision, 'BUY');
      assert.equal(completeEvt.report.visionProvider, '@cf/google/gemma-4-26b-a4b-it');
      assert.ok(
        completeEvt.report.aiCouncil?.verdicts.some((v) => v.provider === 'GPT'),
        'Expected GPT verdict inside aiCouncil'
      );
      assert.ok(
        !/Second-Opinion|تاییدیه دوگانه/i.test(
          completeEvt.report.detailedExplanation?.supportingConfirmations || ''
        ),
        'Must not emit standalone GPT second-opinion note outside council'
      );
    });
  } finally {
    globalThis.fetch = originalFetch;
    clearGeminiCooldownsForTests();
    clearGptCooldownsForTests();
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});

test('/api/analyze surfaces Cloudflare error cleanly (not Gemini auth) if free models also fail, and never calls GPT on NO TRADE', async () => {
  const envKeys = [
    'GEMINI_API_KEY',
    'GEMINI_API_KEYS',
    'OPENAI_API_KEY',
    'CLOUDFLARE_ACCOUNT_ID',
    'CLOUDFLARE_API_TOKEN',
  ] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;
  const { clearGeminiCooldownsForTests, markGeminiKeyAuthBlocked } = await import(
    '../../server/geminiPool.ts'
  );

  for (const k of envKeys) delete process.env[k];
  clearGeminiCooldownsForTests();
  process.env.GEMINI_API_KEY = 'pre-blocked-gemini-key';
  markGeminiKeyAuthBlocked('pre-blocked-gemini-key', 'auth');
  process.env.OPENAI_API_KEY = 'sk-should-not-run-on-no-trade';
  process.env.CLOUDFLARE_ACCOUNT_ID = 'cf-acct-err';
  process.env.CLOUDFLARE_API_TOKEN = 'cf-tok-err';

  const tinyPngBase64 =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO2nX4oAAAAASUVORK5CYII=';

  let gptCalls = 0;

  try {
    await withServer(async (baseUrl) => {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const target =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;

        if (target.startsWith('http://127.0.0.1:')) return originalFetch(input, init);
        if (target.startsWith('https://api.openai.com/')) {
          gptCalls += 1;
          return new Response('{}', { status: 200 });
        }
        if (target.startsWith('https://xaus.com/api/v1/spot')) {
          return new Response(JSON.stringify({ spot_usd_oz: 2650, stale: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (target.startsWith('https://scanner.tradingview.com/')) {
          return new Response(
            JSON.stringify({ data: [{ s: 'OANDA:XAUUSD', d: [2650, 2645, 2660, 2640, 0.2, 5.0] }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (target.includes('/ai/v1/chat/completions') || target.includes('/ai/run/')) {
          return new Response('Worker model capacity exceeded', { status: 503 });
        }
        return new Response('Unavailable', { status: 503 });
      }) as typeof fetch;

      const res = await originalFetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-client-id': 'cf-error-client' },
        body: JSON.stringify({
          language: 'fa',
          charts: [
            { timeframe: '1H', fileName: '1h.png', mimeType: 'image/png', sizeBytes: 120, base64: tinyPngBase64 },
            { timeframe: '15M', fileName: '15m.png', mimeType: 'image/png', sizeBytes: 120, base64: tinyPngBase64 },
            { timeframe: '5M', fileName: '5m.png', mimeType: 'image/png', sizeBytes: 120, base64: tinyPngBase64 },
          ],
        }),
      });
      assert.equal(res.status, 200);
      const events = (await res.text())
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { type: string; error?: string; errorCode?: string });
      const errEvt = events.find((e) => e.type === 'error');
      assert.ok(errEvt);
      assert.equal(errEvt.errorCode, 'CLOUDFLARE_AI_ERROR');
      assert.match(errEvt.error || '', /Cloudflare/i);
      assert.ok(!/GEMINI_API_KEY/i.test(errEvt.error || ''), 'Must NOT mask Cloudflare failure with GEMINI_API_KEY error');
      assert.equal(gptCalls, 0);
    });
  } finally {
    globalThis.fetch = originalFetch;
    clearGeminiCooldownsForTests();
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});

test('syncRuntimeEnv ignores empty/placeholder process.env shadowing, recognizes GOOGLE_API_KEY alias, and reports geminiStatusReason', async () => {
  const envKeys = [
    'GEMINI_API_KEY',
    'GEMINI_API_KEYS',
    'GOOGLE_API_KEY',
    'GOOGLE_GEMINI_API_KEY',
    'GEMINI_KEY',
  ] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const { clearRuntimeEnvForTests, getEnvVar, syncRuntimeEnv } = await import('../../server/env.ts');
  const { clearGeminiCooldownsForTests, getGeminiApiKeys, getGeminiPoolMaskedSummary, markGeminiKeyAuthBlocked } =
    await import('../../server/geminiPool.ts');

  try {
    for (const k of envKeys) delete process.env[k];
    clearRuntimeEnvForTests();
    clearGeminiCooldownsForTests();

    // Missing env -> statusReason: missing_env
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/analyze/gpt-status`);
      const json = (await res.json()) as {
        geminiConfigured: boolean;
        geminiHealthyKeys: number;
        geminiStatusReason: string;
      };
      assert.equal(json.geminiConfigured, false);
      assert.equal(json.geminiHealthyKeys, 0);
      assert.equal(json.geminiStatusReason, 'missing_env');
    });

    // Empty / placeholder process.env must NOT shadow runtimeEnv synced from Cloudflare Pages context.env
    process.env.GEMINI_API_KEY = 'MY_GEMINI_API_KEY';
    process.env.GOOGLE_API_KEY = '  ';
    syncRuntimeEnv({
      GEMINI_API_KEY: 'AIzaRuntimeKeyFromPagesContext1234',
      GOOGLE_API_KEY: 'AIzaGoogleAliasFromContext5678',
    });

    assert.equal(getEnvVar('GEMINI_API_KEY'), 'AIzaRuntimeKeyFromPagesContext1234');
    assert.equal(getEnvVar('GOOGLE_API_KEY'), 'AIzaGoogleAliasFromContext5678');
    assert.deepEqual(getGeminiApiKeys(), [
      'AIzaRuntimeKeyFromPagesContext1234',
      'AIzaGoogleAliasFromContext5678',
    ]);
    assert.equal(getGeminiPoolMaskedSummary().statusReason, 'ready');
    assert.equal(getGeminiPoolMaskedSummary().healthyKeys, 2);

    // Auth-blocking all keys sets statusReason === 'auth_blocked'
    markGeminiKeyAuthBlocked('AIzaRuntimeKeyFromPagesContext1234', 'auth');
    markGeminiKeyAuthBlocked('AIzaGoogleAliasFromContext5678', 'auth');
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/analyze/gpt-status`);
      const json = (await res.json()) as {
        geminiConfigured: boolean;
        geminiHealthyKeys: number;
        geminiStatusReason: string;
      };
      assert.equal(json.geminiConfigured, true);
      assert.equal(json.geminiHealthyKeys, 0);
      assert.equal(json.geminiStatusReason, 'auth_blocked');
    });
  } finally {
    clearRuntimeEnvForTests();
    clearGeminiCooldownsForTests();
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});

test('/api/analyze cascades from Gemini 404 model-not-found to gemini-2.5-flash without auth-blocking the key', async () => {
  const envKeys = [
    'GEMINI_API_KEY',
    'GEMINI_API_KEYS',
    'OPENAI_API_KEY',
    'CLOUDFLARE_ACCOUNT_ID',
    'CLOUDFLARE_API_TOKEN',
  ] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;
  const { clearGeminiCooldownsForTests, isGeminiKeyAuthBlocked } = await import(
    '../../server/geminiPool.ts'
  );
  const { clearRuntimeEnvForTests } = await import('../../server/env.ts');

  for (const k of envKeys) delete process.env[k];
  clearRuntimeEnvForTests();
  clearGeminiCooldownsForTests();
  process.env.GEMINI_API_KEY = 'AIzaPublicKeyFallback25Flash';

  const tinyPngBase64 =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO2nX4oAAAAASUVORK5CYII=';

  const geminiModelsTried: string[] = [];

  try {
    await withServer(async (baseUrl) => {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const target =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;

        if (target.startsWith('http://127.0.0.1:')) return originalFetch(input, init);
        if (target.startsWith('https://xaus.com/api/v1/spot')) {
          return new Response(JSON.stringify({ spot_usd_oz: 2652.0, stale: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (target.startsWith('https://scanner.tradingview.com/')) {
          return new Response(
            JSON.stringify({ data: [{ s: 'OANDA:XAUUSD', d: [2652, 2645, 2660, 2640, 0.2, 5.0] }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (target.includes('generativelanguage.googleapis.com')) {
          const match = /models\/([^:?/]+)/.exec(target);
          const modelId = match?.[1] || '';
          geminiModelsTried.push(modelId);

          if (modelId === 'gemini-3.5-flash-lite' || modelId === 'gemini-4-hydrogen') {
            return new Response(
              JSON.stringify({
                error: {
                  code: 404,
                  message: `models/${modelId} is not found for API version v1beta.`,
                  status: 'NOT_FOUND',
                },
              }),
              { status: 404, headers: { 'Content-Type': 'application/json' } }
            );
          }

          if (modelId === 'gemini-2.5-flash') {
            return new Response(
              JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [
                        {
                          text: JSON.stringify({
                            finalDecision: 'BUY',
                            marketDirection: 'Bullish XAUUSD',
                            chartInspections: [
                              {
                                timeframeSlot: '1H',
                                isFinancialChart: true,
                                detectedSymbol: 'XAUUSD',
                                isXauusdOrGold: true,
                                detectedTimeframe: '1H',
                                matchesSelectedSlot: true,
                                isReadable: true,
                                priceAxisVisible: true,
                                timeAxisVisible: true,
                                visibleIndicators: [],
                                appearsIncompleteOrStale: false,
                                extractedCurrentPrice: 2652,
                                notes: 'Readable',
                              },
                            ],
                            analysis1H: {
                              mainTrend: 'Bullish',
                              marketStructure: 'HH/HL',
                              importantLevels: '2640-2670',
                              technicalObservations: 'Bullish trend',
                            },
                            analysis15M: {
                              marketStructure: 'BOS',
                              liquidity: 'SSL swept',
                              bosChochMss: 'BOS 2650',
                              fvgOrderBlocks: 'FVG 2648',
                              importantLevels: '2646 / 2668',
                            },
                            analysis5M: {
                              entryConfirmation: 'Bullish engulfing',
                              candlestickConfirmation: 'Rejection wick',
                              entryZone: '2650-2652',
                              setupValidity: 'Valid',
                            },
                            tradingPlan: {
                              entryZone: '2650-2652',
                              entryPrice: 2651,
                              stopLoss: 2643,
                              takeProfit1: 2667,
                              takeProfit2: 2675,
                              takeProfit3: 2683,
                              entryTimeframe: '5M',
                              invalidationLevel: '2642',
                              invalidationPrice: 2642,
                              plannedVsCurrentNote: 'Aligned',
                            },
                            scores: {
                              priceAction: 8,
                              marketStructure: 8,
                              volume: null,
                              candlestickConfirmation: 8,
                              multiTimeframeAlignment: 9,
                              fundamentalContext: null,
                              explanations: {
                                priceAction: 'Good',
                                marketStructure: 'Good',
                                volume: 'N/A',
                                candlestickConfirmation: 'Good',
                                multiTimeframeAlignment: 'Good',
                                fundamentalContext: 'N/A',
                              },
                            },
                            fundamentalContext: {
                              relevantEvents: 'Unavailable',
                              newsImpact: 'N/A',
                              usdContext: 'Neutral',
                              riskConditions: 'Normal',
                            },
                            setupInvalidation: 'Below 2643',
                            detailedExplanation: {
                              decisionReason: 'Bullish alignment',
                              supportingConfirmations: 'Engulfing trigger',
                              timeframeAlignment: 'Aligned',
                              invalidationConditions: 'Below 2643',
                              priceProximityCheck: 'Spot aligned',
                            },
                          }),
                        },
                      ],
                    },
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
        }

        return new Response('Unavailable', { status: 503 });
      }) as typeof fetch;

      const analyzeRes = await originalFetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-client-id': 'gemini-404-cascade-client' },
        body: JSON.stringify({
          language: 'en',
          skipGptReview: true,
          charts: [
            { timeframe: '1H', fileName: '1h.png', mimeType: 'image/png', sizeBytes: 120, base64: tinyPngBase64 },
            { timeframe: '15M', fileName: '15m.png', mimeType: 'image/png', sizeBytes: 120, base64: tinyPngBase64 },
            { timeframe: '5M', fileName: '5m.png', mimeType: 'image/png', sizeBytes: 120, base64: tinyPngBase64 },
          ],
        }),
      });
      assert.equal(analyzeRes.status, 200);
      const events = (await analyzeRes.text())
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { type: string; report?: { decision: string; visionProvider?: string } });

      const completeEvt = events.find((e) => e.type === 'complete');
      assert.ok(completeEvt?.report);
      assert.equal(completeEvt.report.decision, 'BUY');
      assert.equal(completeEvt.report.visionProvider, 'gemini-2.5-flash');
      assert.deepEqual(geminiModelsTried.slice(0, 3), [
        'gemini-3.5-flash-lite',
        'gemini-4-hydrogen',
        'gemini-2.5-flash',
      ]);
      assert.equal(
        isGeminiKeyAuthBlocked('AIzaPublicKeyFallback25Flash'),
        false,
        '404 model-not-found must NOT mark key as auth-blocked'
      );
    });
  } finally {
    globalThis.fetch = originalFetch;
    clearRuntimeEnvForTests();
    clearGeminiCooldownsForTests();
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});

test('Cloudflare env.AI binding handles SSE streams, disables thinking, and recovers via Single-Image Map-Reduce when multi-image binding fails', async () => {
  const { analyzeChartsWithCloudflareVision } = await import('../../server/cloudflareAiService.ts');
  const { clearRuntimeEnvForTests, setAiBindingForTests } = await import('../../server/env.ts');

  const encoder = new TextEncoder();
  const makeSseStream = (chunks: string[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ response: c })}\n\n`));
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

  const singleImageCalls: Array<{ model: string; imageCount: number; disableThinking?: boolean }> = [];

  try {
    setAiBindingForTests({
      async run(model, inputs) {
        const msgs = (inputs.messages as Array<{ content?: unknown }>) || [];
        const userParts = Array.isArray(msgs[msgs.length - 1]?.content)
          ? (msgs[msgs.length - 1].content as Array<{ type?: string }>)
          : [];
        const imageCount = userParts.filter((p) => p.type === 'image_url').length;
        const chatTemplate = inputs.chat_template_kwargs as { enable_thinking?: boolean } | undefined;

        if (imageCount > 1) {
          // Verify thinking is disabled on thinking models during Tier 1 combined attempt
          if (model === '@cf/google/gemma-4-26b-a4b-it') {
            assert.equal(chatTemplate?.enable_thinking, false);
          }
          // Simulate combined multi-image binding timeout on Tier 1
          throw new Error(`Cloudflare AI binding timed out (${model})`);
        }

        if (imageCount === 1) {
          singleImageCalls.push({
            model,
            imageCount,
            disableThinking: chatTemplate?.enable_thinking === false,
          });
          return makeSseStream([
            'XAUUSD bullish trend, ',
            'latest price on axis 2652.00, 15M SSL swept at 2646, 5M bullish engulfing at 2651.',
          ]);
        }

        // Synthesis model (@cf/meta/llama-3.3-70b-instruct-fp8-fast)
        return makeSseStream([
          JSON.stringify({
            finalDecision: 'BUY',
            marketDirection: 'Bullish XAUUSD',
            chartInspections: [
              {
                timeframeSlot: '1H',
                isFinancialChart: true,
                detectedSymbol: 'XAUUSD',
                isXauusdOrGold: true,
                detectedTimeframe: '1H',
                matchesSelectedSlot: true,
                isReadable: true,
                priceAxisVisible: true,
                timeAxisVisible: true,
                visibleIndicators: [],
                appearsIncompleteOrStale: false,
                extractedCurrentPrice: 2652,
                notes: 'Readable',
              },
            ],
            analysis1H: {
              mainTrend: 'Bullish',
              marketStructure: 'HH/HL',
              importantLevels: '2640-2670',
              technicalObservations: 'Bullish trend',
            },
            analysis15M: {
              marketStructure: 'BOS',
              liquidity: 'SSL swept',
              bosChochMss: 'BOS 2650',
              fvgOrderBlocks: 'FVG 2648',
              importantLevels: '2646 / 2668',
            },
            analysis5M: {
              entryConfirmation: 'Bullish engulfing',
              candlestickConfirmation: 'Rejection wick',
              entryZone: '2650-2652',
              setupValidity: 'Valid',
            },
            tradingPlan: {
              entryZone: '2650-2652',
              entryPrice: 2651,
              stopLoss: 2643,
              takeProfit1: 2667,
              takeProfit2: 2675,
              takeProfit3: 2683,
              entryTimeframe: '5M',
              invalidationLevel: '2642',
              invalidationPrice: 2642,
              plannedVsCurrentNote: 'Aligned',
            },
            scores: {
              priceAction: 8,
              marketStructure: 8,
              volume: null,
              candlestickConfirmation: 8,
              multiTimeframeAlignment: 9,
              fundamentalContext: null,
              explanations: {
                priceAction: 'Good',
                marketStructure: 'Good',
                volume: 'N/A',
                candlestickConfirmation: 'Good',
                multiTimeframeAlignment: 'Good',
                fundamentalContext: 'N/A',
              },
            },
            fundamentalContext: {
              relevantEvents: 'Unavailable',
              newsImpact: 'N/A',
              usdContext: 'Neutral',
              riskConditions: 'Normal',
            },
            setupInvalidation: 'Below 2643',
            detailedExplanation: {
              decisionReason: 'Bullish alignment',
              supportingConfirmations: 'Engulfing trigger',
              timeframeAlignment: 'Aligned',
              invalidationConditions: 'Below 2643',
              priceProximityCheck: 'Spot aligned',
            },
          }),
        ]);
      },
    });

    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO2nX4oAAAAASUVORK5CYII=';
    const result = await analyzeChartsWithCloudflareVision({
      charts: [
        { timeframe: '1H', mimeType: 'image/png', dataUrl: tinyPng },
        { timeframe: '15M', mimeType: 'image/png', dataUrl: tinyPng },
        { timeframe: '5M', mimeType: 'image/png', dataUrl: tinyPng },
      ],
      systemInstruction: 'Analyze XAUUSD charts.',
      userPrompt: 'Provide structured XAUUSD plan.',
    });

    assert.equal(result.parsedRaw.finalDecision, 'BUY');
    assert.equal(singleImageCalls.length, 3, 'Each slot must invoke vision with exactly 1 image in Map-Reduce fallback');
    assert.ok(singleImageCalls.every((c) => c.imageCount === 1));
    assert.match(result.modelId, /llama-3\.3-70b-instruct-fp8-fast/);
  } finally {
    clearRuntimeEnvForTests();
  }
});

test('Map-Reduce synthesis falls back to non-streaming Llama 3.1 8B Ultra-Fast when 70B stream times out', async () => {
  const { analyzeChartsWithCloudflareVision } = await import('../../server/cloudflareAiService.ts');
  const { clearRuntimeEnvForTests, setAiBindingForTests } = await import('../../server/env.ts');

  const seenSynthModels: Array<{ model: string; stream?: boolean }> = [];

  try {
    setAiBindingForTests({
      async run(model, inputs) {
        const msgs = (inputs.messages as Array<{ content?: unknown }>) || [];
        const userParts = Array.isArray(msgs[msgs.length - 1]?.content)
          ? (msgs[msgs.length - 1].content as Array<{ type?: string }>)
          : [];
        const imageCount = userParts.filter((p) => p.type === 'image_url').length;

        if (imageCount > 1) {
          throw new Error(`Cloudflare AI stream timed out (${model})`);
        }
        if (imageCount === 1) {
          return {
            response:
              'XAUUSD bearish 1H/15M/5M structure, latest axis price 2648.00, 15M BSL swept at 2652, 5M bearish engulfing at 2648.',
          };
        }

        seenSynthModels.push({ model, stream: Boolean(inputs.stream) });
        if (model === '@cf/meta/llama-3.3-70b-instruct-fp8-fast') {
          throw new Error(`Cloudflare AI stream timed out (${model})`);
        }
        if (model === '@cf/meta/llama-3.1-8b-instruct-fast') {
          assert.equal(Boolean(inputs.stream), false);
          return {
            response: JSON.stringify({
              finalDecision: 'SELL',
              marketDirection: 'Bearish XAUUSD',
              chartInspections: [],
              analysis1H: { mainTrend: 'Bearish', marketStructure: 'LH/LL', importantLevels: '2630-2655', technicalObservations: 'Bearish' },
              analysis15M: { marketStructure: 'BOS', liquidity: 'BSL swept', bosChochMss: 'BOS 2647', fvgOrderBlocks: 'FVG 2649', importantLevels: '2652' },
              analysis5M: { entryConfirmation: 'Bearish engulfing', candlestickConfirmation: 'Upper wick', entryZone: '2648-2649', setupValidity: 'Valid' },
              tradingPlan: { entryZone: '2648', entryPrice: 2648, stopLoss: 2655, takeProfit1: 2634, takeProfit2: 2628, takeProfit3: 2620, entryTimeframe: '5M', invalidationLevel: '2655', invalidationPrice: 2655, plannedVsCurrentNote: 'Aligned' },
              scores: { priceAction: 8, marketStructure: 8, volume: null, candlestickConfirmation: 8, multiTimeframeAlignment: 8, fundamentalContext: null, explanations: { priceAction: 'OK', marketStructure: 'OK', volume: 'N/A', candlestickConfirmation: 'OK', multiTimeframeAlignment: 'OK', fundamentalContext: 'N/A' } },
              fundamentalContext: { relevantEvents: 'Unavailable', newsImpact: 'N/A', usdContext: 'Neutral', riskConditions: 'Normal' },
              setupInvalidation: 'Above 2655',
              detailedExplanation: { decisionReason: 'Bearish', supportingConfirmations: 'Engulfing', timeframeAlignment: 'Aligned', invalidationConditions: 'Above 2655', priceProximityCheck: 'OK' },
            }),
          };
        }
        throw new Error(`Unexpected synthesis model: ${model}`);
      },
    });

    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO2nX4oAAAAASUVORK5CYII=';
    const result = await analyzeChartsWithCloudflareVision({
      charts: [
        { timeframe: '1H', mimeType: 'image/png', dataUrl: tinyPng },
        { timeframe: '15M', mimeType: 'image/png', dataUrl: tinyPng },
        { timeframe: '5M', mimeType: 'image/png', dataUrl: tinyPng },
      ],
      systemInstruction: 'Analyze XAUUSD charts.',
      userPrompt: 'Provide structured XAUUSD plan.',
    });

    assert.equal(result.parsedRaw.finalDecision, 'SELL');
    assert.deepEqual(
      seenSynthModels.map((s) => s.model),
      ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3.1-8b-instruct-fast']
    );
    assert.match(result.modelId, /llama-3\.1-8b-instruct-fast/);
  } finally {
    clearRuntimeEnvForTests();
  }
});

test('Moondream 3.1 Vision council queries in English, evaluates into clean Persian via Llama 3.1 8B, and rejects repetition loops', async () => {
  const { isDegenerateModelText, runCloudflareEntryCouncil } = await import(
    '../../server/cloudflareAiService.ts'
  );
  const { clearRuntimeEnvForTests, setAiBindingForTests } = await import('../../server/env.ts');

  assert.equal(
    isDegenerateModelText(
      'آزمایش‌های ازدواج به روز 3665 درصد آزمایش‌های مختلف بود. نظر آزمایش‌های ازدواج از استقلال از استفاده از استفاده از استفاده است'
    ),
    true
  );
  assert.equal(
    isDegenerateModelText('Price is near 3661 with consecutive bearish red candles pushing down below support.'),
    false
  );

  let capturedMoondreamPrompt = '';
  try {
    setAiBindingForTests({
      async run(model, inputs) {
        if (model === '@cf/moondream/moondream3.1-9B-A2B') {
          capturedMoondreamPrompt = String(inputs.question || '');
          return {
            answer:
              'On the 5M chart price sits near 3661 with lower highs and strong bearish candles, conflicting with a BUY setup.',
          };
        }
        if (model === '@cf/meta/llama-3.1-8b-instruct-fast') {
          return {
            response: JSON.stringify({
              stance: 'REJECT',
              confidence: 80,
              summary: 'در چارت ۵ دقیقه قیمت حوالی ۳۶۶۱ با سقف‌های پایین‌تر و کندل‌های نزولی دیده می‌شود که با خرید هم‌خوانی ندارد.',
              keyRisk: 'ادامه فشار فروش زیر محدوده ۳۶۶۱ در تایم‌فریم ۵ دقیقه.',
            }),
          };
        }
        return {
          response: JSON.stringify({
            stance: 'CAUTION',
            confidence: 70,
            summary: 'بررسی تکمیلی انجام شد.',
            keyRisk: 'نوسان کوتاه‌مدت.',
          }),
        };
      },
    });

    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO2nX4oAAAAASUVORK5CYII=';
    const verdicts = await runCloudflareEntryCouncil({
      language: 'fa',
      primaryVisionModelId: 'gemini-3.5-flash-lite',
      charts: [
        { timeframe: '1H', dataUrl: tinyPng },
        { timeframe: '15M', dataUrl: tinyPng },
        { timeframe: '5M', dataUrl: tinyPng },
      ],
      decision: 'BUY',
      marketDirection: 'Bullish',
      entryPrice: 3661,
      stopLoss: 3650,
      takeProfit1: 3683,
      takeProfit2: 3695,
      takeProfit3: 3705,
      rrRatio: 2,
      goldReferencePrice: 3669,
      analysis1H: 'Bearish pullback',
      analysis15M: 'Lower highs',
      analysis5M: 'Weakness near 3661',
      newsSummary: 'Neutral',
    });

    assert.ok(capturedMoondreamPrompt.length > 0);
    assert.ok(!/Persian|Farsi|فارسی/.test(capturedMoondreamPrompt));
    const mdVerdict = verdicts.find((v) => v.id === 'moondream-3.1-vision');
    assert.ok(mdVerdict);
    assert.equal(mdVerdict.stance, 'REJECT');
    assert.equal(mdVerdict.confidence, 80);
    assert.match(mdVerdict.summary, /۳۶۶۱/);
    assert.ok(!/آزمایش|ازدواج/.test(mdVerdict.summary));
  } finally {
    clearRuntimeEnvForTests();
  }
});

test('FreeAI integrates into /api/analyze/gpt-status, admin live diagnostics, and Entry-Point Council on BUY/SELL', async () => {
  const envKeys = [
    'GEMINI_API_KEY',
    'OPENAI_API_KEY',
    'GENSPARK_API_KEY',
    'EXPERIENTIALLABS_API_KEY',
    'FREEAI_API_KEY',
    'FREEAI_BASE_URL',
    'FREEAI_MODEL',
    'CLOUDFLARE_ACCOUNT_ID',
    'CLOUDFLARE_API_TOKEN',
    'ADMIN_USERNAME',
    'ADMIN_PASSWORD',
    'ADMIN_SECRET',
  ] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;
  const { clearGeminiCooldownsForTests } = await import('../../server/geminiPool.ts');
  const { clearGptCooldownsForTests } = await import('../../server/openaiService.ts');

  for (const k of envKeys) delete process.env[k];
  clearGeminiCooldownsForTests();
  clearGptCooldownsForTests();

  process.env.FREEAI_API_KEY = 'fai_test_council_key_001';
  process.env.CLOUDFLARE_ACCOUNT_ID = 'cf-freeai-acct';
  process.env.CLOUDFLARE_API_TOKEN = 'cf-freeai-tok';
  process.env.ADMIN_USERNAME = 'freeai-admin';
  process.env.ADMIN_PASSWORD = 'FreeAiAdminPassword123!';
  process.env.ADMIN_SECRET = 'freeai-admin-secret';

  const tinyPngBase64 =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO2nX4oAAAAASUVORK5CYII=';

  let freeAiCouncilCalls = 0;
  let freeAiSawImages = false;

  try {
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

        if (target === 'https://www.freeai.com/api/v1/models') {
          return new Response(
            JSON.stringify({ data: [{ id: 'auto/coding:free' }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (target === 'https://www.freeai.com/api/v1/chat/completions') {
          const bodyStr = String(init?.body || '');
          if (bodyStr.includes('image_url')) {
            freeAiSawImages = true;
          }
          const parsed = JSON.parse(bodyStr) as { max_tokens?: number; messages?: Array<{ content?: string }> };
          if (parsed.messages?.[0]?.content === 'OK') {
            assert.ok((parsed.max_tokens ?? 0) >= 200);
            return new Response(
              JSON.stringify({ choices: [{ message: { content: 'OK' } }] }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          freeAiCouncilCalls += 1;
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      alignmentConfirmed: true,
                      verificationNote: 'FreeAI confirmed 1H/15M bullish continuation and 1:2 RR.',
                      riskAdvisory: 'Watch key liquidity sweep below 2643.',
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (target.startsWith('https://xaus.com/api/v1/spot')) {
          return new Response(JSON.stringify({ spot_usd_oz: 2652.0, stale: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (target.startsWith('https://scanner.tradingview.com/')) {
          return new Response(
            JSON.stringify({ data: [{ s: 'OANDA:XAUUSD', d: [2652, 2645, 2660, 2640, 0.2, 5.0] }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (target.includes('/ai/v1/chat/completions')) {
          const parsedBody = JSON.parse(String(init?.body || '{}')) as { model?: string };
          if (parsedBody.model === '@cf/google/gemma-4-26b-a4b-it') {
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        finalDecision: 'BUY',
                        marketDirection: 'Bullish continuation',
                        chartInspections: [
                          {
                            timeframeSlot: '1H',
                            isFinancialChart: true,
                            detectedSymbol: 'XAUUSD',
                            isXauusdOrGold: true,
                            detectedTimeframe: '1H',
                            matchesSelectedSlot: true,
                            isReadable: true,
                            priceAxisVisible: true,
                            timeAxisVisible: true,
                            visibleIndicators: [],
                            appearsIncompleteOrStale: false,
                            extractedCurrentPrice: 2652,
                            notes: 'Readable',
                          },
                        ],
                        analysis1H: { mainTrend: 'Bullish', marketStructure: 'HH/HL', importantLevels: '2640-2675', technicalObservations: 'Clean' },
                        analysis15M: { marketStructure: 'BOS', liquidity: 'SSL swept', bosChochMss: 'BOS 2650', fvgOrderBlocks: 'FVG 2648-2652', importantLevels: '2646 / 2668' },
                        analysis5M: { entryConfirmation: 'Bullish engulfing', candlestickConfirmation: 'Pin bar', entryZone: '2650-2652', setupValidity: 'Valid' },
                        tradingPlan: {
                          entryZone: '2650-2652',
                          entryPrice: 2651,
                          stopLoss: 2643,
                          takeProfit1: 2667,
                          takeProfit2: 2675,
                          takeProfit3: 2683,
                          entryTimeframe: '5M',
                          invalidationLevel: '2642',
                          invalidationPrice: 2642,
                          plannedVsCurrentNote: 'Aligned',
                        },
                        scores: {
                          priceAction: 8,
                          marketStructure: 8,
                          volume: null,
                          candlestickConfirmation: 8,
                          multiTimeframeAlignment: 9,
                          fundamentalContext: null,
                          explanations: {
                            priceAction: 'Strong',
                            marketStructure: 'Aligned',
                            volume: 'N/A',
                            candlestickConfirmation: 'Engulfing',
                            multiTimeframeAlignment: 'Aligned',
                            fundamentalContext: 'N/A',
                          },
                        },
                        fundamentalContext: { relevantEvents: 'Unavailable', newsImpact: 'N/A', usdContext: 'Neutral', riskConditions: 'Normal' },
                        setupInvalidation: 'Close below 2643',
                        detailedExplanation: {
                          decisionReason: '1H/15M/5M aligned',
                          supportingConfirmations: 'FVG + sweep',
                          timeframeAlignment: 'Aligned',
                          invalidationConditions: 'Below 2643',
                          priceProximityCheck: 'Spot aligned',
                        },
                      }),
                    },
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      stance: 'APPROVE',
                      confidence: 80,
                      summary: 'Setup confirmed.',
                      keyRisk: 'Minor pullback.',
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (target.includes('/ai/run/')) {
          return new Response(
            JSON.stringify({ success: true, result: { answer: '5M chart looks bullish near 2651.' } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        return new Response('Not found', { status: 404 });
      }) as typeof fetch;

      const statusRes = await originalFetch(`${baseUrl}/api/analyze/gpt-status`);
      assert.equal(statusRes.status, 200);
      const statusJson = (await statusRes.json()) as {
        freeAiConfigured?: boolean;
        freeAiModel?: string;
      };
      assert.equal(statusJson.freeAiConfigured, true);
      assert.equal(statusJson.freeAiModel, 'auto/coding:free');

      const loginRes = await originalFetch(`${baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'freeai-admin', password: 'FreeAiAdminPassword123!' }),
      });
      const { token } = (await loginRes.json()) as { token: string };

      const diagRes = await originalFetch(`${baseUrl}/api/admin/apis/check`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(diagRes.status, 200);
      const diagJson = (await diagRes.json()) as {
        results: Array<{ name: string; ok: boolean; detail: string }>;
      };
      const freeAiProbe = diagJson.results.find((r) => r.name === 'FreeAI');
      assert.equal(freeAiProbe?.ok, true);
      assert.match(freeAiProbe?.detail || '', /auto\/coding:free/);

      const analyzeRes = await originalFetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-client-id': 'freeai-council-test' },
        body: JSON.stringify({
          language: 'en',
          charts: [
            { timeframe: '1H', fileName: '1h.png', mimeType: 'image/png', sizeBytes: 100, base64: tinyPngBase64 },
            { timeframe: '15M', fileName: '15m.png', mimeType: 'image/png', sizeBytes: 100, base64: tinyPngBase64 },
            { timeframe: '5M', fileName: '5m.png', mimeType: 'image/png', sizeBytes: 100, base64: tinyPngBase64 },
          ],
        }),
      });
      assert.equal(analyzeRes.status, 200);
      const events = (await analyzeRes.text())
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type: string; report?: { decision: string; aiCouncil?: { verdicts: Array<{ provider: string; modelId: string }> } } });

      const complete = events.find((e) => e.type === 'complete');
      assert.ok(complete?.report);
      assert.equal(complete.report.decision, 'BUY');
      assert.equal(freeAiCouncilCalls, 1);
      assert.equal(freeAiSawImages, false);
      assert.ok(
        complete.report.aiCouncil?.verdicts.some(
          (v) => v.provider === 'FreeAI' && v.modelId === 'auto/coding:free'
        ),
        'Expected FreeAI verdict inside aiCouncil'
      );
    });
  } finally {
    globalThis.fetch = originalFetch;
    clearGeminiCooldownsForTests();
    clearGptCooldownsForTests();
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});

test('Gemma 4 malformed JSON recovers on Tier 1 without falling back, and Map-Reduce races FreeAI backup synthesis when CF text models fail', async () => {
  const { analyzeChartsWithCloudflareVision } = await import('../../server/cloudflareAiService.ts');
  const { clearRuntimeEnvForTests, setAiBindingForTests } = await import('../../server/env.ts');
  const { clearGptCooldownsForTests } = await import('../../server/openaiService.ts');

  const originalFetch = globalThis.fetch;
  const prevFreeAiKey = process.env.FREEAI_API_KEY;
  const tinyPng =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO2nX4oAAAAASUVORK5CYII=';

  try {
    clearRuntimeEnvForTests();
    clearGptCooldownsForTests();

    // Case A: Tier 1 Gemma 4 emits JSON with missing comma & trailing comma -> recovers directly without Tier 2 Map-Reduce
    let mapReduceCalled = false;
    setAiBindingForTests({
      async run(_model, inputs) {
        const msgs = (inputs.messages as Array<{ content?: unknown }>) || [];
        const userParts = Array.isArray(msgs[msgs.length - 1]?.content)
          ? (msgs[msgs.length - 1].content as Array<{ type?: string }>)
          : [];
        const imageCount = userParts.filter((p) => p.type === 'image_url').length;
        if (imageCount === 1) {
          mapReduceCalled = true;
        }
        return {
          response: `{
            "finalDecision": "SELL",
            "marketDirection": "Bearish "Lower High" confirmed",
            "tradingPlan": {
              "entryZone": "3635-3637"
              "entryPrice": 3636,
              "stopLoss": 3644,
              "takeProfit1": 3620,
              "takeProfit2": 3612,
              "takeProfit3": 3604,
            }
          }`,
        };
      },
    });

    const tier1Result = await analyzeChartsWithCloudflareVision({
      charts: [
        { timeframe: '1H', mimeType: 'image/png', dataUrl: tinyPng },
        { timeframe: '15M', mimeType: 'image/png', dataUrl: tinyPng },
        { timeframe: '5M', mimeType: 'image/png', dataUrl: tinyPng },
      ],
      systemInstruction: 'Analyze XAUUSD.',
      userPrompt: 'Return JSON.',
    });
    assert.equal(tier1Result.modelId, '@cf/google/gemma-4-26b-a4b-it');
    assert.equal(tier1Result.parsedRaw.finalDecision, 'SELL');
    assert.equal(mapReduceCalled, false);

    // Case B: Tier 1 + CF 70B/8B/32B/GLM fail -> Map-Reduce races FreeAI text synthesis cleanly without sending images
    process.env.FREEAI_API_KEY = 'fai_mapreduce_backup_key';
    let freeAiSynthSawImage = false;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://www.freeai.com/api/v1/chat/completions') {
        const bodyStr = String(init?.body || '');
        if (bodyStr.includes('image_url')) freeAiSynthSawImage = true;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    finalDecision: 'BUY',
                    marketDirection: 'Bullish via FreeAI backup synthesis',
                    tradingPlan: {
                      entryPrice: 3630,
                      stopLoss: 3622,
                      takeProfit1: 3646,
                    },
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    setAiBindingForTests({
      async run(model, inputs) {
        const msgs = (inputs.messages as Array<{ content?: unknown }>) || [];
        const userParts = Array.isArray(msgs[msgs.length - 1]?.content)
          ? (msgs[msgs.length - 1].content as Array<{ type?: string }>)
          : [];
        const imageCount = userParts.filter((p) => p.type === 'image_url').length;
        if (imageCount > 1) throw new Error(`Cloudflare AI binding timed out (${model})`);
        if (imageCount === 1) {
          return { response: 'XAUUSD 1H/15M/5M bullish near 3630, SL 3622, TP1 3646.' };
        }
        throw new Error(`Cloudflare AI binding timed out (${model})`);
      },
    });

    const freeAiBackupResult = await analyzeChartsWithCloudflareVision({
      charts: [
        { timeframe: '1H', mimeType: 'image/png', dataUrl: tinyPng },
        { timeframe: '15M', mimeType: 'image/png', dataUrl: tinyPng },
        { timeframe: '5M', mimeType: 'image/png', dataUrl: tinyPng },
      ],
      systemInstruction: 'Analyze XAUUSD.',
      userPrompt: 'Return JSON.',
    });
    assert.equal(freeAiBackupResult.parsedRaw.finalDecision, 'BUY');
    assert.match(freeAiBackupResult.modelId, /FreeAI\(auto\/coding:free\)/);
    assert.equal(freeAiSynthSawImage, false);
  } finally {
    globalThis.fetch = originalFetch;
    clearRuntimeEnvForTests();
    clearGptCooldownsForTests();
    if (prevFreeAiKey === undefined) delete process.env.FREEAI_API_KEY;
    else process.env.FREEAI_API_KEY = prevFreeAiKey;
  }
});

test('isGeminiModelUnsupported caches 404 model failures so follow-up runs skip dead models immediately', async () => {
  const {
    clearGeminiCooldownsForTests,
    executeWithGeminiKeyPool,
    isGeminiModelUnsupported,
  } = await import('../../server/geminiPool.ts');

  const prevKey = process.env.GEMINI_API_KEY;
  try {
    clearGeminiCooldownsForTests();
    process.env.GEMINI_API_KEY = 'AIzaTestUnsupportedCacheKey123';
    assert.equal(isGeminiModelUnsupported('gemini-3.5-flash-lite'), false);

    await assert.rejects(
      executeWithGeminiKeyPool(
        async () => {
          throw new Error('models/gemini-3.5-flash-lite is not found for API version v1beta (404)');
        },
        { modelScope: 'gemini-3.5-flash-lite' }
      ),
      /not found/
    );

    assert.equal(isGeminiModelUnsupported('gemini-3.5-flash-lite'), true);
    assert.equal(isGeminiModelUnsupported('gemini-2.5-flash'), false);
  } finally {
    clearGeminiCooldownsForTests();
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
  }
});

test('Express /api/analyze localizes NO TRADE reasons into Persian and attaches council optimal Entry/SL/TP on active signals', async () => {
  const envKeys = [
    'GEMINI_API_KEY',
    'GEMINI_API_KEYS',
    'OPENAI_API_KEY',
    'OPENAI_API_KEYS',
    'GENSPARK_API_KEY',
    'EXPERIENTIALLABS_API_KEY',
    'FREEAI_API_KEY',
    'CLOUDFLARE_ACCOUNT_ID',
    'CLOUDFLARE_API_TOKEN',
  ] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;

  for (const k of envKeys) delete process.env[k];
  process.env.CLOUDFLARE_ACCOUNT_ID = 'cf-acct-notrade-test';
  process.env.CLOUDFLARE_API_TOKEN = 'cf-token-notrade-test';
  process.env.FREEAI_API_KEY = 'fai_test_council_key_123';

  const tinyPngBase64 =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO2nX4oAAAAASUVORK5CYII=';

  let scenario: 'low_rr_no_trade' | 'buy_with_council_levels' = 'low_rr_no_trade';
  const councilPrompts: string[] = [];

  try {
    await withServer(async (baseUrl) => {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const target =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;

        if (target.startsWith('http://127.0.0.1:')) return originalFetch(input, init);

        if (target.startsWith('https://xaus.com/api/v1/spot')) {
          return new Response(JSON.stringify({ spot_usd_oz: 3630.0, stale: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (target.startsWith('https://scanner.tradingview.com/')) {
          return new Response(
            JSON.stringify({ data: [{ s: 'OANDA:XAUUSD', d: [3630, 3620, 3640, 3615, 0.2, 5.0] }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (target.includes('freeai.com/api/v1/chat/completions')) {
          const body = String(init?.body || '');
          councilPrompts.push(body);
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      alignmentConfirmed: true,
                      verificationNote: 'تایید تکنیکال و فاندامنتال با نقطه ورود 3630.50 و استاپ 3622.00.',
                      riskAdvisory: 'نوسان اخبار CPI رعایت شود.',
                      recommendedEntry: 3630.5,
                      recommendedStopLoss: 3622.0,
                      recommendedTakeProfit: 3648.0,
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (target.includes('/ai/v1/chat/completions')) {
          const parsedBody = JSON.parse(String(init?.body || '{}')) as { model?: string; messages?: unknown[] };
          const model = parsedBody.model || '';
          if (model === '@cf/google/gemma-4-26b-a4b-it') {
            const isLowRr = scenario === 'low_rr_no_trade';
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        finalDecision: 'BUY',
                        marketDirection: 'بازار در آستانه مقاومت مهم قرار دارد',
                        chartInspections: [],
                        analysis1H: { mainTrend: 'صعودی ضعیف', marketStructure: 'نزدیک سقف', importantLevels: '3640', technicalObservations: 'فشار فروش در سقف' },
                        analysis15M: { marketStructure: 'رنج', liquidity: 'BSL 3640', bosChochMss: 'نامشخص', fvgOrderBlocks: '3625', importantLevels: '3630' },
                        analysis5M: { entryConfirmation: 'ضعیف', candlestickConfirmation: 'فیتیله بالا', entryZone: '3630', setupValidity: 'RR نامناسب' },
                        tradingPlan: isLowRr
                          ? {
                              entryZone: '3630',
                              entryPrice: 3630,
                              stopLoss: 3620,
                              takeProfit1: 3640, // RR 1.0 < 1.5 -> deterministic NO TRADE
                              takeProfit2: 3650,
                              takeProfit3: 3660,
                              entryTimeframe: '5M',
                              invalidationLevel: '3620',
                              invalidationPrice: 3620,
                              plannedVsCurrentNote: 'نزدیک قیمت فعلی',
                            }
                          : {
                              entryZone: '3630',
                              entryPrice: 3630,
                              stopLoss: 3622,
                              takeProfit1: 3646, // RR 2.0 >= 1.5 -> valid BUY
                              takeProfit2: 3656,
                              takeProfit3: 3668,
                              entryTimeframe: '5M',
                              invalidationLevel: '3622',
                              invalidationPrice: 3622,
                              plannedVsCurrentNote: 'نزدیک قیمت فعلی',
                            },
                        scores: {
                          priceAction: 7,
                          marketStructure: 7,
                          volume: null,
                          candlestickConfirmation: 7,
                          multiTimeframeAlignment: 7,
                          fundamentalContext: null,
                          explanations: {
                            priceAction: 'مناسب',
                            marketStructure: 'سالم',
                            volume: 'N/A',
                            candlestickConfirmation: 'تایید کندل',
                            multiTimeframeAlignment: 'هم‌راستا',
                            fundamentalContext: 'N/A',
                          },
                        },
                        fundamentalContext: { relevantEvents: 'N/A', newsImpact: 'N/A', usdContext: 'خنثی', riskConditions: 'نوسان عادی' },
                        setupInvalidation: 'شکست زیر 3622 ستاپ را باطل می‌کند',
                        detailedExplanation: {
                          decisionReason: 'ستاپ خرید بر اساس ساختار 15M.',
                          supportingConfirmations: 'واکنش 5M',
                          timeframeAlignment: 'همسو',
                          invalidationConditions: 'بسته‌شدن زیر 3622',
                          priceProximityCheck: 'نزدیک قیمت مرجع',
                        },
                      }),
                    },
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }

          councilPrompts.push(JSON.stringify(parsedBody.messages || []));
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      stance: 'APPROVE',
                      confidence: 86,
                      summary: 'ورود 3630 و حد سود 3648 با ساختار همخوانی دارد.',
                      keyRisk: 'مقاومت 3645',
                      recommendedEntry: 3630.0,
                      recommendedStopLoss: 3622.5,
                      recommendedTakeProfit: 3648.5,
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        return new Response('Unavailable', { status: 503 });
      }) as typeof fetch;

      // 1. Verify NO TRADE includes localized Persian reason + non-empty noTradeReason
      const noTradeRes = await originalFetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-client-id': 'fa-notrade-client' },
        body: JSON.stringify({
          language: 'fa',
          skipGptReview: true,
          charts: [
            { timeframe: '1H', fileName: '1h.png', mimeType: 'image/png', sizeBytes: 120, base64: tinyPngBase64 },
            { timeframe: '15M', fileName: '15m.png', mimeType: 'image/png', sizeBytes: 120, base64: tinyPngBase64 },
            { timeframe: '5M', fileName: '5m.png', mimeType: 'image/png', sizeBytes: 120, base64: tinyPngBase64 },
          ],
        }),
      });
      const noTradeEvents = (await noTradeRes.text())
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { type: string; report?: { decision: string; noTradeReason?: string; detailedExplanation?: { decisionReason: string } } });

      const noTradeReport = noTradeEvents.find((e) => e.type === 'complete')?.report;
      assert.ok(noTradeReport);
      assert.equal(noTradeReport.decision, 'NO TRADE');
      assert.ok(noTradeReport.noTradeReason && noTradeReport.noTradeReason.length > 10);
      assert.match(noTradeReport.noTradeReason, /نسبت ریسک به ریوارد \(1\.00\) کمتر از حداقل الزامی 1:1\.5 است/);
      assert.match(noTradeReport.detailedExplanation?.decisionReason || '', /نسبت ریسک به ریوارد/);

      // 2. Verify active BUY setup includes Technical + Fundamental + optimal Entry/SL/TP council recommendations
      scenario = 'buy_with_council_levels';
      const buyRes = await originalFetch(`${baseUrl}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-client-id': 'fa-buy-council-client' },
        body: JSON.stringify({
          language: 'fa',
          skipGptReview: true,
          charts: [
            { timeframe: '1H', fileName: '1h.png', mimeType: 'image/png', sizeBytes: 120, base64: tinyPngBase64 },
            { timeframe: '15M', fileName: '15m.png', mimeType: 'image/png', sizeBytes: 120, base64: tinyPngBase64 },
            { timeframe: '5M', fileName: '5m.png', mimeType: 'image/png', sizeBytes: 120, base64: tinyPngBase64 },
          ],
        }),
      });
      const buyEvents = (await buyRes.text())
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) =>
          JSON.parse(l) as {
            type: string;
            report?: {
              decision: string;
              noTradeReason?: string;
              aiCouncil?: {
                verdicts: Array<{
                  id: string;
                  recommendedEntry?: number | null;
                  recommendedStopLoss?: number | null;
                  recommendedTakeProfit?: number | null;
                }>;
              };
            };
          }
        );

      const buyReport = buyEvents.find((e) => e.type === 'complete')?.report;
      assert.ok(buyReport);
      assert.equal(buyReport.decision, 'BUY');
      assert.equal(buyReport.noTradeReason, undefined);
      const cfVerdictWithLevels = buyReport.aiCouncil?.verdicts.find((v) => v.recommendedEntry === 3630);
      assert.ok(cfVerdictWithLevels, 'Expected Cloudflare council verdict to carry recommendedEntry/SL/TP');
      assert.equal(cfVerdictWithLevels?.recommendedStopLoss, 3622.5);
      assert.equal(cfVerdictWithLevels?.recommendedTakeProfit, 3648.5);
      assert.ok(
        councilPrompts.some((p) => p.includes('Technical + Fundamental') && p.includes('recommendedEntry')),
        'Expected council prompts to instruct Technical + Fundamental + optimal Entry/SL/TP output'
      );
    });
  } finally {
    globalThis.fetch = originalFetch;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});


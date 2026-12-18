import assert from 'node:assert/strict';
import test from 'node:test';
import { runtimeStore } from '../../server/config.ts';
import { isExperientialLabsApiKey, isGensparkApiKey } from './tradingRules.ts';
import {
  analyzeChartsWithGpt,
  clearGptCooldownsForTests,
  getExperientialLabsApiKeys,
  getExperientialLabsPoolMaskedSummary,
  getGensparkApiKeys,
  getGensparkPoolMaskedSummary,
  getGptApiKeys,
  getGptPoolMaskedSummary,
  getOpenAiOnlyKeys,
  resolveExperientialLabsBaseUrl,
  resolveGensparkBaseUrls,
  resolveGptBaseUrl,
  reviewAnalysisWithGpt,
  translateNewsWithGpt,
} from '../../server/openaiService.ts';

test('resolveGptBaseUrl and resolveGensparkBaseUrls normalize URLs and block private/local addresses', () => {
  assert.equal(resolveGptBaseUrl(undefined), 'https://api.openai.com/v1');
  assert.equal(resolveGptBaseUrl('https://api.example.com/v1/'), 'https://api.example.com/v1');
  assert.equal(
    resolveGptBaseUrl('https://www.genspark.ai'),
    'https://www.genspark.ai/api/llm_proxy/v1'
  );
  assert.equal(resolveGptBaseUrl('http://127.0.0.1:8080/v1'), 'https://api.openai.com/v1');
  assert.equal(resolveGptBaseUrl('http://localhost:11434/v1'), 'https://api.openai.com/v1');
  assert.equal(resolveGptBaseUrl('http://169.254.169.254/latest'), 'https://api.openai.com/v1');
  assert.equal(resolveGptBaseUrl('ftp://invalid.example.com'), 'https://api.openai.com/v1');

  assert.deepEqual(resolveGensparkBaseUrls('https://www.genspark.ai'), [
    'https://www.genspark.ai/api/llm_proxy/v1',
    'https://www.genspark.ai/api/v1',
  ]);
  assert.deepEqual(resolveGensparkBaseUrls('https://www.genspark.ai/'), [
    'https://www.genspark.ai/api/llm_proxy/v1',
    'https://www.genspark.ai/api/v1',
  ]);
});

test('getGptApiKeys, getGensparkApiKeys, getExperientialLabsApiKeys isolate provider pools cleanly', () => {
  const envKeys = [
    'OPENAI_API_KEY',
    'OPENAI_API_KEYS',
    'OPENAI_MODEL',
    'OPENAI_BASE_URL',
    'GENSPARK_API_KEY',
    'GENSPARK_API_KEYS',
    'GENSPARK_MODEL',
    'EXPERIENTIALLABS_API_KEY',
    'EXPERIENTIALLABS_API_KEYS',
    'EXPLABS_API_KEY',
    'EXPLABS_API_KEYS',
    'XPL_API_KEY',
    'XPL_API_KEYS',
    'EXPERIENTIALLABS_MODEL',
  ] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  try {
    for (const k of envKeys) delete process.env[k];
    clearGptCooldownsForTests();

    assert.equal(isGensparkApiKey('gsk-example-token'), true);
    assert.equal(isGensparkApiKey('sk-example-token'), false);
    assert.equal(isExperientialLabsApiKey('xpl_example_token'), true);
    assert.equal(isExperientialLabsApiKey('sk-example-token'), false);
    assert.equal(
      resolveExperientialLabsBaseUrl(undefined),
      'https://api.experientiallabs.ai/v1'
    );

    assert.deepEqual(getGptApiKeys(), []);
    assert.deepEqual(getGensparkApiKeys(), []);
    assert.deepEqual(getExperientialLabsApiKeys(), []);
    assert.equal(getGptPoolMaskedSummary().configured, false);
    assert.equal(getGensparkPoolMaskedSummary().configured, false);
    assert.equal(getExperientialLabsPoolMaskedSummary().configured, false);

    process.env.OPENAI_API_KEY = 'fixture-gpt-key-1234567890';
    process.env.OPENAI_MODEL = 'gpt-4o';
    const summary = getGptPoolMaskedSummary();
    assert.equal(summary.configured, true);
    assert.equal(summary.totalKeys, 1);
    assert.equal(summary.model, 'gpt-4o');
    assert.ok(!summary.maskedDisplay.includes('fixture-gpt-key-1234567890'));
    assert.match(summary.maskedDisplay, /gpt-4o/);

    // Inline gsk- key placed in OPENAI_API_KEY routes automatically to Genspark
    process.env.OPENAI_API_KEY = 'gsk-fixture-inline-1234567890';
    assert.deepEqual(getOpenAiOnlyKeys(), []);
    assert.deepEqual(getGensparkApiKeys(), ['gsk-fixture-inline-1234567890']);
    assert.equal(getGensparkPoolMaskedSummary().configured, true);
    assert.equal(getGptPoolMaskedSummary().configured, true);

    // Explicit GENSPARK_API_KEY deduplicates cleanly
    process.env.GENSPARK_API_KEY = 'gsk-fixture-explicit-987654321';
    assert.equal(getGensparkApiKeys().length, 2);

    // Multiple xpl_ keys across EXPERIENTIALLABS_API_KEY and XPL_API_KEY combine cleanly
    delete process.env.OPENAI_API_KEY;
    delete process.env.GENSPARK_API_KEY;
    process.env.EXPERIENTIALLABS_API_KEY = 'xpl_fixture_first_111111,xpl_fixture_second_222222';
    process.env.XPL_API_KEY = 'xpl_fixture_second_222222';
    assert.deepEqual(getExperientialLabsApiKeys(), [
      'xpl_fixture_first_111111',
      'xpl_fixture_second_222222',
    ]);
    const xplSummary = getExperientialLabsPoolMaskedSummary();
    assert.equal(xplSummary.configured, true);
    assert.equal(xplSummary.totalKeys, 2);
    assert.equal(getGptPoolMaskedSummary().configured, true);
  } finally {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    clearGptCooldownsForTests();
  }
});

test('GPT chart analysis, second-opinion verification, and news translation call /chat/completions cleanly', async () => {
  const prevKey = process.env.OPENAI_API_KEY;
  const prevBase = process.env.OPENAI_BASE_URL;
  const originalFetch = globalThis.fetch;

  process.env.OPENAI_API_KEY = 'fixture-gpt-key-abcdef1234';
  process.env.OPENAI_BASE_URL = 'https://gateway.example.test/v1/';
  clearGptCooldownsForTests();

  const requests: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    requests.push({ url, auth: headers.get('authorization') || '', body });

    if (requests.length === 1) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  finalDecision: 'BUY',
                  marketDirection: 'Bullish continuation',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (requests.length === 2) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  alignmentConfirmed: true,
                  verificationNote: 'هم‌جهت با ساختار صعودی 1H و نقدینگی 15M.',
                  riskAdvisory: 'پیش از انتشار CPI حجم معامله را کنترل کنید.',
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
                translations: [
                  {
                    id: 'n1',
                    headlineFa: 'طلا در آستانه نشست فدرال رزرو تقویت شد',
                    summaryFa: 'بازده اوراق خزانه کاهش یافت.',
                  },
                ],
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const chartRes = await analyzeChartsWithGpt({
      charts: [
        { timeframe: '1H', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==' },
        { timeframe: '15M', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==' },
        { timeframe: '5M', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==' },
      ],
      systemInstruction: 'Analyze XAUUSD',
      userPrompt: 'Check 1H 15M 5M',
    });
    assert.equal(chartRes.finalDecision, 'BUY');

    const reviewRes = await reviewAnalysisWithGpt({
      language: 'fa',
      decision: 'BUY',
      marketDirection: 'Bullish',
      entryPrice: 2650,
      stopLoss: 2642,
      takeProfit1: 2666,
      rrRatio: 2,
      goldReferencePrice: 2651,
      newsSummary: 'FOMC minutes ahead',
      timeframeSummary: '1H bullish',
    });
    assert.equal(reviewRes.alignmentConfirmed, true);
    assert.match(reviewRes.verificationNote, /1H/);

    const translated = await translateNewsWithGpt([
      {
        id: 'n1',
        headline: 'Gold gains ahead of Fed meeting',
        summary: 'Treasury yields slip.',
        source: 'Wire',
        publishedAt: new Date().toISOString(),
        category: 'Fed / FOMC',
        goldImpact: 'Bullish',
        isDelayed: false,
      },
    ]);
    assert.equal(translated.length, 1);
    assert.equal(translated[0].id, 'n1');
    assert.match(translated[0].headlineFa, /فدرال رزرو/);

    assert.equal(requests.length, 3);
    for (const req of requests) {
      assert.equal(req.url, 'https://gateway.example.test/v1/chat/completions');
      assert.equal(req.auth, 'Bearer fixture-gpt-key-abcdef1234');
    }

    const apis = runtimeStore.getApiHealthSummaries();
    assert.ok(apis.some((a) => a.name === 'GPT'));
    assert.ok(apis.some((a) => a.name === 'Genspark'));
    assert.ok(apis.some((a) => a.name === 'ExperientialLabs'));
  } finally {
    globalThis.fetch = originalFetch;
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
    if (prevBase === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = prevBase;
    clearGptCooldownsForTests();
  }
});

test('falls back from rate-limited OpenAI to Genspark, retries /api/v1 on 404, and retries without response_format on 400', async () => {
  const prevOpenAiKey = process.env.OPENAI_API_KEY;
  const prevOpenAiBase = process.env.OPENAI_BASE_URL;
  const prevGsKey = process.env.GENSPARK_API_KEY;
  const prevGsBase = process.env.GENSPARK_BASE_URL;
  const prevXplKey = process.env.EXPERIENTIALLABS_API_KEY;
  const originalFetch = globalThis.fetch;

  process.env.OPENAI_API_KEY = 'sk-openai-quota-fixture-123';
  process.env.OPENAI_BASE_URL = 'https://api.openai.com/v1';
  process.env.GENSPARK_API_KEY = 'gsk-genspark-fixture-456';
  delete process.env.GENSPARK_BASE_URL;
  delete process.env.EXPERIENTIALLABS_API_KEY;
  clearGptCooldownsForTests();

  const calls: Array<{ url: string; auth: string; hasResponseFormat: boolean }> = [];
  const lifecycleEvents: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    calls.push({
      url,
      auth: headers.get('authorization') || '',
      hasResponseFormat: 'response_format' in body,
    });

    // 1) OpenAI hits 429 quota
    if (url.startsWith('https://api.openai.com/')) {
      return new Response('Rate limit exceeded', { status: 429 });
    }

    // 2) First Genspark URL returns 404 -> falls back to secondary /api/v1 URL
    if (url === 'https://www.genspark.ai/api/llm_proxy/v1/chat/completions') {
      return new Response('Not found', { status: 404 });
    }

    // 3) Secondary Genspark URL rejects response_format first, then succeeds without it
    if (url === 'https://www.genspark.ai/api/v1/chat/completions' && 'response_format' in body) {
      return new Response('Unsupported parameter: response_format json_object', { status: 400 });
    }

    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: '```json\n{"alignmentConfirmed":true,"verificationNote":"Verified via Genspark","riskAdvisory":"Manage risk"}\n```',
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const res = await reviewAnalysisWithGpt({
      language: 'en',
      decision: 'BUY',
      marketDirection: 'Bullish',
      entryPrice: 2650,
      stopLoss: 2642,
      takeProfit1: 2666,
      rrRatio: 2,
      goldReferencePrice: 2651,
      newsSummary: 'FOMC',
      timeframeSummary: '1H bullish',
      callbacks: {
        onProviderSuccess: (provider) => lifecycleEvents.push(`ok:${provider}`),
        onProviderError: (provider) => lifecycleEvents.push(`err:${provider}`),
      },
    });

    assert.equal(res.alignmentConfirmed, true);
    assert.equal(res.verificationNote, 'Verified via Genspark');
    assert.deepEqual(calls, [
      {
        url: 'https://api.openai.com/v1/chat/completions',
        auth: 'Bearer sk-openai-quota-fixture-123',
        hasResponseFormat: true,
      },
      {
        url: 'https://www.genspark.ai/api/llm_proxy/v1/chat/completions',
        auth: 'Bearer gsk-genspark-fixture-456',
        hasResponseFormat: true,
      },
      {
        url: 'https://www.genspark.ai/api/v1/chat/completions',
        auth: 'Bearer gsk-genspark-fixture-456',
        hasResponseFormat: true,
      },
      {
        url: 'https://www.genspark.ai/api/v1/chat/completions',
        auth: 'Bearer gsk-genspark-fixture-456',
        hasResponseFormat: false,
      },
    ]);
    assert.deepEqual(lifecycleEvents, ['err:GPT', 'ok:Genspark']);
  } finally {
    globalThis.fetch = originalFetch;
    if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAiKey;
    if (prevOpenAiBase === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = prevOpenAiBase;
    if (prevGsKey === undefined) delete process.env.GENSPARK_API_KEY;
    else process.env.GENSPARK_API_KEY = prevGsKey;
    if (prevGsBase === undefined) delete process.env.GENSPARK_BASE_URL;
    else process.env.GENSPARK_BASE_URL = prevGsBase;
    if (prevXplKey === undefined) delete process.env.EXPERIENTIALLABS_API_KEY;
    else process.env.EXPERIENTIALLABS_API_KEY = prevXplKey;
    clearGptCooldownsForTests();
  }
});

test('falls back from Genspark 429 to ExperientialLabs pool and rotates multiple xpl_ keys', async () => {
  const envKeys = [
    'OPENAI_API_KEY',
    'OPENAI_API_KEYS',
    'GENSPARK_API_KEY',
    'GENSPARK_API_KEYS',
    'EXPERIENTIALLABS_API_KEY',
    'EXPERIENTIALLABS_API_KEYS',
    'EXPLABS_API_KEY',
    'XPL_API_KEY',
    'EXPERIENTIALLABS_BASE_URL',
  ] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;

  for (const k of envKeys) delete process.env[k];
  process.env.GENSPARK_API_KEY = 'gsk-genspark-exhausted-fixture';
  process.env.EXPERIENTIALLABS_API_KEY = 'xpl_fixture_key_one';
  process.env.XPL_API_KEY = 'xpl_fixture_key_two';
  clearGptCooldownsForTests();

  const seenAuths: Array<{ url: string; auth: string }> = [];
  const lifecycleEvents: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const auth = headers.get('authorization') || '';
    seenAuths.push({ url, auth });

    if (url.includes('genspark.ai')) {
      return new Response('Quota exceeded', { status: 429 });
    }
    if (auth === 'Bearer xpl_fixture_key_one') {
      return new Response('Rate limited on first xpl key', { status: 429 });
    }

    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                finalDecision: 'BUY',
                marketDirection: 'Bullish',
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const res = await analyzeChartsWithGpt({
      charts: [
        { timeframe: '1H', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==' },
        { timeframe: '15M', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==' },
        { timeframe: '5M', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==' },
      ],
      systemInstruction: 'Analyze XAUUSD',
      userPrompt: 'Check charts',
      callbacks: {
        onProviderSuccess: (provider) => lifecycleEvents.push(`ok:${provider}`),
        onProviderError: (provider) => lifecycleEvents.push(`err:${provider}`),
      },
    });

    assert.equal(res.finalDecision, 'BUY');
    assert.deepEqual(seenAuths, [
      {
        url: 'https://www.genspark.ai/api/llm_proxy/v1/chat/completions',
        auth: 'Bearer gsk-genspark-exhausted-fixture',
      },
      {
        url: 'https://api.experientiallabs.ai/v1/chat/completions',
        auth: 'Bearer xpl_fixture_key_one',
      },
      {
        url: 'https://api.experientiallabs.ai/v1/chat/completions',
        auth: 'Bearer xpl_fixture_key_two',
      },
    ]);
    assert.deepEqual(lifecycleEvents, [
      'err:Genspark',
      'err:ExperientialLabs',
      'ok:ExperientialLabs',
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    clearGptCooldownsForTests();
  }
});

test('FreeAI isolates fai_ keys, enforces reasoning max_tokens budget, and is skipped for vision chart analysis', async () => {
  const {
    isFreeAiApiKey,
  } = await import('./tradingRules.ts');
  const {
    getFreeAiApiKeys,
    getFreeAiModelName,
    getFreeAiPoolMaskedSummary,
    resolveFreeAiBaseUrl,
  } = await import('../../server/openaiService.ts');

  const envKeys = [
    'OPENAI_API_KEY',
    'OPENAI_API_KEYS',
    'OPENAI_BASE_URL',
    'FREEAI_API_KEY',
    'FREEAI_API_KEYS',
    'FREEAI_BASE_URL',
    'FREEAI_MODEL',
  ] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;

  try {
    for (const k of envKeys) delete process.env[k];
    clearGptCooldownsForTests();

    assert.equal(isFreeAiApiKey('fai_fixture_token_123'), true);
    assert.equal(isFreeAiApiKey('sk-fixture-token-123'), false);
    assert.equal(resolveFreeAiBaseUrl(undefined), 'https://www.freeai.com/api/v1');
    assert.equal(getFreeAiModelName(), 'auto/coding:free');
    assert.equal(getFreeAiPoolMaskedSummary().configured, false);

    // Inline fai_ key in OPENAI_API_KEY routes automatically to FreeAI
    process.env.OPENAI_API_KEY = 'fai_fixture_inline_abc123456';
    assert.deepEqual(getOpenAiOnlyKeys(), []);
    assert.deepEqual(getFreeAiApiKeys(), ['fai_fixture_inline_abc123456']);
    assert.equal(getFreeAiPoolMaskedSummary().configured, true);

    // Text-only FreeAI must NOT be called for vision chart uploads
    await assert.rejects(
      analyzeChartsWithGpt({
        charts: [
          { timeframe: '1H', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==' },
          { timeframe: '15M', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==' },
          { timeframe: '5M', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==' },
        ],
        systemInstruction: 'Analyze XAUUSD',
        userPrompt: 'Check charts',
      }),
      /not configured/i
    );

    const capturedBodies: Array<{ url: string; model?: string; max_tokens?: number }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body || '{}')) as { model?: string; max_tokens?: number };
      capturedBodies.push({ url, model: body.model, max_tokens: body.max_tokens });
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                reasoning: 'Evaluating 1H and 15M liquidity...',
                content: JSON.stringify({
                  alignmentConfirmed: true,
                  verificationNote: 'ستاپ خرید با ساختار صعودی هم‌راستا است.',
                  riskAdvisory: 'حد ضرر را رعایت کنید.',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const review = await reviewAnalysisWithGpt({
      language: 'fa',
      decision: 'BUY',
      marketDirection: 'Bullish',
      entryPrice: 3650,
      stopLoss: 3640,
      takeProfit1: 3670,
      rrRatio: 2,
      goldReferencePrice: 3651,
      newsSummary: 'Quiet',
      timeframeSummary: '1H bullish | 15M BOS | 5M engulfing',
    });

    assert.equal(review.alignmentConfirmed, true);
    assert.match(review.verificationNote, /صعودی/);
    assert.equal(capturedBodies.length, 1);
    assert.equal(capturedBodies[0].url, 'https://www.freeai.com/api/v1/chat/completions');
    assert.equal(capturedBodies[0].model, 'auto/coding:free');
    assert.ok((capturedBodies[0].max_tokens ?? 0) >= 750);
  } finally {
    globalThis.fetch = originalFetch;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    clearGptCooldownsForTests();
  }
});


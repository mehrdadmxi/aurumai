import assert from 'node:assert/strict';
import test from 'node:test';
import { runtimeStore } from '../../server/config.ts';
import {
  analyzeChartsWithGpt,
  clearGptCooldownsForTests,
  getGptApiKeys,
  getGptPoolMaskedSummary,
  resolveGptBaseUrl,
  reviewAnalysisWithGpt,
  translateNewsWithGpt,
} from '../../server/openaiService.ts';

test('resolveGptBaseUrl normalizes custom OpenAI-compatible URLs and blocks private/local addresses', () => {
  assert.equal(resolveGptBaseUrl(undefined), 'https://api.openai.com/v1');
  assert.equal(resolveGptBaseUrl('https://api.example.com/v1/'), 'https://api.example.com/v1');
  assert.equal(resolveGptBaseUrl('http://127.0.0.1:8080/v1'), 'https://api.openai.com/v1');
  assert.equal(resolveGptBaseUrl('http://localhost:11434/v1'), 'https://api.openai.com/v1');
  assert.equal(resolveGptBaseUrl('http://169.254.169.254/latest'), 'https://api.openai.com/v1');
  assert.equal(resolveGptBaseUrl('ftp://invalid.example.com'), 'https://api.openai.com/v1');
});

test('getGptApiKeys and getGptPoolMaskedSummary mask configured credentials cleanly', () => {
  const prevKey = process.env.OPENAI_API_KEY;
  const prevPool = process.env.OPENAI_API_KEYS;
  const prevModel = process.env.OPENAI_MODEL;

  try {
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEYS;
    delete process.env.OPENAI_MODEL;
    clearGptCooldownsForTests();

    assert.deepEqual(getGptApiKeys(), []);
    assert.equal(getGptPoolMaskedSummary().configured, false);

    process.env.OPENAI_API_KEY = 'fixture-gpt-key-1234567890';
    process.env.OPENAI_MODEL = 'gpt-4o';
    const summary = getGptPoolMaskedSummary();
    assert.equal(summary.configured, true);
    assert.equal(summary.totalKeys, 1);
    assert.equal(summary.model, 'gpt-4o');
    assert.ok(!summary.maskedDisplay.includes('fixture-gpt-key-1234567890'));
    assert.match(summary.maskedDisplay, /gpt-4o/);
  } finally {
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
    if (prevPool === undefined) delete process.env.OPENAI_API_KEYS;
    else process.env.OPENAI_API_KEYS = prevPool;
    if (prevModel === undefined) delete process.env.OPENAI_MODEL;
    else process.env.OPENAI_MODEL = prevModel;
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
  } finally {
    globalThis.fetch = originalFetch;
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
    if (prevBase === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = prevBase;
    clearGptCooldownsForTests();
  }
});

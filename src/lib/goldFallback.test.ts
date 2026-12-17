import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchGoldMarketWithFallback } from './goldFallback.ts';

test('fetchGoldMarketWithFallback returns backend JSON immediately when healthy', async () => {
  const seenUrls: string[] = [];
  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    seenUrls.push(url);
    return new Response(
      JSON.stringify({
        market: {
          symbol: 'XAUUSD',
          price: 3682.5,
          prevClose: 3660,
          open: 3662,
          high: 3688,
          low: 3655,
          change: 22.5,
          changePercent: 0.61,
          bid: null,
          ask: null,
          timestamp: 1797510000,
          fetchedAt: '2026-12-17T12:00:00.000Z',
          source: 'XAUS.com + TradingView Live',
          isCached: false,
          isStale: false,
          status: 'connected',
          error: null,
          disclaimer: 'ref',
        },
        sessionTicks: [{ time: '2026-12-17T12:00:00.000Z', price: 3682.5 }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const result = await fetchGoldMarketWithFallback({
    forceRefresh: false,
    language: 'fa',
    previousMarket: null,
    fetchImpl: mockFetch,
    retryDelayMs: 0,
  });

  assert.ok(result);
  assert.equal(result.market.price, 3682.5);
  assert.equal(result.market.status, 'connected');
  assert.equal(seenUrls.length, 1);
  assert.equal(seenUrls[0], '/api/market/gold');
});

test('fetchGoldMarketWithFallback retries transient HTML response and succeeds on cache-busted /api/market/gold', async () => {
  let calls = 0;
  const mockFetch: typeof fetch = async (input) => {
    calls += 1;
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (calls === 1) {
      return new Response('<html><body>502 Bad Gateway</body></html>', {
        status: 502,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }
    assert.match(url, /_cb=/);
    return new Response(
      JSON.stringify({
        market: {
          symbol: 'XAUUSD',
          price: 3684.1,
          prevClose: null,
          open: null,
          high: null,
          low: null,
          change: null,
          changePercent: null,
          bid: null,
          ask: null,
          timestamp: 1797510010,
          fetchedAt: '2026-12-17T12:01:00.000Z',
          source: 'XAUS.com Live Spot',
          isCached: false,
          isStale: false,
          status: 'connected',
          error: null,
          disclaimer: 'ref',
        },
        sessionTicks: [],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const result = await fetchGoldMarketWithFallback({
    forceRefresh: true,
    language: 'fa',
    previousMarket: null,
    fetchImpl: mockFetch,
    retryDelayMs: 0,
  });

  assert.ok(result);
  assert.equal(calls, 2);
  assert.equal(result.market.price, 3684.1);
  assert.equal(result.market.status, 'connected');
});

test('fetchGoldMarketWithFallback falls back to CORS public spot feeds when /api/market/gold always returns SPA HTML', async () => {
  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('/api/market/gold')) {
      return new Response('<!doctype html><html><body>SPA index.html</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }
    if (url.startsWith('https://xaus.com/api/v1/spot')) {
      return new Response(
        JSON.stringify({
          xau: { price: 3685.25, currency: 'USD', unit: 'troy_oz' },
          spot_usd_oz: 3685.25,
          data_state: { status: 'fresh', as_of: '2026-12-17T12:05:00.000Z' },
          stale: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.startsWith('https://api.gold-api.com/price/XAU')) {
      return new Response(
        JSON.stringify({ price: 3685.5, updatedAt: '2026-12-17T12:05:01Z' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('Not Found', { status: 404 });
  };

  const result = await fetchGoldMarketWithFallback({
    forceRefresh: false,
    language: 'fa',
    previousMarket: null,
    previousTicks: [{ time: '2026-12-17T12:00:00.000Z', price: 3681.0 }],
    fetchImpl: mockFetch,
    retryDelayMs: 0,
  });

  assert.ok(result);
  assert.equal(result.market.status, 'connected');
  assert.equal(result.market.price, 3685.25);
  assert.equal(result.market.error, null);
  assert.match(result.market.source, /XAUS\.com/i);
  assert.equal(result.sessionTicks.length, 2);
});

test('fetchGoldMarketWithFallback uses Gold-API direct feed if backend returns HTML and XAUS is unavailable', async () => {
  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('/api/market/gold')) {
      return new Response('<!doctype html><html></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    }
    if (url.startsWith('https://xaus.com/api/v1/spot')) {
      return new Response('Unavailable', { status: 503 });
    }
    if (url.startsWith('https://api.gold-api.com/price/XAU')) {
      return new Response(
        JSON.stringify({ price: 3689.75, updatedAt: '2026-12-17T12:10:00Z' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('Not Found', { status: 404 });
  };

  const result = await fetchGoldMarketWithFallback({
    forceRefresh: false,
    language: 'fa',
    previousMarket: null,
    fetchImpl: mockFetch,
    retryDelayMs: 0,
  });

  assert.ok(result);
  assert.equal(result.market.status, 'connected');
  assert.equal(result.market.price, 3689.75);
  assert.equal(result.market.source, 'Gold-API Direct Live');
});

test('fetchGoldMarketWithFallback falls back cleanly to clear error when backend returns HTML and direct feeds fail', async () => {
  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('/api/market/gold')) {
      return new Response('<!doctype html><html></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    }
    throw new Error('Network unreachable');
  };

  const result = await fetchGoldMarketWithFallback({
    forceRefresh: false,
    language: 'fa',
    previousMarket: null,
    fetchImpl: mockFetch,
    retryDelayMs: 0,
  });

  assert.ok(result);
  assert.equal(result.market.status, 'error');
  assert.equal(result.market.price, null);
  assert.match(result.market.error || '', /پاسخ API قیمت طلا دریافت نشد/);
});

import type { GoldMarketData, Language } from '../types.ts';
import { parseXausSpotGold } from './tradingRules.ts';

export interface GoldMarketTick {
  time: string;
  price: number;
}

export interface GoldFetchResult {
  market: GoldMarketData;
  sessionTicks: GoldMarketTick[];
}

const REFERENCE_DISCLAIMER =
  'GoldAPI spot price is a reference market price and not the exact executable price of every broker.';

const XAUS_DIRECT_URL = 'https://xaus.com/api/v1/spot?compact=1';
const GOLD_API_DIRECT_URL = 'https://api.gold-api.com/price/XAU';

async function parseJsonIfJsonResponse<T>(res: Response): Promise<{ ok: true; data: T } | { ok: false; isHtml: boolean; status: number }> {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  const isHtml = ct.includes('text/html');
  if (isHtml) {
    return { ok: false, isHtml: true, status: res.status };
  }
  if (!res.ok) {
    return { ok: false, isHtml: false, status: res.status };
  }
  try {
    const text = await res.text();
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith('<')) {
      return { ok: false, isHtml: true, status: res.status };
    }
    const data = JSON.parse(trimmed) as T;
    return { ok: true, data };
  } catch {
    return { ok: false, isHtml: false, status: res.status };
  }
}

export async function fetchDirectLiveGoldSpot(
  fetchImpl: typeof fetch = fetch,
  previousTicks: GoldMarketTick[] = []
): Promise<GoldFetchResult | null> {
  const createSignal = (ms: number): AbortSignal | undefined =>
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(ms)
      : undefined;

  const [xausRes, goldApiRes] = await Promise.allSettled([
    fetchImpl(XAUS_DIRECT_URL, {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: createSignal(6_000),
    }),
    fetchImpl(GOLD_API_DIRECT_URL, {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: createSignal(6_000),
    }),
  ]);

  let xausQuote: ReturnType<typeof parseXausSpotGold> = null;
  let goldApiPrice: number | null = null;
  let goldApiUpdatedAt: string | null = null;

  if (xausRes.status === 'fulfilled' && xausRes.value.ok) {
    const json = await xausRes.value.json().catch(() => null);
    xausQuote = parseXausSpotGold(json);
  }

  if (goldApiRes.status === 'fulfilled' && goldApiRes.value.ok) {
    const json = (await goldApiRes.value.json().catch(() => null)) as {
      price?: unknown;
      updatedAt?: unknown;
    } | null;
    if (json && typeof json.price === 'number' && Number.isFinite(json.price) && json.price > 0) {
      goldApiPrice = +json.price.toFixed(2);
      goldApiUpdatedAt =
        typeof json.updatedAt === 'string' && json.updatedAt.trim()
          ? json.updatedAt.trim()
          : new Date().toISOString();
    }
  }

  const finalPrice =
    (xausQuote && !xausQuote.isStale ? xausQuote.price : null) ??
    goldApiPrice ??
    xausQuote?.price ??
    null;

  if (finalPrice === null) {
    return null;
  }

  const fetchedAt =
    (xausQuote && !xausQuote.isStale ? xausQuote.fetchedAt : null) ||
    goldApiUpdatedAt ||
    xausQuote?.fetchedAt ||
    new Date().toISOString();

  const source =
    xausQuote && !xausQuote.isStale
      ? 'XAUS.com Direct Live'
      : goldApiPrice !== null
        ? 'Gold-API Direct Live'
        : 'XAUS.com Direct Spot';

  const market: GoldMarketData = {
    symbol: 'XAUUSD',
    price: finalPrice,
    prevClose: null,
    open: null,
    high: null,
    low: null,
    change: null,
    changePercent: null,
    bid: null,
    ask: null,
    timestamp: Math.floor(Date.parse(fetchedAt) / 1000) || Math.floor(Date.now() / 1000),
    fetchedAt,
    source,
    isCached: false,
    isStale: false,
    status: 'connected',
    error: null,
    disclaimer: REFERENCE_DISCLAIMER,
  };

  const lastTick = previousTicks[previousTicks.length - 1];
  const nextTicks =
    lastTick && lastTick.time === fetchedAt && lastTick.price === finalPrice
      ? previousTicks
      : [...previousTicks, { time: fetchedAt, price: finalPrice }].slice(-60);

  return { market, sessionTicks: nextTicks };
}

export async function fetchGoldMarketWithFallback(options: {
  forceRefresh: boolean;
  language: Language;
  previousMarket: GoldMarketData | null;
  previousTicks?: GoldMarketTick[];
  fetchImpl?: typeof fetch;
  retryDelayMs?: number;
}): Promise<GoldFetchResult | null> {
  const fetchImpl = options.fetchImpl || fetch;
  const previousTicks = options.previousTicks || [];
  const retryDelayMs = options.retryDelayMs ?? 300;

  const queryParams = new URLSearchParams();
  if (options.forceRefresh) queryParams.set('refresh', '1');
  const queryString = queryParams.toString();
  const baseEndpoint = `/api/market/gold${queryString ? `?${queryString}` : ''}`;

  let lastWasHtml = false;
  let lastHttpStatus = 0;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const endpoint =
      attempt === 0
        ? baseEndpoint
        : `/api/market/gold?${new URLSearchParams({
            ...(options.forceRefresh ? { refresh: '1' } : {}),
            _cb: String(Date.now()),
          }).toString()}`;

    try {
      const res = await fetchImpl(endpoint, {
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      });
      const parsed = await parseJsonIfJsonResponse<{
        market?: GoldMarketData;
        sessionTicks?: GoldMarketTick[];
      }>(res);

      if (parsed.ok) {
        if (parsed.data?.market) {
          const serverMarket = parsed.data.market;
          if (serverMarket.price !== null && Number.isFinite(serverMarket.price)) {
            return {
              market: serverMarket,
              sessionTicks: Array.isArray(parsed.data.sessionTicks) ? parsed.data.sessionTicks : previousTicks,
            };
          }

          // Backend responded with JSON but had price: null; try browser CORS direct spot feeds
          const directFromNull = await fetchDirectLiveGoldSpot(fetchImpl, previousTicks);
          if (directFromNull) {
            return directFromNull;
          }
          return {
            market: serverMarket,
            sessionTicks: Array.isArray(parsed.data.sessionTicks) ? parsed.data.sessionTicks : previousTicks,
          };
        }
      } else {
        lastWasHtml = parsed.isHtml;
        lastHttpStatus = parsed.status;
      }
    } catch {
      // Transient fetch failure; retry once before direct fallback
    }

    if (attempt === 0 && retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }

  // Fallback directly to CORS-enabled live spot gold feeds if /api/market/gold returned HTML/error
  const directResult = await fetchDirectLiveGoldSpot(fetchImpl, previousTicks);
  if (directResult) {
    return directResult;
  }

  if (options.previousMarket && options.previousMarket.price !== null) {
    return {
      market: {
        ...options.previousMarket,
        isCached: true,
        isStale: true,
      },
      sessionTicks: previousTicks,
    };
  }

  const errorMessage = lastWasHtml
    ? options.language === 'fa'
      ? 'پاسخ API قیمت طلا دریافت نشد. لطفاً وضعیت سرور برنامه را بررسی کنید.'
      : 'Gold market API endpoint returned HTML instead of JSON. Please check server status.'
    : options.language === 'fa'
      ? `دریافت قیمت لحظه‌ای طلا ناموفق بود${lastHttpStatus ? ` (کد ${lastHttpStatus})` : ''}. لطفاً اتصال شبکه را بررسی کنید.`
      : `Unable to fetch live XAUUSD spot price${lastHttpStatus ? ` (HTTP ${lastHttpStatus})` : ''}. Please verify network connectivity.`;

  return {
    market: {
      symbol: 'XAUUSD',
      price: null,
      prevClose: null,
      open: null,
      high: null,
      low: null,
      change: null,
      changePercent: null,
      bid: null,
      ask: null,
      timestamp: null,
      fetchedAt: null,
      source: 'GoldAPI (goldapi.io)',
      isCached: false,
      isStale: true,
      status: 'error',
      error: errorMessage,
      disclaimer: REFERENCE_DISCLAIMER,
    },
    sessionTicks: previousTicks,
  };
}

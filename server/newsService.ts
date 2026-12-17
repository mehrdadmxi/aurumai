import { ThinkingLevel, Type } from '@google/genai/web';
import type { Language, NewsFeedState, NewsItem } from '../src/types.ts';
import {
  isLikelyMarketauxKey,
  matchesGoldMacroKeywords,
  mergeAndRankNewsItems,
  mergeNewsTranslations,
  normalizeNewsTimestamp,
  parseApiKeyPool,
  parseGoogleNewsRss,
  sanitizeNewsSummary,
} from '../src/lib/tradingRules.ts';
import { runtimeStore } from './config.ts';
import { getEnvVar } from './env.ts';
import { executeWithGeminiKeyPool, getGeminiApiKeys } from './geminiPool.ts';
import { getGptApiKeys, translateNewsWithGpt } from './openaiService.ts';
import { hasCloudflareAiAccess, translateNewsWithCloudflareFast } from './cloudflareAiService.ts';

const TRANSLATION_CACHE_PATH = '/tmp/aurum-news-translations.json';
let cachedNews: NewsFeedState | null = null;
let lastNewsFetchMs = 0;
const NEWS_CACHE_MS = 15 * 60 * 1000;
const translationCache = new Map<string, { headlineFa: string; summaryFa?: string }>();
let inFlightTranslation: Promise<NewsItem[]> | null = null;
let inFlightNewsFetch: Promise<NewsFeedState> | null = null;
let translationCooldownUntil = 0;

export const GOLD_NEWS_KEYWORDS = [
  'XAUUSD',
  'Gold',
  'Gold Price',
  'Gold Market',
  'Federal Reserve',
  'US Dollar',
  'Inflation',
  'Interest Rates',
  'Geopolitical Risk',
] as const;

const GOLD_NEWS_BOOLEAN_QUERY =
  'XAUUSD OR Gold OR "Gold Price" OR "Gold Market" OR "Federal Reserve" OR "US Dollar" OR Inflation OR "Interest Rates" OR "Geopolitical Risk"';

const MARKETAUX_PRIMARY_QUERY =
  'XAUUSD | Gold | "Gold Price" | "Gold Market" | "Federal Reserve" | "US Dollar" | Inflation | "Interest Rates" | "Geopolitical Risk"';

// NewsData free plan enforces strict <= 100-character query length
const NEWSDATA_COMPACT_QUERY =
  'XAUUSD OR "Gold Price" OR "Federal Reserve" OR "US Dollar" OR Inflation OR "Interest Rates"';

function getNodeFs(): typeof import('node:fs') | null {
  try {
    const proc = (
      globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }
    ).process;
    if (proc && typeof proc.getBuiltinModule === 'function') {
      return proc.getBuiltinModule('node:fs') as typeof import('node:fs');
    }
  } catch {
    // Not in Node.js runtime (e.g., Cloudflare Workers)
  }
  return null;
}

function loadTranslationCacheFromDisk() {
  if (getEnvVar('AURUM_SKIP_DISK_TRANSLATION_CACHE') === '1') return;
  try {
    const fs = getNodeFs();
    if (!fs || !fs.existsSync(TRANSLATION_CACHE_PATH)) return;
    const raw = fs.readFileSync(TRANSLATION_CACHE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, { headlineFa: string; summaryFa?: string }>;
    if (parsed && typeof parsed === 'object') {
      for (const [key, val] of Object.entries(parsed)) {
        if (val?.headlineFa) {
          translationCache.set(key, val);
        }
      }
    }
  } catch {
    // Ignore cache read failures
  }
}

function saveTranslationCacheToDisk() {
  if (getEnvVar('AURUM_SKIP_DISK_TRANSLATION_CACHE') === '1') return;
  try {
    const fs = getNodeFs();
    if (!fs) return;
    const entries = Array.from(translationCache.entries()).slice(-120);
    const serialized = JSON.stringify(Object.fromEntries(entries));
    fs.writeFileSync(TRANSLATION_CACHE_PATH, serialized, 'utf8');
  } catch {
    // Ignore cache write failures
  }
}

export function clearNewsCacheForTests(): void {
  cachedNews = null;
  lastNewsFetchMs = 0;
  translationCooldownUntil = 0;
  inFlightTranslation = null;
  inFlightNewsFetch = null;
  translationCache.clear();
}

loadTranslationCacheFromDisk();

function categorizeHeadline(title: string): {
  category: NewsItem['category'];
  goldImpact: NewsItem['goldImpact'];
} {
  const lower = title.toLowerCase();
  let category: NewsItem['category'] = 'USD Index';
  if (lower.includes('fomc') || lower.includes('federal reserve') || lower.includes('fed ') || lower.includes("fed's")) {
    category = 'Fed / FOMC';
  } else if (lower.includes('cpi') || lower.includes('pce') || lower.includes('inflation')) {
    category = 'Inflation (CPI/PCE)';
  } else if (lower.includes('nfp') || lower.includes('payroll') || lower.includes('unemployment') || lower.includes('jobs')) {
    category = 'Labor (NFP/Jobs)';
  } else if (
    lower.includes('interest rate') ||
    lower.includes('yield') ||
    lower.includes('treasury') ||
    lower.includes('rate')
  ) {
    category = 'US Rates & Yields';
  } else if (lower.includes('central bank') || lower.includes('ecb') || lower.includes('boe') || lower.includes('pboc')) {
    category = 'Central Banks';
  } else if (
    lower.includes('geopolitical risk') ||
    lower.includes('geopolit') ||
    lower.includes('hormuz') ||
    lower.includes('middle east') ||
    lower.includes('war') ||
    lower.includes('conflict') ||
    lower.includes('tariff') ||
    lower.includes('militant') ||
    lower.includes('hostage') ||
    lower.includes('fighter jet') ||
    lower.includes('missile') ||
    lower.includes('sanction')
  ) {
    category = 'Geopolitics';
  }

  let goldImpact: NewsItem['goldImpact'] = 'Mixed / Volatile';
  if (
    lower.includes('rate cut') ||
    lower.includes('dovish') ||
    lower.includes('safe haven') ||
    lower.includes('geopolitical risk') ||
    lower.includes('dollar falls') ||
    lower.includes('dollar retreats') ||
    lower.includes('dollar slips') ||
    lower.includes('yields fall') ||
    lower.includes('gold rises') ||
    lower.includes('gold jumps') ||
    lower.includes('gold surges') ||
    lower.includes('gold rebounds') ||
    lower.includes('gold climbs') ||
    lower.includes('employment decline') ||
    lower.includes('payrolls contraction')
  ) {
    goldImpact = 'Bullish';
  } else if (
    lower.includes('rate hike') ||
    lower.includes('hawkish') ||
    lower.includes('dollar surges') ||
    lower.includes('dollar rallies') ||
    lower.includes('yields jump') ||
    lower.includes('gold falls') ||
    lower.includes('gold drops')
  ) {
    goldImpact = 'Bearish';
  }

  return { category, goldImpact };
}

const TRANSLATION_MODEL_CASCADE: Array<{
  model: string;
  thinkingLevel?: ThinkingLevel;
  timeoutMs: number;
}> = [
  { model: 'gemini-3.5-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL, timeoutMs: 10_000 },
  { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW, timeoutMs: 8_000 },
  { model: 'gemini-2.5-flash', timeoutMs: 8_000 },
];

async function translateBatchWithGeminiModel(
  batch: NewsItem[],
  spec: { model: string; thinkingLevel?: ThinkingLevel; timeoutMs: number }
): Promise<Array<{ id: string; headlineFa: string; summaryFa?: string }>> {
  const shortToRealId = new Map<string, string>();
  const inputPayload = batch.map((item, idx) => {
    const shortId = String(idx + 1);
    shortToRealId.set(shortId, item.id);
    return {
      id: shortId,
      headline: item.headline,
      ...(item.summary ? { summary: item.summary.slice(0, 160) } : {}),
    };
  });

  const response = await executeWithGeminiKeyPool(
    (ai, { abortSignal }) =>
      ai.models.generateContent({
        model: spec.model,
        contents: `Translate the following financial/economic news items accurately into natural, fluent Persian (Farsi) used by gold (XAUUSD) and forex traders. Keep financial tickers/abbreviations like XAUUSD, FOMC, CPI, PCE, NFP, DXY, Fed clear and accurate. Return one translated entry per item id.\n\nItems:\n${JSON.stringify(inputPayload)}`,
        config: {
          systemInstruction:
            'You are a professional financial translator specializing in macroeconomics, Federal Reserve policy, inflation, and XAUUSD gold news. Translate English headlines and summaries into concise, accurate Persian (Farsi) without adding invented facts.',
          ...(spec.thinkingLevel ? { thinkingConfig: { thinkingLevel: spec.thinkingLevel } } : {}),
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                id: { type: Type.STRING },
                headlineFa: { type: Type.STRING },
                summaryFa: { type: Type.STRING },
              },
              required: ['id', 'headlineFa'],
            },
          },
          ...(abortSignal ? { abortSignal } : {}),
        },
      }),
    {
      modelScope: spec.model,
      timeoutMs: spec.timeoutMs,
      maxTotalMs: spec.timeoutMs + 6_000,
      maxTransientAttempts: 3,
    }
  );

  const rawText = (response.text ?? '[]')
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  const parsed = JSON.parse(rawText) as Array<{
    id?: string | number;
    headlineFa?: string;
    summaryFa?: string;
  }>;

  if (!Array.isArray(parsed)) return [];
  const mapped: Array<{ id: string; headlineFa: string; summaryFa?: string }> = [];
  for (let i = 0; i < parsed.length; i++) {
    const entry = parsed[i];
    const rawId = entry?.id !== undefined && entry?.id !== null ? String(entry.id).trim() : String(i + 1);
    const realId = shortToRealId.get(rawId) || batch[i]?.id;
    const headlineFa = entry?.headlineFa?.trim();
    if (realId && headlineFa) {
      mapped.push({
        id: realId,
        headlineFa,
        ...(entry.summaryFa?.trim() ? { summaryFa: entry.summaryFa.trim() } : {}),
      });
    }
  }
  return mapped;
}

async function translateNewsItemsToPersian(items: NewsItem[]): Promise<NewsItem[]> {
  if (items.length === 0) return items;

  const cachedEntries: Array<{ id: string; headlineFa?: string; summaryFa?: string }> = [];
  const pendingItems: NewsItem[] = [];

  for (const item of items) {
    const cacheKey = `${item.id}::${item.headline}`;
    const hit = translationCache.get(cacheKey) || translationCache.get(item.headline);
    if (hit) {
      cachedEntries.push({ id: item.id, headlineFa: hit.headlineFa, summaryFa: hit.summaryFa });
    } else if (!item.headlineFa) {
      pendingItems.push(item);
    }
  }

  let merged = cachedEntries.length > 0 ? mergeNewsTranslations(items, cachedEntries) : items;
  if (pendingItems.length === 0) {
    return merged;
  }

  const canTryGemini = Date.now() >= translationCooldownUntil && getGeminiApiKeys().length > 0;
  const canTryGpt = getGptApiKeys().length > 0;
  const canTryCloudflare = hasCloudflareAiAccess();

  if (!canTryGemini && !canTryGpt && !canTryCloudflare) {
    return merged;
  }

  if (inFlightTranslation) {
    try {
      const done = await inFlightTranslation;
      const doneMap = new Map(done.map((d) => [d.id, d]));
      return merged.map((m) => {
        const hit = doneMap.get(m.id);
        return hit?.headlineFa
          ? { ...m, headlineFa: hit.headlineFa, summaryFa: hit.summaryFa ?? m.summaryFa }
          : m;
      });
    } catch {
      return merged;
    }
  }

  inFlightTranslation = (async () => {
    try {
      let remaining = [...pendingItems];

      if (canTryGemini && remaining.length > 0) {
        let hitRateLimitOnAllModels = false;
        for (const spec of TRANSLATION_MODEL_CASCADE) {
          if (remaining.length === 0) break;
          const chunks: NewsItem[][] = [];
          for (let i = 0; i < remaining.length; i += 4) {
            chunks.push(remaining.slice(i, i + 4));
          }

          const settled = await Promise.allSettled(
            chunks.map((chunk) => translateBatchWithGeminiModel(chunk, spec))
          );
          const batchTranslations: Array<{ id: string; headlineFa: string; summaryFa?: string }> = [];
          let any429 = false;
          for (const res of settled) {
            if (res.status === 'fulfilled') {
              batchTranslations.push(...res.value);
            } else {
              const msg = res.reason instanceof Error ? res.reason.message : String(res.reason || '');
              if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')) {
                any429 = true;
              }
            }
          }

          if (batchTranslations.length > 0) {
            for (const entry of batchTranslations) {
              const sourceItem = remaining.find((p) => p.id === entry.id);
              if (sourceItem && entry.headlineFa) {
                const val = {
                  headlineFa: entry.headlineFa,
                  ...(entry.summaryFa ? { summaryFa: entry.summaryFa } : {}),
                };
                translationCache.set(`${sourceItem.id}::${sourceItem.headline}`, val);
                translationCache.set(sourceItem.headline, val);
              }
            }
            saveTranslationCacheToDisk();
            merged = mergeNewsTranslations(merged, batchTranslations);
            remaining = merged.filter((m) => !m.headlineFa);
            hitRateLimitOnAllModels = false;
          } else if (any429) {
            hitRateLimitOnAllModels = true;
          }
        }

        if (hitRateLimitOnAllModels && remaining.length > 0) {
          translationCooldownUntil = Date.now() + 2 * 60 * 1000;
        }
      }

      if (remaining.length > 0 && canTryGpt) {
        try {
          const shortToRealId = new Map<string, string>();
          const shortItems = remaining.map((item, idx) => {
            const shortId = String(idx + 1);
            shortToRealId.set(shortId, item.id);
            return { ...item, id: shortId };
          });
          const gptRaw = await translateNewsWithGpt(shortItems, {
            onProviderSuccess: (provider) => {
              runtimeStore.recordApiSuccess(provider);
            },
            onProviderError: (provider, message) => {
              runtimeStore.recordApiError(provider, message, 'error');
            },
          });
          const gptTranslations = gptRaw.map((entry) => ({
            ...entry,
            id: shortToRealId.get(entry.id) || entry.id,
          }));
          if (gptTranslations.length > 0) {
            for (const entry of gptTranslations) {
              const sourceItem = remaining.find((p) => p.id === entry.id);
              if (sourceItem && entry.headlineFa?.trim()) {
                const val = {
                  headlineFa: entry.headlineFa.trim(),
                  ...(entry.summaryFa?.trim() ? { summaryFa: entry.summaryFa.trim() } : {}),
                };
                translationCache.set(`${sourceItem.id}::${sourceItem.headline}`, val);
                translationCache.set(sourceItem.headline, val);
              }
            }
            saveTranslationCacheToDisk();
            merged = mergeNewsTranslations(merged, gptTranslations);
            remaining = merged.filter((m) => !m.headlineFa);
          }
        } catch {
          // Provider errors already recorded via callbacks; English headlines remain shown.
        }
      }

      if (remaining.length > 0 && canTryCloudflare) {
        try {
          const cfTranslations = await translateNewsWithCloudflareFast(remaining);
          if (cfTranslations.length > 0) {
            for (const entry of cfTranslations) {
              const sourceItem = remaining.find((p) => p.id === entry.id);
              if (sourceItem && entry.headlineFa?.trim()) {
                const val = {
                  headlineFa: entry.headlineFa.trim(),
                  ...(entry.summaryFa?.trim() ? { summaryFa: entry.summaryFa.trim() } : {}),
                };
                translationCache.set(`${sourceItem.id}::${sourceItem.headline}`, val);
                translationCache.set(sourceItem.headline, val);
              }
            }
            saveTranslationCacheToDisk();
            merged = mergeNewsTranslations(merged, cfTranslations);
            runtimeStore.recordApiSuccess('CloudflareAI');
          }
        } catch {
          // Optional fast fallback
        }
      }
    } catch {
      console.info('News Persian translation deferred; showing English headlines.');
    } finally {
      inFlightTranslation = null;
    }

    return merged;
  })();

  return inFlightTranslation;
}

interface LiveRssSource {
  label: string;
  url: string;
  requireKeywordMatch: boolean;
}

function getConfiguredRssSources(): LiveRssSource[] {
  const defaults: LiveRssSource[] = [
    {
      label: 'Google News',
      url: `https://news.google.com/rss/search?q=${encodeURIComponent(
        GOLD_NEWS_BOOLEAN_QUERY
      )}&hl=en-US&gl=US&ceid=US:en`,
      requireKeywordMatch: true,
    },
    {
      label: 'Google News',
      url: 'https://news.google.com/rss/search?q=gold+market+analysis&hl=en-US&gl=US&ceid=US:en',
      requireKeywordMatch: true,
    },
    {
      label: 'Google News',
      url: 'https://news.google.com/rss/search?q=Federal+Reserve+interest+rates&hl=en-US&gl=US&ceid=US:en',
      requireKeywordMatch: true,
    },
    {
      label: 'Google News',
      url: 'https://news.google.com/rss/search?q=global+economic+news&hl=en-US&gl=US&ceid=US:en',
      requireKeywordMatch: true,
    },
    {
      label: 'Investing.com',
      url: 'https://www.investing.com/rss/news_11.rss',
      requireKeywordMatch: true,
    },
    {
      label: 'Investing.com',
      url: 'https://www.investing.com/rss/news_1.rss',
      requireKeywordMatch: true,
    },
    {
      label: 'CNBC',
      url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=20910258',
      requireKeywordMatch: true,
    },
    {
      label: 'CNBC',
      url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=19836768',
      requireKeywordMatch: true,
    },
    {
      label: 'Yahoo Finance',
      url: 'https://feeds.finance.yahoo.com/rss/2.0/headline?s=GC=F&region=US&lang=en-US',
      requireKeywordMatch: true,
    },
    {
      label: 'Seeking Alpha',
      url: 'https://seekingalpha.com/market_currents.xml',
      requireKeywordMatch: true,
    },
  ];

  const envVarNames = ['NEWS_RSS_URLS', 'NEWS_RSS_URL'];
  for (let i = 1; i <= 10; i++) {
    envVarNames.push(`NEWS_RSS_URLS${i}`, `NEWS_RSS_URLS_${i}`, `NEWS_RSS_URL${i}`, `NEWS_RSS_URL_${i}`);
  }

  const seenUrls = new Set(defaults.map((d) => d.url));

  for (const varName of envVarNames) {
    const customRaw = (getEnvVar(varName) || '').trim();
    if (!customRaw) continue;

    for (const rawUrl of customRaw.split(/[\s,;]+/)) {
      const trimmed = rawUrl.trim();
      if (!/^https?:\/\//i.test(trimmed) || seenUrls.has(trimmed)) continue;
      seenUrls.add(trimmed);
      try {
        const host = new URL(trimmed).hostname.replace(/^www\./, '');
        const label = host === 'news.google.com' ? 'Google News' : host;
        defaults.push({ label, url: trimmed, requireKeywordMatch: true });
      } catch {
        // Ignore malformed RSS URL
      }
    }
  }
  return defaults;
}

async function fetchWithSubTimeout(
  url: string,
  init: RequestInit,
  parentSignal?: AbortSignal,
  timeoutMs = 5_000
): Promise<Response> {
  const localController = new AbortController();
  const onParentAbort = () => localController.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      localController.abort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => localController.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: localController.signal });
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

async function fetchRssSourceItems(
  source: LiveRssSource,
  parentSignal?: AbortSignal
): Promise<{ label: string; items: NewsItem[] }> {
  const res = await fetchWithSubTimeout(
    source.url,
    {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; AurumAI-News/1.0)',
        Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
      },
    },
    parentSignal,
    5_000
  );
  if (!res.ok) {
    throw new Error(`${source.label} RSS returned HTTP ${res.status}.`);
  }
  const xml = await res.text();
  const parsed = parseGoogleNewsRss(xml, 18, source.label);
  const filtered = source.requireKeywordMatch
    ? parsed.filter((entry) => matchesGoldMacroKeywords(entry.headline))
    : parsed;

  const items: NewsItem[] = filtered.map((entry) => {
    const publishedMs = Date.parse(entry.publishedAt);
    const ageHours = Number.isFinite(publishedMs)
      ? (Date.now() - publishedMs) / (1000 * 60 * 60)
      : 0;
    const { category, goldImpact } = categorizeHeadline(
      `${entry.headline} ${entry.summary || ''}`
    );
    return {
      id: entry.id,
      headline: entry.headline,
      ...(entry.summary ? { summary: entry.summary } : {}),
      source: entry.source,
      publishedAt: entry.publishedAt,
      category,
      goldImpact,
      isDelayed: ageHours > 2,
      ...(entry.url ? { url: entry.url } : {}),
    };
  });

  return { label: source.label, items };
}

type MarketauxArticle = {
  uuid?: string;
  title?: string;
  description?: string | null;
  snippet?: string | null;
  url?: string;
  published_at?: string;
  source?: string;
  entities?: Array<{ sentiment_score?: number | null }>;
};

function mapMarketauxArticles(articles: MarketauxArticle[]): NewsItem[] {
  return articles
    .filter((a) => Boolean(a.title))
    .slice(0, 12)
    .map((a, idx) => {
      const title = (a.title || '').trim();
      const summary = sanitizeNewsSummary(a.description || a.snippet);
      const categorized = categorizeHeadline(`${title} ${summary || ''}`);
      let goldImpact = categorized.goldImpact;
      if (goldImpact === 'Mixed / Volatile' && Array.isArray(a.entities) && a.entities.length > 0) {
        const avgSentiment = a.entities.reduce<{ sum: number; count: number }>(
          (acc, entity) =>
            typeof entity?.sentiment_score === 'number' && Number.isFinite(entity.sentiment_score)
              ? { sum: acc.sum + entity.sentiment_score, count: acc.count + 1 }
              : acc,
          { sum: 0, count: 0 }
        );
        if (avgSentiment.count > 0) {
          const avg = avgSentiment.sum / avgSentiment.count;
          if (avg >= 0.25) goldImpact = 'Bullish';
          else if (avg <= -0.25) goldImpact = 'Bearish';
        }
      }
      const publishedAt = normalizeNewsTimestamp(a.published_at);
      const publishedMs = Date.parse(publishedAt);
      const ageHours = (Date.now() - publishedMs) / (1000 * 60 * 60);
      return {
        id: a.uuid || a.url || `marketaux-${idx}-${publishedMs}`,
        headline: title,
        ...(summary && summary !== title ? { summary } : {}),
        source: (a.source || 'Marketaux').trim(),
        publishedAt,
        category: categorized.category,
        goldImpact,
        isDelayed: ageHours > 2,
        ...(a.url ? { url: a.url } : {}),
      };
    });
}

const DEFAULT_MARKETAUX_URL = 'https://api.marketaux.com/v1/news/all';

function resolveMarketauxEndpointUrl(): string {
  const configured = (getEnvVar('MARKETAUX_API_URL') || '').trim();
  if (!configured) return DEFAULT_MARKETAUX_URL;
  try {
    const parsed = new URL(configured);
    if (!parsed.pathname || parsed.pathname === '/') {
      parsed.pathname = '/v1/news/all';
    }
    parsed.search = '';
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return DEFAULT_MARKETAUX_URL;
  }
}

async function queryMarketauxEndpoint(
  token: string,
  searchQuery: string,
  signal?: AbortSignal,
  publishedAfter?: string
): Promise<MarketauxArticle[]> {
  const endpoint = resolveMarketauxEndpointUrl();
  const afterParam = publishedAfter ? `&published_after=${encodeURIComponent(publishedAfter)}` : '';
  const url = `${endpoint}?api_token=${encodeURIComponent(token)}&search=${encodeURIComponent(searchQuery)}&language=en&limit=12${afterParam}`;
  const res = await fetchWithSubTimeout(url, {}, signal, 5_500);
  const payload = (await res.json().catch(() => ({}))) as {
    error?: { code?: string; message?: string };
    data?: MarketauxArticle[];
  };

  if (!res.ok || payload.error) {
    throw new Error(payload.error?.message || `Marketaux returned HTTP ${res.status}.`);
  }
  return Array.isArray(payload.data) ? payload.data : [];
}

async function fetchMarketauxNewsItems(
  tokens: string[],
  signal?: AbortSignal
): Promise<NewsItem[]> {
  let lastErr: Error | null = null;
  const recentAfter = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  for (const token of tokens) {
    try {
      let articles = await queryMarketauxEndpoint(
        token,
        MARKETAUX_PRIMARY_QUERY,
        signal,
        recentAfter
      );
      if (articles.length === 0) {
        articles = await queryMarketauxEndpoint(token, MARKETAUX_PRIMARY_QUERY, signal);
      }
      if (articles.length === 0) {
        // Fallback into focused keyword queries in case the Marketaux plan treats "|" literally
        const fallbackQueries = [
          '"Gold Price"',
          'XAUUSD',
          '"Gold Market"',
          '"Federal Reserve"',
          'Inflation',
          '"Interest Rates"',
          '"US Dollar"',
          '"Geopolitical Risk"',
        ];
        const settled = await Promise.allSettled(
          fallbackQueries.map((q) => queryMarketauxEndpoint(token, q, signal, recentAfter))
        );
        const deduped = new Map<string, MarketauxArticle>();
        for (const result of settled) {
          if (result.status !== 'fulfilled') continue;
          for (const art of result.value) {
            const key = art.uuid || art.url || art.title;
            if (key && !deduped.has(key)) {
              deduped.set(key, art);
            }
          }
        }
        articles = Array.from(deduped.values()).sort(
          (a, b) => Date.parse(b.published_at || '') - Date.parse(a.published_at || '')
        );
      }

      const items = mapMarketauxArticles(articles);
      if (items.length > 0) {
        return items;
      }
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
  }

  if (lastErr) {
    throw lastErr;
  }
  return [];
}

async function fetchSecondaryKeyedNewsItems(
  apiKey: string,
  signal?: AbortSignal
): Promise<{ label: string; items: NewsItem[] }> {
  const isAskNewsKey = apiKey.startsWith('ank_');
  const isNewsDataKey = apiKey.startsWith('pub_');

  if (isAskNewsKey) {
    const query = encodeURIComponent(GOLD_NEWS_BOOLEAN_QUERY);
    const url = `https://api.asknews.app/v1/news/search?query=${query}&n_articles=12&method=kw&return_type=dicts&languages=en`;
    const res = await fetchWithSubTimeout(
      url,
      { headers: { Authorization: `Bearer ${apiKey}` } },
      signal,
      5_500
    );

    if (!res.ok) {
      throw new Error(`AskNews returned HTTP ${res.status}.`);
    }

    const payload = (await res.json()) as {
      as_dicts?: Array<{
        article_id?: string;
        title?: string;
        eng_title?: string;
        summary?: string | null;
        source_id?: string;
        domain_url?: string;
        pub_date?: string;
        article_url?: string;
      }>;
    };

    const items = (payload.as_dicts || [])
      .filter((a) => Boolean(a.eng_title || a.title))
      .slice(0, 12)
      .map((a, idx) => {
        const title = (a.eng_title || a.title || '').trim();
        const summary = sanitizeNewsSummary(a.summary);
        const { category, goldImpact } = categorizeHeadline(`${title} ${summary || ''}`);
        const publishedAt = normalizeNewsTimestamp(a.pub_date);
        const publishedMs = Date.parse(publishedAt);
        const ageHours = (Date.now() - publishedMs) / (1000 * 60 * 60);
        return {
          id: a.article_id || a.article_url || `asknews-${idx}-${publishedMs}`,
          headline: title,
          ...(summary && summary !== title ? { summary } : {}),
          source: (a.source_id || a.domain_url || 'AskNews').trim(),
          publishedAt,
          category,
          goldImpact,
          isDelayed: ageHours > 2,
          url: a.article_url,
        };
      });
    return { label: 'AskNews', items };
  }

  if (isNewsDataKey) {
    const qInTitle = encodeURIComponent(NEWSDATA_COMPACT_QUERY);
    const url = `https://newsdata.io/api/1/latest?apikey=${encodeURIComponent(apiKey)}&qInTitle=${qInTitle}&language=en&category=business`;
    const res = await fetchWithSubTimeout(url, {}, signal, 5_500);

    if (!res.ok) {
      throw new Error(`NewsData.io returned HTTP ${res.status}.`);
    }

    const payload = (await res.json()) as {
      status?: string;
      results?: Array<{
        article_id?: string;
        title?: string;
        description?: string | null;
        source_name?: string;
        source_id?: string;
        pubDate?: string;
        pubDateTZ?: string;
        link?: string;
      }>;
      results_message?: string;
    };

    if (payload.status && payload.status !== 'success') {
      throw new Error(payload.results_message || 'NewsData.io returned an error response.');
    }

    const items = (payload.results || [])
      .filter((a) => Boolean(a.title))
      .slice(0, 12)
      .map((a, idx) => {
        const title = a.title || '';
        const summary = sanitizeNewsSummary(a.description);
        const { category, goldImpact } = categorizeHeadline(`${title} ${summary || ''}`);
        const publishedAt = normalizeNewsTimestamp(a.pubDate, a.pubDateTZ);
        const publishedMs = Date.parse(publishedAt);
        const ageHours = (Date.now() - publishedMs) / (1000 * 60 * 60);
        return {
          id: a.article_id || `news-${idx}-${publishedMs}`,
          headline: title,
          ...(summary && summary !== title ? { summary } : {}),
          source: a.source_name || a.source_id || 'NewsData.io',
          publishedAt,
          category,
          goldImpact,
          isDelayed: ageHours > 2,
          url: a.link,
        };
      });
    return { label: 'NewsData.io', items };
  }

  const query = encodeURIComponent(`(${GOLD_NEWS_BOOLEAN_QUERY})`);
  const url = `https://newsapi.org/v2/everything?q=${query}&language=en&sortBy=publishedAt&pageSize=12`;
  const res = await fetchWithSubTimeout(
    url,
    { headers: { 'X-Api-Key': apiKey } },
    signal,
    5_500
  );

  if (!res.ok) {
    throw new Error(`News provider returned HTTP ${res.status}.`);
  }

  const payload = (await res.json()) as {
    articles?: Array<{
      title?: string;
      description?: string | null;
      source?: { name?: string };
      publishedAt?: string;
      url?: string;
    }>;
  };

  const items = (payload.articles || [])
    .filter((a) => Boolean(a.title))
    .map((a, idx) => {
      const title = a.title || '';
      const summary = sanitizeNewsSummary(a.description);
      const { category, goldImpact } = categorizeHeadline(`${title} ${summary || ''}`);
      const publishedAt = normalizeNewsTimestamp(a.publishedAt);
      const publishedMs = Date.parse(publishedAt);
      const ageHours = (Date.now() - publishedMs) / (1000 * 60 * 60);
      return {
        id: `news-${idx}-${publishedMs}`,
        headline: title,
        ...(summary && summary !== title ? { summary } : {}),
        source: a.source?.name || 'External Wire',
        publishedAt,
        category,
        goldImpact,
        isDelayed: ageHours > 2,
        url: a.url,
      };
    });

  return { label: 'NewsAPI', items };
}

export async function fetchMacroGoldNews(
  language: Language = 'fa',
  forceRefresh = false
): Promise<NewsFeedState> {
  const rawNewsApiKey = (getEnvVar('NEWS_API_KEY') || '').trim();
  const cleanNewsApiKey = rawNewsApiKey === 'MY_NEWS_API_KEY' ? '' : rawNewsApiKey;
  const inlineMarketaux = isLikelyMarketauxKey(cleanNewsApiKey) ? cleanNewsApiKey : '';
  const marketauxKeys = parseApiKeyPool(
    getEnvVar('MARKETAUX_API_KEY'),
    [getEnvVar('MARKETAUX_API_KEYS'), inlineMarketaux].filter(Boolean).join(',')
  );
  const apiKey = inlineMarketaux ? '' : cleanNewsApiKey;
  const hasAnyNewsKey = marketauxKeys.length > 0 || Boolean(apiKey);

  const now = Date.now();
  if (!forceRefresh && cachedNews && now - lastNewsFetchMs < NEWS_CACHE_MS) {
    if (language === 'fa' && cachedNews.items.some((item) => !item.headlineFa)) {
      cachedNews = {
        ...cachedNews,
        items: await translateNewsItemsToPersian(cachedNews.items),
      };
    }
    return cachedNews;
  }

  if (inFlightNewsFetch && !forceRefresh) {
    const shared = await inFlightNewsFetch;
    if (language === 'fa' && shared.items.some((item) => !item.headlineFa)) {
      return {
        ...shared,
        items: await translateNewsItemsToPersian(shared.items),
      };
    }
    return shared;
  }

  lastNewsFetchMs = now;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  const isAskNewsKey = apiKey.startsWith('ank_');
  const isNewsDataKey = apiKey.startsWith('pub_');
  const fallbackLabel =
    marketauxKeys.length > 0
      ? 'Marketaux'
      : !apiKey
        ? 'Multi-Source Live RSS'
        : isAskNewsKey
          ? 'AskNews'
          : isNewsDataKey
            ? 'NewsData.io'
            : 'NewsAPI';

  const runFetch = async (): Promise<NewsFeedState> => {
    try {
      const rssSources = getConfiguredRssSources();
      const tasks: Array<Promise<{ label: string; items: NewsItem[]; isPrimaryApi?: boolean }>> = [];

      if (marketauxKeys.length > 0) {
        tasks.push(
          fetchMarketauxNewsItems(marketauxKeys, controller.signal).then((items) => ({
            label: 'Marketaux',
            items,
            isPrimaryApi: true,
          }))
        );
      }

      if (apiKey) {
        tasks.push(
          fetchSecondaryKeyedNewsItems(apiKey, controller.signal).then((res) => ({
            ...res,
            isPrimaryApi: true,
          }))
        );
      }

      for (const source of rssSources) {
        tasks.push(fetchRssSourceItems(source, controller.signal));
      }

      const settled = await Promise.allSettled(tasks);
      const collectedItems: NewsItem[] = [];
      const activeProviders = new Set<string>();
      const errors: string[] = [];

      for (const result of settled) {
        if (result.status === 'fulfilled') {
          if (result.value.items.length > 0) {
            activeProviders.add(result.value.label);
            collectedItems.push(...result.value.items);
          }
        } else {
          const msg =
            result.reason instanceof Error
              ? result.reason.message
              : String(result.reason || 'Feed request failed.');
          errors.push(msg);
        }
      }

      let items = mergeAndRankNewsItems(collectedItems, 12, 14);
      if (items.length === 0) {
        const msg = errors[0] || 'All configured news APIs and RSS feeds returned no articles.';
        runtimeStore.recordApiError('NewsAPI', msg, 'error');
        return {
          providerConfigured: hasAnyNewsKey,
          providerName: fallbackLabel,
          status: 'error',
          lastFetchedAt: cachedNews?.lastFetchedAt || null,
          error: msg,
          items: cachedNews?.items || [],
        };
      }

      if (language === 'fa') {
        items = await translateNewsItemsToPersian(items);
      }

      const resolvedProvider = Array.from(activeProviders).join(' + ') || fallbackLabel;
      runtimeStore.recordApiSuccess('NewsAPI');

      cachedNews = {
        providerConfigured: true,
        providerName: resolvedProvider,
        status: 'connected',
        lastFetchedAt: new Date().toISOString(),
        error: null,
        items,
      };
      return cachedNews;
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Failed to connect to external news provider.';
      runtimeStore.recordApiError('NewsAPI', msg, 'error');
      return {
        providerConfigured: hasAnyNewsKey,
        providerName: fallbackLabel,
        status: 'error',
        lastFetchedAt: cachedNews?.lastFetchedAt || null,
        error: msg,
        items: cachedNews?.items || [],
      };
    } finally {
      clearTimeout(timeout);
      inFlightNewsFetch = null;
    }
  };

  inFlightNewsFetch = runFetch();
  return inFlightNewsFetch;
}

import type { Language, NewsItem, TimeframeSlot } from '../src/types.ts';
import { maskSecret, parseApiKeyPool } from '../src/lib/tradingRules.ts';
import { getEnvVar } from './env.ts';

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';

const AUTH_COOLDOWN_MS = 10 * 60 * 1000;
const QUOTA_COOLDOWN_MS = 5 * 60 * 1000;

const gptKeyCooldowns = new Map<string, { until: number; reason: string }>();

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '169.254.169.254' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [, a, b] = ipv4Match.map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
  }
  return false;
}

export function resolveGptBaseUrl(raw?: string): string {
  const candidate = (raw || '').trim();
  if (!candidate) return DEFAULT_OPENAI_BASE_URL;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return DEFAULT_OPENAI_BASE_URL;
    }
    if (isPrivateOrLocalHostname(parsed.hostname)) {
      return DEFAULT_OPENAI_BASE_URL;
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return DEFAULT_OPENAI_BASE_URL;
  }
}

export function getGptApiKeys(): string[] {
  return parseApiKeyPool(getEnvVar('OPENAI_API_KEY'), getEnvVar('OPENAI_API_KEYS'));
}

export function getGptModelName(): string {
  return (getEnvVar('OPENAI_MODEL') || '').trim() || DEFAULT_OPENAI_MODEL;
}

export function clearGptCooldownsForTests(): void {
  gptKeyCooldowns.clear();
}

export function getGptPoolMaskedSummary(): {
  configured: boolean;
  totalKeys: number;
  healthyKeys: number;
  maskedDisplay: string;
  model: string;
  baseUrl: string;
} {
  const keys = getGptApiKeys();
  const now = Date.now();
  const healthy = keys.filter((key) => {
    const cd = gptKeyCooldowns.get(key);
    return !cd || now >= cd.until;
  });
  const model = getGptModelName();
  const baseUrl = resolveGptBaseUrl(getEnvVar('OPENAI_BASE_URL'));

  if (keys.length === 0) {
    return {
      configured: false,
      totalKeys: 0,
      healthyKeys: 0,
      maskedDisplay: 'Not configured',
      model,
      baseUrl,
    };
  }

  const primaryMasked = maskSecret(keys[0]);
  return {
    configured: true,
    totalKeys: keys.length,
    healthyKeys: healthy.length,
    maskedDisplay:
      keys.length > 1 ? `${keys.length} keys (${primaryMasked}) · ${model}` : `${primaryMasked} · ${model}`,
    model,
    baseUrl,
  };
}

interface ChatCompletionMessage {
  role: 'system' | 'user';
  content:
    | string
    | Array<
        | { type: 'text'; text: string }
        | { type: 'image_url'; image_url: { url: string; detail?: 'high' | 'low' | 'auto' } }
      >;
}

function stripJsonFences(raw: string): string {
  return raw
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```$/i, '')
    .trim();
}

async function callGptChatJson<T>(params: {
  messages: ChatCompletionMessage[];
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
}): Promise<T> {
  const keys = getGptApiKeys();
  if (keys.length === 0) {
    throw Object.assign(
      new Error('GPT API is not configured (missing OPENAI_API_KEY in server secrets).'),
      { code: 'GPT_NOT_CONFIGURED' }
    );
  }

  const now = Date.now();
  const healthyKeys = keys.filter((k) => {
    const cd = gptKeyCooldowns.get(k);
    if (!cd || now >= cd.until) {
      if (cd) gptKeyCooldowns.delete(k);
      return true;
    }
    return false;
  });

  if (healthyKeys.length === 0) {
    const earliest = Array.from(gptKeyCooldowns.values()).sort((a, b) => a.until - b.until)[0];
    throw new Error(
      `GPT key cooldown active (${earliest?.reason || 'rate/auth limit'}). Retry after updating OPENAI_API_KEY or OPENAI_BASE_URL.`
    );
  }

  const baseUrl = resolveGptBaseUrl(getEnvVar('OPENAI_BASE_URL'));
  const endpoint = `${baseUrl}/chat/completions`;
  const model = getGptModelName();
  const timeoutMs = params.timeoutMs ?? 20_000;

  let lastError: unknown;

  for (const apiKey of healthyKeys) {
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: params.messages,
          response_format: { type: 'json_object' },
          temperature: params.temperature ?? 0.2,
          ...(params.maxTokens ? { max_tokens: params.maxTokens } : {}),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        if (res.status === 401 || res.status === 403) {
          gptKeyCooldowns.set(apiKey, {
            until: Date.now() + AUTH_COOLDOWN_MS,
            reason: `HTTP ${res.status}`,
          });
        } else if (res.status === 429) {
          gptKeyCooldowns.set(apiKey, {
            until: Date.now() + QUOTA_COOLDOWN_MS,
            reason: 'HTTP 429',
          });
        }
        throw new Error(`GPT API returned HTTP ${res.status}: ${errText.slice(0, 220)}`);
      }

      const payload = (await res.json()) as {
        choices?: Array<{ message?: { content?: string | null } }>;
      };
      const content = payload.choices?.[0]?.message?.content;
      if (!content || typeof content !== 'string') {
        throw new Error('GPT API returned empty message content.');
      }
      gptKeyCooldowns.delete(apiKey);
      return JSON.parse(stripJsonFences(content)) as T;
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(String(lastError || 'All configured GPT API keys failed.'));
}

export async function analyzeChartsWithGpt(params: {
  charts: Array<{ timeframe: TimeframeSlot; mimeType: string; dataUrl: string }>;
  systemInstruction: string;
  userPrompt: string;
}): Promise<Record<string, unknown>> {
  const imageContent: ChatCompletionMessage['content'] = [];
  for (const chart of params.charts) {
    imageContent.push({
      type: 'text',
      text: `Chart (${chart.timeframe})`,
    });
    imageContent.push({
      type: 'image_url',
      image_url: {
        url: chart.dataUrl,
        detail: 'high',
      },
    });
  }
  imageContent.push({
    type: 'text',
    text: `${params.userPrompt}

Return a single valid JSON object matching this exact top-level structure:
{
  "finalDecision": "BUY" | "SELL" | "NO TRADE",
  "marketDirection": "string",
  "chartInspections": [{ "timeframeSlot": "1H" | "15M" | "5M", "isFinancialChart": true, "detectedSymbol": "XAUUSD", "isXauusdOrGold": true, "detectedTimeframe": "1H", "matchesSelectedSlot": true, "isReadable": true, "priceAxisVisible": true, "timeAxisVisible": true, "visibleIndicators": [], "appearsIncompleteOrStale": false, "extractedCurrentPrice": null, "notes": "string" }],
  "analysis1H": { "mainTrend": "", "marketStructure": "", "importantLevels": "", "technicalObservations": "" },
  "analysis15M": { "marketStructure": "", "liquidity": "", "bosChochMss": "", "fvgOrderBlocks": "", "importantLevels": "" },
  "analysis5M": { "entryConfirmation": "", "candlestickConfirmation": "", "entryZone": "", "setupValidity": "" },
  "tradingPlan": { "entryZone": "", "entryPrice": null, "stopLoss": null, "takeProfit1": null, "takeProfit2": null, "takeProfit3": null, "entryTimeframe": "5M", "invalidationLevel": "", "invalidationPrice": null, "plannedVsCurrentNote": "" },
  "scores": { "priceAction": 7, "marketStructure": 7, "volume": null, "candlestickConfirmation": 7, "multiTimeframeAlignment": 7, "fundamentalContext": null, "explanations": { "priceAction": "", "marketStructure": "", "volume": "", "candlestickConfirmation": "", "multiTimeframeAlignment": "", "fundamentalContext": "" } },
  "fundamentalContext": { "relevantEvents": "", "newsImpact": "", "usdContext": "", "riskConditions": "" },
  "setupInvalidation": "",
  "detailedExplanation": { "decisionReason": "", "supportingConfirmations": "", "timeframeAlignment": "", "invalidationConditions": "", "priceProximityCheck": "" }
}`,
  });

  return callGptChatJson<Record<string, unknown>>({
    messages: [
      { role: 'system', content: params.systemInstruction },
      { role: 'user', content: imageContent },
    ],
    timeoutMs: 30_000,
    temperature: 0.15,
    maxTokens: 2600,
  });
}

export async function reviewAnalysisWithGpt(params: {
  language: Language;
  decision: string;
  marketDirection: string;
  entryPrice: number | null;
  stopLoss: number | null;
  takeProfit1: number | null;
  rrRatio: number | null;
  goldReferencePrice: number | null;
  newsSummary: string;
  timeframeSummary: string;
}): Promise<{
  alignmentConfirmed: boolean;
  verificationNote: string;
  riskAdvisory: string;
}> {
  const langRule =
    params.language === 'fa'
      ? 'Write verificationNote and riskAdvisory concisely in professional Persian (Farsi) trading terminology.'
      : 'Write verificationNote and riskAdvisory concisely in institutional English trading terminology.';

  const parsed = await callGptChatJson<{
    alignmentConfirmed?: boolean;
    verificationNote?: string;
    riskAdvisory?: string;
  }>({
    messages: [
      {
        role: 'system',
        content:
          'You are a senior XAUUSD institutional risk manager performing a fast second-opinion cross-check on a multi-timeframe SMC trade plan. Return ONLY valid JSON with keys: alignmentConfirmed (boolean), verificationNote (string), riskAdvisory (string).',
      },
      {
        role: 'user',
        content: `${langRule}
Trade Plan to Cross-Check:
- Decision: ${params.decision}
- Direction Summary: ${params.marketDirection}
- Entry: ${params.entryPrice ?? 'N/A'}, SL: ${params.stopLoss ?? 'N/A'}, TP1: ${params.takeProfit1 ?? 'N/A'}, RR: ${params.rrRatio ? params.rrRatio.toFixed(2) : 'N/A'}
- GoldAPI Reference: ${params.goldReferencePrice ?? 'Unavailable'}
- Multi-Timeframe Context: ${params.timeframeSummary}
- Macro News Context: ${params.newsSummary}`,
      },
    ],
    timeoutMs: 9_000,
    temperature: 0.2,
    maxTokens: 450,
  });

  return {
    alignmentConfirmed: Boolean(parsed.alignmentConfirmed),
    verificationNote: String(parsed.verificationNote || '').trim(),
    riskAdvisory: String(parsed.riskAdvisory || '').trim(),
  };
}

export async function translateNewsWithGpt(
  items: NewsItem[]
): Promise<Array<{ id: string; headlineFa: string; summaryFa?: string }>> {
  if (items.length === 0) return [];
  const inputPayload = items.map((item) => ({
    id: item.id,
    headline: item.headline,
    summary: (item.summary || '').slice(0, 180),
  }));

  const parsed = await callGptChatJson<{
    translations?: Array<{ id?: string; headlineFa?: string; summaryFa?: string }>;
  }>({
    messages: [
      {
        role: 'system',
        content:
          'You are a professional financial translator specializing in macroeconomics, Federal Reserve policy, inflation, and XAUUSD gold news. Translate into fluent Persian (Farsi) keeping financial tickers (XAUUSD, FOMC, CPI, PCE, NFP, DXY, Fed) accurate. Return valid JSON: {"translations":[{"id":"...","headlineFa":"...","summaryFa":"..."}]}.',
      },
      {
        role: 'user',
        content: `Translate each item accurately:\n${JSON.stringify(inputPayload)}`,
      },
    ],
    timeoutMs: 8_000,
    temperature: 0.1,
    maxTokens: 1500,
  });

  if (!Array.isArray(parsed.translations)) {
    return [];
  }

  return parsed.translations
    .filter((entry) => typeof entry?.id === 'string' && typeof entry?.headlineFa === 'string' && entry.headlineFa.trim().length > 0)
    .map((entry) => ({
      id: entry.id!.trim(),
      headlineFa: entry.headlineFa!.trim(),
      ...(entry.summaryFa?.trim() ? { summaryFa: entry.summaryFa.trim() } : {}),
    }));
}

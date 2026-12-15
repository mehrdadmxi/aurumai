import type {
  AiCouncilMemberVerdict,
  Language,
  NewsItem,
  TimeframeSlot,
} from '../src/types.ts';
import {
  CLOUDFLARE_ENTRY_COUNCIL_TEXT_SPECIALISTS,
  CLOUDFLARE_FREE_SPECIALIST_MODELS,
  CLOUDFLARE_VISION_CASCADE,
  clampConfidence,
  extractJsonObjectFromModelText,
  normalizeCouncilStance,
} from '../src/lib/aiCouncil.ts';
import { maskSecret } from '../src/lib/tradingRules.ts';
import { getAiBinding, getEnvVar } from './env.ts';

type ChatMessageContent =
  | string
  | Array<
      | { type: 'text'; text: string }
      | { type: 'image_url'; image_url: { url: string; detail?: 'high' | 'low' | 'auto' } }
    >;

interface CloudflareChatMessage {
  role: 'system' | 'user';
  content: ChatMessageContent;
}

export interface CloudflareAiSummary {
  configured: boolean;
  mode: 'binding' | 'rest' | 'none';
  maskedDisplay: string;
  modelCount: number;
}

export function getCloudflareAccountId(): string {
  return (getEnvVar('CLOUDFLARE_ACCOUNT_ID') || getEnvVar('CF_ACCOUNT_ID') || '').trim();
}

export function getCloudflareApiToken(): string {
  return (
    getEnvVar('CLOUDFLARE_API_TOKEN') ||
    getEnvVar('CF_API_TOKEN') ||
    getEnvVar('CLOUDFLARE_AI_TOKEN') ||
    ''
  ).trim();
}

export function hasCloudflareAiAccess(): boolean {
  if (getAiBinding()) return true;
  return Boolean(getCloudflareAccountId() && getCloudflareApiToken());
}

export function getCloudflareAiMaskedSummary(): CloudflareAiSummary {
  const binding = getAiBinding();
  if (binding) {
    return {
      configured: true,
      mode: 'binding',
      maskedDisplay: `Workers AI Binding (env.AI) · ${CLOUDFLARE_FREE_SPECIALIST_MODELS.length} Free Models`,
      modelCount: CLOUDFLARE_FREE_SPECIALIST_MODELS.length,
    };
  }
  const accountId = getCloudflareAccountId();
  const token = getCloudflareApiToken();
  if (accountId && token) {
    return {
      configured: true,
      mode: 'rest',
      maskedDisplay: `${maskSecret(accountId)} / ${maskSecret(token)} · ${CLOUDFLARE_FREE_SPECIALIST_MODELS.length} Free Models`,
      modelCount: CLOUDFLARE_FREE_SPECIALIST_MODELS.length,
    };
  }
  return {
    configured: false,
    mode: 'none',
    maskedDisplay: 'Not configured (enable Pages AI binding or CF_ACCOUNT_ID + CF_API_TOKEN)',
    modelCount: CLOUDFLARE_FREE_SPECIALIST_MODELS.length,
  };
}

function base64DataUrlToBytes(dataUrl: string): number[] {
  const idx = dataUrl.indexOf(',');
  const b64 = idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl;
  const binary = atob(b64);
  const bytes = new Array<number>(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function extractTextFromCloudflareResponse(payload: unknown): string {
  if (typeof payload === 'string') return payload.trim();
  if (!payload || typeof payload !== 'object') return '';

  const obj = payload as Record<string, unknown>;
  const rootChoices = obj.choices as Array<{ message?: { content?: unknown } }> | undefined;
  if (Array.isArray(rootChoices) && typeof rootChoices[0]?.message?.content === 'string') {
    return rootChoices[0].message.content.trim();
  }
  if (typeof obj.response === 'string') return obj.response.trim();
  if (typeof obj.output_text === 'string') return obj.output_text.trim();
  if (typeof obj.description === 'string') return obj.description.trim();
  if (typeof obj.answer === 'string') return obj.answer.trim();

  const nested = obj.result;
  if (nested && typeof nested === 'object') {
    const inner = nested as Record<string, unknown>;
    const innerChoices = inner.choices as Array<{ message?: { content?: unknown } }> | undefined;
    if (Array.isArray(innerChoices) && typeof innerChoices[0]?.message?.content === 'string') {
      return innerChoices[0].message.content.trim();
    }
    if (typeof inner.response === 'string') return inner.response.trim();
    if (typeof inner.description === 'string') return inner.description.trim();
    if (typeof inner.answer === 'string') return inner.answer.trim();
  }

  return '';
}

function resolveRestBaseUrl(accountId: string): string {
  const gateway = (getEnvVar('CLOUDFLARE_AI_GATEWAY_URL') || '').trim().replace(/\/+$/, '');
  if (gateway) return gateway;
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai`;
}

async function runCloudflareModelText(params: {
  modelId: string;
  messages: CloudflareChatMessage[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  moondreamImageDataUrl?: string;
  moondreamPrompt?: string;
}): Promise<string> {
  const timeoutMs = params.timeoutMs ?? 12_000;
  const temperature = params.temperature ?? 0.2;
  const maxTokens = params.maxTokens ?? 1200;
  const binding = getAiBinding();

  if (binding) {
    const runWithTimeout = async (inputPayload: Record<string, unknown>) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          binding.run(params.modelId, inputPayload),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Cloudflare AI binding timed out (${params.modelId})`)),
              timeoutMs
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    try {
      const raw = await runWithTimeout({
        messages: params.messages,
        temperature,
        max_tokens: maxTokens,
      });
      const text = extractTextFromCloudflareResponse(raw);
      if (text) return text;
    } catch (err) {
      if (params.moondreamImageDataUrl && params.moondreamPrompt) {
        const rawFallback = await runWithTimeout({
          prompt: params.moondreamPrompt,
          image: base64DataUrlToBytes(params.moondreamImageDataUrl),
          max_tokens: maxTokens,
        });
        const text = extractTextFromCloudflareResponse(rawFallback);
        if (text) return text;
      }
      throw err;
    }
    throw new Error(`Cloudflare AI binding returned empty output for ${params.modelId}.`);
  }

  const accountId = getCloudflareAccountId();
  const apiToken = getCloudflareApiToken();
  if (!accountId || !apiToken) {
    throw Object.assign(
      new Error(
        'Cloudflare Workers AI is not configured (missing env.AI binding or CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN).'
      ),
      { code: 'CLOUDFLARE_AI_NOT_CONFIGURED' }
    );
  }

  const base = resolveRestBaseUrl(accountId);
  const compatEndpoint = base.endsWith('/v1')
    ? `${base}/chat/completions`
    : `${base}/v1/chat/completions`;

  const res = await fetch(compatEndpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiToken}`,
    },
    body: JSON.stringify({
      model: params.modelId,
      messages: params.messages,
      temperature,
      max_tokens: maxTokens,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (res.ok) {
    const json = await res.json();
    const text = extractTextFromCloudflareResponse(json);
    if (text) return text;
  }

  // Fallback to native /ai/run/{modelId} for models like Moondream or custom schemas
  if (params.moondreamImageDataUrl && params.moondreamPrompt) {
    const runEndpoint = `${base}/run/${params.modelId}`;
    const nativeRes = await fetch(runEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiToken}`,
      },
      body: JSON.stringify({
        prompt: params.moondreamPrompt,
        image: base64DataUrlToBytes(params.moondreamImageDataUrl),
        max_tokens: maxTokens,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (nativeRes.ok) {
      const nativeJson = await nativeRes.json();
      const text = extractTextFromCloudflareResponse(nativeJson);
      if (text) return text;
    }
  }

  const errPreview = await res.text().catch(() => '');
  throw new Error(
    `Cloudflare AI (${params.modelId}) returned HTTP ${res.status}: ${errPreview.slice(0, 220)}`
  );
}

export async function scoutChartWithMoondream(params: {
  chart5mDataUrl: string;
}): Promise<string> {
  const moondreamModel = '@cf/moondream/moondream3.1-9B-A2B';
  const prompt =
    'Inspect this XAUUSD 5M trading chart screenshot. Read the current price region on the right price axis, note recent candle direction (bullish/bearish engulfing, rejection wicks, sweep), and list any visible indicators. Keep under 60 words.';
  try {
    return await runCloudflareModelText({
      modelId: moondreamModel,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: params.chart5mDataUrl, detail: 'high' } },
          ],
        },
      ],
      temperature: 0.1,
      maxTokens: 180,
      timeoutMs: 6_500,
      moondreamImageDataUrl: params.chart5mDataUrl,
      moondreamPrompt: prompt,
    });
  } catch {
    return '';
  }
}

export async function analyzeChartsWithCloudflareVision(params: {
  charts: Array<{ timeframe: TimeframeSlot; mimeType: string; dataUrl: string }>;
  systemInstruction: string;
  userPrompt: string;
  onModelSuccess?: (modelId: string) => void;
  onModelError?: (modelId: string, error: string) => void;
}): Promise<{ parsedRaw: Record<string, unknown>; modelId: string; moondreamScoutNote: string }> {
  const chart5M = params.charts.find((c) => c.timeframe === '5M');
  const moondreamPromise = chart5M
    ? scoutChartWithMoondream({ chart5mDataUrl: chart5M.dataUrl })
    : Promise.resolve('');

  const contentParts: Exclude<ChatMessageContent, string> = [];
  for (const chart of params.charts) {
    contentParts.push({ type: 'text', text: `Chart (${chart.timeframe}):` });
    contentParts.push({
      type: 'image_url',
      image_url: { url: chart.dataUrl, detail: 'high' },
    });
  }
  contentParts.push({
    type: 'text',
    text: `${params.userPrompt}

Return ONLY a single valid JSON object (no markdown fences) matching:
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

  let lastError: unknown = null;
  for (const spec of CLOUDFLARE_VISION_CASCADE) {
    try {
      const rawText = await runCloudflareModelText({
        modelId: spec.modelId,
        messages: [
          { role: 'system', content: params.systemInstruction },
          { role: 'user', content: contentParts },
        ],
        temperature: 0.15,
        maxTokens: 2400,
        timeoutMs: 24_000,
      });
      const parsedRaw = extractJsonObjectFromModelText(rawText);
      const moondreamScoutNote = await moondreamPromise;
      params.onModelSuccess?.(spec.modelId);
      return {
        parsedRaw,
        modelId: spec.modelId,
        moondreamScoutNote,
      };
    } catch (err) {
      lastError = err;
      params.onModelError?.(
        spec.modelId,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('All Cloudflare Vision specialists failed to analyze the charts.');
}

export async function runCloudflareEntryCouncil(params: {
  language: Language;
  primaryVisionModelId: string;
  charts: Array<{ timeframe: TimeframeSlot; dataUrl: string }>;
  decision: 'BUY' | 'SELL';
  marketDirection: string;
  entryPrice: number | null;
  stopLoss: number | null;
  takeProfit1: number | null;
  takeProfit2: number | null;
  takeProfit3: number | null;
  rrRatio: number | null;
  goldReferencePrice: number | null;
  analysis1H: string;
  analysis15M: string;
  analysis5M: string;
  newsSummary: string;
}): Promise<AiCouncilMemberVerdict[]> {
  if (!hasCloudflareAiAccess()) {
    return [];
  }

  const langInstruction =
    params.language === 'fa'
      ? 'Write summary and keyRisk in concise, professional Persian (Farsi) trading terminology (max 2 sentences each).'
      : 'Write summary and keyRisk in concise institutional English trading terminology (max 2 sentences each).';

  const setupBrief = `XAUUSD Setup Requiring Entry-Point Deliberation:
- Proposed Signal: ${params.decision}
- Market Direction: ${params.marketDirection}
- Entry: ${params.entryPrice ?? 'N/A'} | SL: ${params.stopLoss ?? 'N/A'}
- Targets: TP1=${params.takeProfit1 ?? 'N/A'}, TP2=${params.takeProfit2 ?? 'N/A'}, TP3=${params.takeProfit3 ?? 'N/A'} (RR=${params.rrRatio ? params.rrRatio.toFixed(2) : 'N/A'})
- Live GoldAPI Reference: ${params.goldReferencePrice ?? 'Unavailable'}
- 1H Bias: ${params.analysis1H}
- 15M Structure: ${params.analysis15M}
- 5M Trigger: ${params.analysis5M}
- Macro News: ${params.newsSummary}

${langInstruction}
Return ONLY valid JSON: {"stance":"APPROVE"|"CAUTION"|"REJECT","confidence":0-100,"summary":"...","keyRisk":"..."}`;

  const chart1H = params.charts.find((c) => c.timeframe === '1H');
  const chart15M = params.charts.find((c) => c.timeframe === '15M');
  const chart5M = params.charts.find((c) => c.timeframe === '5M');

  const tasks: Array<Promise<AiCouncilMemberVerdict | null>> = [];

  // 1. Visual Specialists on Entry Setup (excluding the exact CF model if it already served as primary)
  const visionCandidates = CLOUDFLARE_VISION_CASCADE.slice(0, 2).filter(
    (spec) => spec.modelId !== params.primaryVisionModelId
  );

  for (const spec of visionCandidates) {
    const selectedCharts =
      spec.modelId === '@cf/google/gemma-4-26b-a4b-it'
        ? [chart15M, chart5M].filter((c): c is { timeframe: TimeframeSlot; dataUrl: string } => Boolean(c))
        : [chart1H, chart15M].filter((c): c is { timeframe: TimeframeSlot; dataUrl: string } => Boolean(c));

    if (selectedCharts.length === 0) continue;

    tasks.push(
      (async (): Promise<AiCouncilMemberVerdict | null> => {
        const start = Date.now();
        try {
          const userContent: Exclude<ChatMessageContent, string> = [];
          for (const ch of selectedCharts) {
            userContent.push({ type: 'text', text: `${ch.timeframe} Chart:` });
            userContent.push({
              type: 'image_url',
              image_url: { url: ch.dataUrl, detail: 'high' },
            });
          }
          userContent.push({
            type: 'text',
            text: `You are ${spec.displayName}, serving as ${spec.roleTitleEn}. Visually verify on these screenshots whether the proposed ${params.decision} entry (${params.entryPrice ?? 'N/A'}) and SL (${params.stopLoss ?? 'N/A'}) align with visible candles, liquidity, and key levels.\n\n${setupBrief}`,
          });

          const raw = await runCloudflareModelText({
            modelId: spec.modelId,
            messages: [
              {
                role: 'system',
                content:
                  'You are a specialist XAUUSD Chart Vision Auditor in a multi-AI trading council. Output ONLY strict JSON.',
              },
              { role: 'user', content: userContent },
            ],
            temperature: 0.15,
            maxTokens: 320,
            timeoutMs: 9_000,
          });
          const parsed = extractJsonObjectFromModelText(raw);
          return {
            id: spec.key,
            modelId: spec.modelId,
            displayName: spec.displayName,
            provider: 'CloudflareAI',
            role: spec.role,
            roleTitleFa: spec.roleTitleFa,
            roleTitleEn: spec.roleTitleEn,
            stance: normalizeCouncilStance(parsed.stance),
            confidence: clampConfidence(parsed.confidence, 76),
            summary: String(parsed.summary || '').trim(),
            keyRisk: String(parsed.keyRisk || '').trim(),
            latencyMs: Date.now() - start,
          };
        } catch {
          return null;
        }
      })()
    );
  }

  // 2. Moondream 3.1 Vision 5M Visual Pattern Scout
  const moondreamSpec = CLOUDFLARE_FREE_SPECIALIST_MODELS.find(
    (m) => m.key === 'moondream-3.1-vision'
  );
  if (moondreamSpec && chart5M) {
    tasks.push(
      (async (): Promise<AiCouncilMemberVerdict | null> => {
        const start = Date.now();
        try {
          const prompt = `Inspect this 5M XAUUSD entry chart visually for a proposed ${params.decision} near ${
            params.entryPrice ?? 'current price'
          }. Describe visible recent candlestick pattern, price scale proximity, and whether price structure visually supports ${
            params.decision
          }. ${langInstruction}`;
          const rawText = await runCloudflareModelText({
            modelId: moondreamSpec.modelId,
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: prompt },
                  { type: 'image_url', image_url: { url: chart5M.dataUrl, detail: 'high' } },
                ],
              },
            ],
            temperature: 0.1,
            maxTokens: 220,
            timeoutMs: 7_500,
            moondreamImageDataUrl: chart5M.dataUrl,
            moondreamPrompt: prompt,
          });

          let stance = normalizeCouncilStance('CAUTION');
          let confidence = 72;
          let summary = rawText;
          let keyRisk = '';
          try {
            const parsed = extractJsonObjectFromModelText(rawText);
            stance = normalizeCouncilStance(parsed.stance);
            confidence = clampConfidence(parsed.confidence, 74);
            summary = String(parsed.summary || rawText).trim();
            keyRisk = String(parsed.keyRisk || '').trim();
          } catch {
            const lower = rawText.toLowerCase();
            if (
              (params.decision === 'BUY' && /(bullish|support|engulfing|rejection|upward)/.test(lower)) ||
              (params.decision === 'SELL' && /(bearish|resistance|engulfing|rejection|downward)/.test(lower))
            ) {
              stance = 'APPROVE';
              confidence = 75;
            }
          }

          if (!summary.trim()) return null;
          return {
            id: moondreamSpec.key,
            modelId: moondreamSpec.modelId,
            displayName: moondreamSpec.displayName,
            provider: 'CloudflareAI',
            role: moondreamSpec.role,
            roleTitleFa: moondreamSpec.roleTitleFa,
            roleTitleEn: moondreamSpec.roleTitleEn,
            stance,
            confidence,
            summary: summary.slice(0, 260),
            keyRisk,
            latencyMs: Date.now() - start,
          };
        } catch {
          return null;
        }
      })()
    );
  }

  // 3. Dedicated Technical, SMC Reasoning, Quantitative RR & Fast Momentum Specialists
  for (const spec of CLOUDFLARE_ENTRY_COUNCIL_TEXT_SPECIALISTS) {
    tasks.push(
      (async (): Promise<AiCouncilMemberVerdict | null> => {
        const start = Date.now();
        try {
          const raw = await runCloudflareModelText({
            modelId: spec.modelId,
            messages: [
              {
                role: 'system',
                content: `You are ${spec.displayName}, serving on Aurum AI's XAUUSD Entry-Point Council as: ${spec.roleTitleEn}. Critically evaluate whether the proposed entry should be taken, reduced with caution, or avoided. Return ONLY valid JSON.`,
              },
              {
                role: 'user',
                content: setupBrief,
              },
            ],
            temperature: 0.15,
            maxTokens: 320,
            timeoutMs: 8_500,
          });
          const parsed = extractJsonObjectFromModelText(raw);
          const summary = String(parsed.summary || '').trim();
          if (!summary) return null;
          return {
            id: spec.key,
            modelId: spec.modelId,
            displayName: spec.displayName,
            provider: 'CloudflareAI',
            role: spec.role,
            roleTitleFa: spec.roleTitleFa,
            roleTitleEn: spec.roleTitleEn,
            stance: normalizeCouncilStance(parsed.stance),
            confidence: clampConfidence(parsed.confidence, 75),
            summary,
            keyRisk: String(parsed.keyRisk || '').trim(),
            latencyMs: Date.now() - start,
          };
        } catch {
          return null;
        }
      })()
    );
  }

  const settled = await Promise.allSettled(tasks);
  const verdicts: AiCouncilMemberVerdict[] = [];
  for (const res of settled) {
    if (res.status === 'fulfilled' && res.value) {
      verdicts.push(res.value);
    }
  }
  return verdicts;
}

export async function translateNewsWithCloudflareFast(
  items: NewsItem[]
): Promise<Array<{ id: string; headlineFa: string; summaryFa?: string }>> {
  if (items.length === 0 || !hasCloudflareAiAccess()) return [];

  const inputPayload = items.map((item, idx) => ({
    id: String(idx + 1),
    realId: item.id,
    headline: item.headline,
    ...(item.summary ? { summary: item.summary.slice(0, 150) } : {}),
  }));

  const models = ['@cf/meta/llama-3.1-8b-instruct-fast', '@cf/zai-org/glm-4.7-flash'];
  for (const modelId of models) {
    try {
      const raw = await runCloudflareModelText({
        modelId,
        messages: [
          {
            role: 'system',
            content:
              'You are a professional financial translator specializing in Gold (XAUUSD), Federal Reserve, inflation, and macroeconomics. Translate each English item into natural fluent Persian (Farsi), keeping tickers (XAUUSD, FOMC, CPI, PCE, NFP, DXY, Fed) intact. Return ONLY valid JSON: {"translations":[{"id":"1","headlineFa":"...","summaryFa":"..."}]}.',
          },
          {
            role: 'user',
            content: `Translate:\n${JSON.stringify(
              inputPayload.map(({ id, headline, summary }) => ({ id, headline, summary }))
            )}`,
          },
        ],
        temperature: 0.1,
        maxTokens: 1500,
        timeoutMs: 8_000,
      });

      const parsed = extractJsonObjectFromModelText(raw) as {
        translations?: Array<{ id?: string | number; headlineFa?: string; summaryFa?: string }>;
      };
      if (!Array.isArray(parsed.translations)) continue;

      const byShortId = new Map(inputPayload.map((p) => [p.id, p.realId]));
      const out: Array<{ id: string; headlineFa: string; summaryFa?: string }> = [];
      for (let i = 0; i < parsed.translations.length; i++) {
        const entry = parsed.translations[i];
        const shortId =
          entry?.id !== undefined && entry?.id !== null ? String(entry.id).trim() : String(i + 1);
        const realId = byShortId.get(shortId) || inputPayload[i]?.realId;
        const headlineFa = entry?.headlineFa?.trim();
        if (realId && headlineFa) {
          out.push({
            id: realId,
            headlineFa,
            ...(entry.summaryFa?.trim() ? { summaryFa: entry.summaryFa.trim() } : {}),
          });
        }
      }
      if (out.length > 0) return out;
    } catch {
      // Try next fast model
    }
  }

  return [];
}
